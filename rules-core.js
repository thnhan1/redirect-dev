// ============================================================
//  n-redirect - rules-core.js
//
//  Shared, side-effect-free helpers used by BOTH:
//    - background.js  (via importScripts)
//    - popup.html     (via <script>)
//  Keeping a single implementation guarantees the popup validates
//  rules with exactly the same semantics the service worker uses.
// ============================================================

(() => {
  const DEFAULT_BASE = "http://localhost:4502";
  const MATCH_TYPES = ["prefix", "exact", "regex", "wildcard"];
  const MAX_CHAIN = 8; // hops followed when simulating a redirect chain

  // First path segments that belong to AEM itself, never to a site page.
  const AEM_SYSTEM_ROOTS = new Set([
    "libs", "apps", "etc", "conf", "var", "bin", "system", "crx", "mnt", "aem",
    "home", "tmp", "oak", "editor.html", "sites.html", "assets.html", "projects.html",
    "start.html", "welcome.html", "useradmin", "crx.html", "siteadmin"
  ]);

  // ─── Generic URL helpers ───────────────────────────────────
  const isHttp = (u) => typeof u === "string" && /^https?:\/\//i.test(u);
  const parseUrl = (u) => { try { return new URL(u); } catch { return null; } };
  const cleanSlashes = (p) => p.replace(/\/{2,}/g, "/");
  const cleanSiteName = (s) => String(s || "mysite").trim().replace(/^\/+|\/+$/g, "").replace(/^content\//, "") || "mysite";

  // "example.com", "https://example.com/us/en" -> "https://example.com"
  function toOrigin(input, defaultScheme = "https") {
    let s = String(input || "").trim();
    if (!s) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `${defaultScheme}://${s.replace(/^\/+/, "")}`;
    const u = parseUrl(s);
    if (!u || !/^https?:$/.test(u.protocol) || !u.hostname) return null;
    return u.origin;
  }

  function sameHostPort(a, b) {
    if (!a || !b) return false;
    const port = (u) => u.port || (u.protocol === "https:" ? "443" : "80");
    const loop = (h) => (h === "127.0.0.1" ? "localhost" : h);
    return loop(a.hostname.toLowerCase()) === loop(b.hostname.toLowerCase()) && port(a) === port(b);
  }

  // Runs on every navigation: parse the configured base once per distinct value.
  const baseCache = new Map();
  function isLocalBase(urlObj, aem) {
    const base = aem?.localhostBase || DEFAULT_BASE;
    let parsed = baseCache.get(base);
    if (parsed === undefined) {
      parsed = parseUrl(base);
      if (baseCache.size > 20) baseCache.clear();
      baseCache.set(base, parsed);
    }
    return sameHostPort(urlObj, parsed);
  }

  // ─── AEM path helpers ──────────────────────────────────────
  function isAemSystemPath(path) {
    const first = (path.split("/")[1] || "").toLowerCase();
    return AEM_SYSTEM_ROOTS.has(first) || first.includes(".");
  }

  // Idempotent: a path already under /content/ or /editor.html/ is never prefixed again.
  function buildAemUrl(path, tail, aem) {
    const base = String(aem?.localhostBase || DEFAULT_BASE).replace(/\/+$/, "");
    const site = aem?.defaultSiteName ? cleanSiteName(aem.defaultSiteName) : "";
    let p = cleanSlashes(path.startsWith("/") ? path : "/" + path);
    if (site && site !== "none" && !p.startsWith("/content/") && !p.startsWith("/editor.html/")) {
      p = p === "/" ? `/content/${site}` : `/content/${site}${p}`;
    }
    return base + p + (tail || "");
  }

  // Append .html to the path (never touches query/hash). Null if the last segment already has an extension.
  function withHtmlExt(urlStr) {
    const u = parseUrl(urlStr);
    if (!u) return null;
    const path = u.pathname.replace(/\/+$/, "");
    const lastSeg = path.split("/").pop() || "";
    if (!path || lastSeg.includes(".")) return null;
    u.pathname = path + ".html";
    return u.toString();
  }

  // Candidate AEM URLs (preferred first) for a live-site path.
  function aemCandidates(path, tail, aem) {
    const raw = buildAemUrl(path, tail, aem);
    const html = withHtmlExt(raw);
    return html ? [html, raw] : [raw];
  }

  // ─── Rules ─────────────────────────────────────────────────
  function getFromList(rule) {
    if (!rule || rule.from == null) return [];
    const list = Array.isArray(rule.from) ? rule.from : String(rule.from).split(/\r?\n/);
    return list.map((s) => String(s).trim()).filter(Boolean);
  }

  // "exclude": optional per-rule regex list. A URL matching any of them is never rewritten by
  // that rule. Background compiles them to higher-priority DNR "allow" rules (native, no SW
  // round trip); they also work for RE2-unsupported rules handled in the service worker.
  function getExcludeList(rule) {
    if (!rule || rule.exclude == null) return [];
    const list = Array.isArray(rule.exclude) ? rule.exclude : String(rule.exclude).split(/\r?\n/);
    return list.map((s) => String(s).trim()).filter(Boolean);
  }

  // Accept both JS-style ($1) and DNR-style (\1) back-references.
  const toJsReplacement = (to) => String(to).replace(/\\(\d)/g, "$$$1");
  const toDnrSubstitution = (to) => String(to).replace(/\$(\d)/g, "\\$1").replace(/\$&/g, "\\0");

  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapeSubst = (s) => s.replace(/\\/g, "\\\\");

  const regexCache = new Map();
  function compile(pat) {
    if (regexCache.has(pat)) return regexCache.get(pat);
    let re = null;
    try { re = new RegExp(pat); } catch {}
    regexCache.set(pat, re);
    return re;
  }

  // ─── Wildcard ──────────────────────────────────────────────
  // "*" in From matches a run of path characters ("?" and "#" are never captured, so query
  // strings are kept as they are). Captures fill the "*" in To in order, and the query/hash
  // is always appended at the end.
  // A trailing "/*" also matches the bare base ("/en") and maps an empty capture to "index":
  //   http://h/en/*  ->  http://h/content/site/en/*.html
  //   /en/           ->  /content/site/en/index.html
  //   /en/a/b?x=1    ->  /content/site/en/a/b.html?x=1
  // Each variant is { source, parts }: a regex (RE2 and JS compatible) and the output as a list
  // of literal strings and capture-group numbers.
  const starCount = (s) => String(s).split("*").length - 1;
  const variantCache = new Map();

  function wildcardVariants(pat, to) {
    const key = pat + "\n" + to;
    if (variantCache.has(key)) return variantCache.get(key);
    const from = pat.split("*");
    const n = from.length - 1;
    const tplStars = String(to).split("*");
    const out = [];
    if (tplStars.length - 1 <= n) {
      const trailing = n > 0 && from[n] === "" && from[n - 1].endsWith("/");
      const htmlTail = /\.html$/i.test(to);
      const TAIL = "((?:[?#].*)?)$";
      const render = (slot, tailGroup) => {
        const parts = [];
        tplStars.forEach((lit, j) => {
          parts.push(lit);
          if (j < tplStars.length - 1) parts.push(slot(j));
        });
        parts.push(tailGroup);
        return parts;
      };

      // A "*" that sits in a "/<star>.html" slot of To would produce "/.html" when it captures
      // nothing. Those stars get a non-empty variant, plus an empty variant that emits "index".
      const guarded = [];
      tplStars.forEach((lit, j) => {
        if (j >= tplStars.length - 1 || !lit.endsWith("/")) return;
        if (/^\.html(?:$|[?#])/i.test(tplStars[j + 1]) || (j + 1 === tplStars.length - 1 && /^\.html/i.test(tplStars[j + 1]))) {
          if (j < n && !(trailing && j === n - 1) && guarded.length < 2) guarded.push(j);
        }
      });

      const build = (empty) => {
        let src = "^";
        for (let i = 0; i < n; i++) {
          if (trailing && i === n - 1) {
            src += escapeRegex(from[i].slice(0, -1)) + "/" + (htmlTail ? "([^?#]+?)(?:\\.html)?" : "([^?#]+?)") + "/?";
          } else if (guarded.includes(i)) {
            src += escapeRegex(from[i]) + (empty.has(i) ? "()" : "([^?#]+)");
          } else {
            src += escapeRegex(from[i]) + "([^?#]*)";
          }
        }
        if (!trailing) src += escapeRegex(from[n]);
        return { source: src + TAIL, parts: render((j) => (empty.has(j) ? "index" : j + 1), n + 1) };
      };

      // Non-empty first, then every combination with empty guarded captures.
      const masks = [];
      for (let m = 0; m < (1 << guarded.length); m++) masks.push(m);
      masks.forEach((m) => out.push(build(new Set(guarded.filter((_, k) => m & (1 << k))))));

      if (trailing) {
        let root = "^";
        for (let i = 0; i < n - 1; i++) root += escapeRegex(from[i]) + "([^?#]*)";
        root += escapeRegex(from[n - 1].slice(0, -1)) + "/?";
        out.push({ source: root + TAIL, parts: render((j) => (j === n - 1 ? "index" : j + 1), n) });
      }
    }
    variantCache.set(key, out);
    return out;
  }

  function matchVariant(v, url) {
    const re = compile(v.source);
    const m = re && re.exec(url);
    if (!m) return null;
    return v.parts.map((p) => (typeof p === "number" ? (m[p] ?? "") : p)).join("");
  }

  // Output parts -> DNR regexSubstitution ("\1" for captures).
  const toDnrReplacement = (parts) => parts.map((p) => (typeof p === "number" ? `\\${p}` : escapeSubst(p))).join("");

  // A "*" in From means wildcard. Prefix rules that contain "*" (saved before the wildcard type
  // existed) are upgraded, so they stop treating "*" as a literal character.
  function resolveMatchType(rule) {
    const type = MATCH_TYPES.includes(rule?.matchType) ? rule.matchType : "prefix";
    return type === "prefix" && getFromList(rule).some((p) => p.includes("*")) ? "wildcard" : type;
  }

  // Returns the redirect target for a single pattern, or null when it does not match.
  // Excludes are checked first: they win over any "from" pattern of the same rule.
  function applyPattern(rule, pat, url) {
    if (getExcludeList(rule).some((p) => { const re = compile(p); return re && re.test(url); })) return null;
    switch (rule.matchType || "prefix") {
      case "exact": return url === pat ? rule.to : null;
      case "prefix": return url.startsWith(pat) ? rule.to + url.slice(pat.length) : null;
      case "regex": {
        const re = compile(pat);
        return re && re.test(url) ? url.replace(re, toJsReplacement(rule.to)) : null;
      }
      case "wildcard": {
        for (const v of wildcardVariants(pat, rule.to)) {
          const out = matchVariant(v, url);
          if (out !== null) return out;
        }
        return null;
      }
    }
    return null;
  }

  function applyRule(rule, url) {
    if (!rule?.enabled || !rule.to) return null;
    for (const pat of getFromList(rule)) {
      const out = applyPattern(rule, pat, url);
      if (out !== null) return out;
    }
    return null;
  }

  // Best-effort literal prefix of a regex, e.g. "^(http://a/content/site)(.*)" -> "http://a/content/site"
  function regexLiteralPrefix(pat) {
    const s = pat.replace(/^\^/, "");
    let out = "";
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      const next = s[i + 1] || "";
      if (c === "\\") {
        if (next && /\W/.test(next)) { out += next; i++; continue; }
        break; // \d, \w, \s ... -> not literal anymore
      }
      if (c === "(") { if (s.startsWith("?:", i + 1)) i += 2; continue; }
      if (c === ")") continue;
      if (c === "." && !"*+?{".includes(next)) { out += "."; continue; }
      if (".*+?[]{}|$".includes(c)) {
        if ("*?{".includes(c)) out = out.slice(0, -1); // previous char is optional
        break;
      }
      out += c;
    }
    return out;
  }

  // Inputs that the rule would match + outputs it can produce, used to simulate chains.
  function ruleProbes(rule) {
    const type = rule.matchType || "prefix";
    const probes = []; // { input?, output }
    for (const pat of getFromList(rule)) {
      const inputs = type === "regex"
        ? [regexLiteralPrefix(pat), regexLiteralPrefix(pat) + "/zz-probe"]
        : type === "prefix" ? [pat, pat + "zz-probe/zz"]
        : type === "wildcard" ? [pat.replace(/\*/g, "zz-probe"), pat.replace(/\*/g, "")]
        : [pat];
      for (const input of inputs) {
        if (!input) continue;
        const output = applyPattern(rule, pat, input);
        if (output !== null) probes.push({ input, output });
      }
    }
    if (type === "regex") {
      const tpl = toJsReplacement(rule.to);
      probes.push({ output: tpl.replace(/\$(\d|&)/g, "") }, { output: tpl.replace(/\$(\d|&)/g, "zz-probe") });
    }
    return probes;
  }

  // One simulated hop: user rules.
  function nextHop(rules, url) {
    for (const r of rules) {
      const out = applyRule(r, url);
      if (out !== null) return out;
    }
    return null;
  }

  function simulateChain(rules, start, seenInit = []) {
    const seen = new Set(seenInit);
    let cur = start;
    seen.add(cur);
    for (let hop = 0; hop < MAX_CHAIN; hop++) {
      const next = nextHop(rules, cur);
      if (next === null) return null;
      if (next === cur) return "redirects to itself";
      if (seen.has(next)) return `redirect loop (${next})`;
      seen.add(next);
      cur = next;
    }
    return `recursive redirect - target keeps matching (e.g. ${cur})`;
  }

  function ruleName(rule, index) {
    if (!rule) return `Rule #${(index ?? 0) + 1}`;
    return rule.name || rule.id || `Rule #${(index ?? 0) + 1}`;
  }

  // Returns [{ index, name, id, reason }] for every rule that is invalid or recursive.
  function validateRules(rules, aem) {
    const list = Array.isArray(rules) ? rules : [];
    const active = list.filter((r) => r?.enabled);
    const issues = [];
    list.forEach((rule, index) => {
      if (!rule?.enabled) return;
      const name = ruleName(rule, index);
      const id = rule.id || name;
      const type = rule.matchType || "prefix";
      const fromList = getFromList(rule);
      if (!MATCH_TYPES.includes(type)) return issues.push({ index, name, id, reason: `Unknown match type "${type}"` });
      if (!fromList.length || !rule.to) return issues.push({ index, name, id, reason: "From and To are required" });
      if (type === "regex") {
        const bad = fromList.find((p) => !compile(p));
        if (bad) return issues.push({ index, name, id, reason: `Invalid regex: ${bad}` });
      } else if (!isHttp(rule.to) || !parseUrl(rule.to)) {
        return issues.push({ index, name, id, reason: `To must be a full http(s) URL` });
      }
      const badExclude = getExcludeList(rule).find((p) => !compile(p));
      if (badExclude) return issues.push({ index, name, id, reason: `Invalid exclude regex: ${badExclude}` });
      if (type === "wildcard") {
        const bad = fromList.find((p) => starCount(rule.to) > starCount(p));
        if (bad) return issues.push({ index, name, id, reason: `To has more * than From "${bad}"` });
      }
      // Classic mistake: prefix rule whose target starts with its own source -> /index/index/index...
      if (type === "prefix") {
        const self = fromList.find((p) => rule.to.startsWith(p));
        if (self) return issues.push({ index, name, id, reason: `Recursive: To starts with From "${self}" (use match type "exact")` });
      }
      for (const { input, output } of ruleProbes(rule)) {
        const reason = simulateChain(active, output, input ? [input] : []);
        if (reason) return issues.push({ index, name, id, reason: `Recursive: ${reason}` });
      }
    });
    return issues;
  }

  globalThis.RedirectCore = {
    DEFAULT_BASE, MATCH_TYPES,
    isHttp, parseUrl, cleanSlashes, cleanSiteName, toOrigin, isLocalBase, isAemSystemPath,
    buildAemUrl, withHtmlExt, aemCandidates,
    getFromList, getExcludeList, resolveMatchType, escapeRegex, escapeSubst, toDnrSubstitution, toDnrReplacement,
    wildcardVariants, compile, applyPattern, applyRule, validateRules, ruleName
  };
})();
