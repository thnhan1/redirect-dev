// ============================================================
//  n-redirect - background.js (Service Worker)
//
//  Responsibilities:
//    1. Custom rules      -> compiled into declarativeNetRequest (native, zero-latency).
//                            Wildcards ("*") compile to regexes with captures.
//                            Only regexes DNR cannot run (RE2 limits) are handled here.
//    2. Author rewriter   -> live-site URL / nested URL pasted into localhost
//                            -> {localhostBase}/content/{siteName}/....html
//    3. 404 auto-fix      -> on 403/404 at localhostBase, try ".html" and "/content/{siteName}".
//
//  Every redirect issued here must pass a per-tab hop guard, and every
//  custom rule is validated (rules-core.js) so recursive rules are never installed.
// ============================================================

if (typeof importScripts === "function") {
  importScripts("rules-core.js");
}
const C = globalThis.RedirectCore;

const LOG = "[n-redirect]";
const CONFIG_URL = chrome.runtime.getURL("config.json");
const DEFAULT_BASE = C.DEFAULT_BASE;

const LOOP_WINDOW_MS = 5000;     // sliding window for the hop guard
const MAX_HOPS = 3;              // max SW-driven redirects per tab inside the window
const PROBE_TIMEOUT_MS = 2500;   // AEM author cold renders can be slow
const PROBE_CACHE_TTL_MS = 15000;
const PROBE_CACHE_MAX = 200;
const FALLBACK_STATUSES = new Set([403, 404]);
const LOGIN_RE = /\/login|granite\/core\/content\/login|j_security_check/i;

const inflight = new Map();      // tabId -> { url, failed } currently being resolved
const hopLog = new Map();        // tabId -> { at, hops, urls:Set, froms:Set }
const probeCache = new Map();    // url -> { ok, at }
const learned = new Map();       // requested url -> { to, at }: 404s already fixed by the auto-fix
const LEARNED_TTL_MS = 10 * 60 * 1000;
const LEARNED_MAX = 300;
const LEARNED_STORE_KEY = "learnedRedirects"; // storage.session: learned map + DNR rule ids (session DNR rules outlive the worker, so must the bookkeeping)
const DNR_SIG_KEY = "dnrRulesSig";            // storage.local: signature of the dynamic rules really installed in DNR

let cachedConfig = null;
let cachedConfigPromise = null;
let swOnlyPatterns = [];         // [{ rule, pat }] regexes DNR rejected -> handled in SW
let storedDnrSig;                // persisted (storage.local) signature of the installed dynamic rules
let dnrQueue = Promise.resolve();

const FALLBACK_CONFIG = {
  rules: [],
  aemAuthorRewrite: { enabled: false, localhostBase: DEFAULT_BASE, defaultSiteName: "mysite", liveDomains: [] }
};

// ─── Config ─────────────────────────────────────────────────
function normalizeConfig(cfg) {
  const c = cfg && typeof cfg === "object" ? cfg : {};
  const aemIn = c.aemAuthorRewrite || {};
  const localhostBase = String(aemIn.localhostBase || DEFAULT_BASE).replace(/\/+$/, "");
  const localOrigin = C.toOrigin(localhostBase, "http");

  const aem = {
    enabled: !!aemIn.enabled,
    instantRedirect: !!aemIn.instantRedirect,
    localhostBase,
    defaultSiteName: C.cleanSiteName(aemIn.defaultSiteName),
    // Stored as bare origins; the localhost origin itself is rejected (it would rewrite AEM onto itself).
    liveDomains: [...new Set((Array.isArray(aemIn.liveDomains) ? aemIn.liveDomains : [])
      .map((d) => C.toOrigin(d))
      .filter((d) => d && d !== localOrigin))]
  };

  const rules = (Array.isArray(c.rules) ? c.rules : [])
    .filter((r) => r && r.to && C.getFromList(r).length)
    .map((r, i) => {
      const fromList = C.getFromList(r);
      const name = r.name || r.id || `Rule ${i + 1}`;
      const rule = {
        name,
        id: String(r.id || name || `rule-${i + 1}`),
        description: r.description || "",
        enabled: r.enabled !== false,
        matchType: C.resolveMatchType(r),
        from: fromList.length > 1 ? fromList : fromList[0],
        to: String(r.to).trim()
      };
      const excludeList = C.getExcludeList(r);
      if (excludeList.length) rule.exclude = excludeList;
      return rule;
    });

  return { rules, aemAuthorRewrite: aem };
}

async function loadDefaultConfig() {
  const res = await fetch(CONFIG_URL);
  return normalizeConfig(await res.json());
}

async function loadFullConfig(force = false) {
  if (cachedConfig && !force) return cachedConfig;
  if (cachedConfigPromise && !force) return cachedConfigPromise;

  cachedConfigPromise = (async () => {
    try {
      await loadLearned(); // restore learned 404-fixes from the previous worker life
      const { userConfig } = await chrome.storage.local.get("userConfig");
      cachedConfig = userConfig ? normalizeConfig(userConfig) : await loadDefaultConfig();
      if (!userConfig) await chrome.storage.local.set({ userConfig: cachedConfig });
    } catch (err) {
      console.error(LOG, "Config load error:", err);
      cachedConfig = normalizeConfig(FALLBACK_CONFIG);
    }
    // Rebuild SW-only rule list after a worker restart (DNR rules themselves persist).
    await applyDeclarativeRules(cachedConfig).catch(() => {});
    cachedConfigPromise = null;
    return cachedConfig;
  })();
  return cachedConfigPromise;
}

// Config edited elsewhere (e.g. another popup instance). Ignore our own writes.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes.userConfig) return;
  const next = normalizeConfig(changes.userConfig.newValue);
  if (cachedConfig && JSON.stringify(next) === JSON.stringify(cachedConfig)) return;
  cachedConfig = next;
  applyDeclarativeRules(next).catch(() => {});
});

// ─── DeclarativeNetRequest ──────────────────────────────────
// One pattern -> one or more { regexFilter, regexSubstitution } (wildcards can need two).
function toDnrConditions(pat, rule) {
  switch (rule.matchType) {
    case "prefix":
      return [{ regexFilter: `^${C.escapeRegex(pat)}(.*)`, regexSubstitution: C.escapeSubst(rule.to) + "\\1" }];
    case "exact":
      return [{ regexFilter: `^${C.escapeRegex(pat)}$`, regexSubstitution: C.escapeSubst(rule.to) }];
    case "regex":
      return [{ regexFilter: pat, regexSubstitution: C.toDnrSubstitution(rule.to) }];
    case "wildcard":
      return C.wildcardVariants(pat, rule.to).map((v) => ({
        regexFilter: v.source,
        regexSubstitution: C.toDnrReplacement(v.parts)
      }));
  }
  return [];
}

// Per-rule "exclude" regexes -> DNR "allow" conditions. Installed with a priority just above
// the rule's own redirect (but below earlier rules' redirects), so an excluded URL is allowed
// natively by the browser: no redirect, no service-worker round trip.
function toDnrAllowConditions(rule) {
  return C.getExcludeList(rule).map((pat) => ({ regexFilter: pat }));
}

// Serialized: concurrent updateDynamicRules calls would otherwise race on rule IDs.
function applyDeclarativeRules(cfg) {
  const run = dnrQueue.then(() => doApplyDeclarativeRules(cfg));
  dnrQueue = run.catch(() => {});
  return run;
}

// Returns [{ id, reason }] for rules that were NOT installed.
async function doApplyDeclarativeRules(cfg) {
  const rules = cfg.rules || [];
  const issues = C.validateRules(rules, cfg.aemAuthorRewrite);
  const blocked = new Set(issues.map((i) => i.index));
  const skipped = issues.map(({ id, name, reason }) => ({ id, name: name || id, reason }));

  const plans = [];
  rules.forEach((rule, i) => {
    if (!rule.enabled || blocked.has(i)) return;
    for (const pat of C.getFromList(rule)) {
      const conds = toDnrConditions(pat, rule);
      if (!conds.length) skipped.push({ id: rule.id, reason: `Invalid pattern: ${pat}` });
      // Earlier rules get higher priority: the first matching rule wins, independent of engine tie-breaking.
      else plans.push({ rule, pat, conds, priority: rules.length - i });
    }
  });

  // Regex-based conditions may exceed RE2 limits: those keep working through the SW instead.
  // Excludes always run as DNR regexes, so they must be checked for every rule type.
  const dnr = chrome.declarativeNetRequest;
  const supported = await Promise.all(plans.map(async ({ rule, conds }) => {
    const checks = (rule.matchType === "prefix" || rule.matchType === "exact")
      ? C.getExcludeList(rule)
      : [...conds.map((c) => c.regexFilter), ...C.getExcludeList(rule)];
    if (!checks.length || typeof dnr?.isRegexSupported !== "function") return true;
    const results = await Promise.all(checks.map((regex) => dnr.isRegexSupported({ regex })));
    return results.every((r) => r?.isSupported);
  }));

  const addRules = [];
  const swOnly = [];
  plans.forEach((p, k) => {
    if (!supported[k]) { swOnly.push({ rule: p.rule, pat: p.pat }); return; }
    // Even priority = redirect, +1 = its own excludes: a rule's exclusion beats its redirect,
    // while earlier rules (priority +2) still win over later rules and their excludes.
    const prio = 2 * p.priority;
    for (const c of p.conds) {
      addRules.push({
        id: addRules.length + 1,
        priority: prio,
        action: { type: "redirect", redirect: { regexSubstitution: c.regexSubstitution } },
        condition: { regexFilter: c.regexFilter, isUrlFilterCaseSensitive: true, resourceTypes: ["main_frame", "sub_frame"] }
      });
    }
    for (const a of toDnrAllowConditions(p.rule)) {
      addRules.push({
        id: addRules.length + 1,
        priority: prio + 1,
        action: { type: "allow" },
        condition: { regexFilter: a.regexFilter, isUrlFilterCaseSensitive: true, resourceTypes: ["main_frame", "sub_frame"] }
      });
    }
  });

  swOnlyPatterns = swOnly;
  await syncDnrRules(addRules, JSON.stringify(addRules));
  if (skipped.length) console.warn(LOG, "Skipped rules:", skipped);
  return skipped;
}

// Installs the compiled rules only when they actually changed. The signature is persisted in
// storage.local, so a service-worker restart no longer rewrites every dynamic rule - which used
// to add latency to the first navigation after each ~30s idle period, and to wipe the learned
// rules for no reason.
async function syncDnrRules(addRules, sig) {
  if (storedDnrSig === undefined) {
    try { storedDnrSig = (await chrome.storage.local.get(DNR_SIG_KEY))[DNR_SIG_KEY] ?? null; } catch { storedDnrSig = null; }
  }
  if (sig === storedDnrSig) return; // already installed (e.g. worker restart): nothing to do
  clearLearned(); // mappings were learned under the previous rule set
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: existing.map((r) => r.id), addRules });
  storedDnrSig = sig;
  chrome.storage.local.set({ [DNR_SIG_KEY]: sig }).catch(() => {});
}

// Is this URL something the SW needs to look at? (pure sync check, no I/O)
// The SW ONLY runs on the developer's localhostBase!
function isTargetUrl(urlObj, cfg) {
  if (C.isLocalBase(urlObj, cfg.aemAuthorRewrite)) return true;
  return swOnlyPatterns.some(({ rule, pat }) => C.applyPattern(rule, pat, urlObj.href) !== null);
}

// ─── Page existence probe ───────────────────────────────────
// "Exists" = final HTTP 200 that is not the AEM login page.
// 401/403/3xx do NOT prove a page exists (AEM answers them for any path when logged out).
// Results: "ok" (definitive 200), "miss" (definitive non-200), "unknown" (timeout/network:
// the answer is simply not known yet - never cached, so the next attempt retries the probe).
const probeInflight = new Map(); // url -> shared promise (no duplicate requests)

function probe(url) {
  const hit = probeCache.get(url);
  if (hit && Date.now() - hit.at < PROBE_CACHE_TTL_MS) return Promise.resolve(hit.ok);
  let p = probeInflight.get(url);
  if (!p) {
    p = runProbe(url).finally(() => probeInflight.delete(url));
    probeInflight.set(url, p);
  }
  return p;
}

async function runProbe(url) {
  const opts = (method) => ({
    method, credentials: "include", cache: "no-store", redirect: "follow",
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
  });
  try {
    let res = await fetch(url, opts("HEAD"));
    if (res.status === 405 || res.status === 501) res = await fetch(url, opts("GET"));
    const result = res.status === 200 && !(res.redirected && LOGIN_RE.test(res.url)) ? "ok" : "miss";
    if (probeCache.size >= PROBE_CACHE_MAX) probeCache.clear();
    probeCache.set(url, { ok: result, at: Date.now() });
    return result;
  } catch {
    return "unknown"; // timeout / abort / network: not cached, retried on the next attempt
  }
}

// Probes all candidates in parallel, resolving in priority order. Returns the first candidate
// verified to exist, null when every candidate is DEFINITELY missing, or INCONCLUSIVE when the
// probes timed out / errored so no candidate could be verified either way.
const INCONCLUSIVE = "inconclusive";
const isCandidateUrl = (r) => !!r && r !== INCONCLUSIVE;

async function firstAvailable(candidates) {
  const pending = candidates.map((u) => probe(u));
  let unknown = false;
  for (let i = 0; i < pending.length; i++) {
    const r = await pending[i];
    if (r === "ok") return candidates[i];
    if (r === "unknown") unknown = true;
  }
  return unknown ? INCONCLUSIVE : null;
}

// ─── Navigation + hop guard ─────────────────────────────────
function getHopLog(tabId) {
  const now = Date.now();
  let log = hopLog.get(tabId);
  if (!log || now - log.at > LOOP_WINDOW_MS) {
    log = { at: now, hops: 0, urls: new Set(), froms: new Set() };
    hopLog.set(tabId, log);
  }
  return log;
}

// URL we just redirected from/to in this tab -> leave it alone (prevents ping-pong and Back-button bounce).
function recentlyHandled(tabId, url) {
  const log = hopLog.get(tabId);
  return !!log && Date.now() - log.at <= LOOP_WINDOW_MS && log.urls.has(url);
}

// We recently navigated AWAY from this URL. Even a 403/404 must not re-fix such a URL: a rule or
// the auto-fix already sent the tab elsewhere, and re-fixing would fight that redirect. Landing
// ON a URL that then 404s is NOT blocked here - navigate()'s hop guard already prevents loops.
function recentlyRedirectedFrom(tabId, url) {
  const log = hopLog.get(tabId);
  return !!log && Date.now() - log.at <= LOOP_WINDOW_MS && log.froms.has(url);
}

// Safety net: a redirect must never land on an empty file name ("/en/.html" -> "/en/index.html").
function sanitizeTarget(to) {
  return typeof to === "string" ? to.replace(/\/\.html(?=$|[?#])/i, "/index.html") : to;
}

function navigate(tabId, from, to) {
  to = sanitizeTarget(to);
  if (!to || to === from) return false;
  const log = getHopLog(tabId);
  if (log.urls.has(to) || log.hops >= MAX_HOPS) {
    console.warn(LOG, `Loop guard blocked ${from} → ${to}`);
    return false;
  }
  log.at = Date.now();
  log.hops++;
  log.froms.add(from);
  log.urls.add(from).add(to);
  console.info(LOG, `${from} → ${to}`);
  chrome.tabs.update(tabId, { url: to }).catch(() => {});
  return true;
}

// ─── 1. SW-only custom rules ────────────────────────────────
function processSwOnlyRules(tabId, url) {
  for (const { rule, pat } of swOnlyPatterns) {
    const to = C.applyPattern(rule, pat, url);
    if (to !== null && to !== url) return navigate(tabId, url, to);
  }
  return false;
}

// ─── 2. Author rewriter ─────────────────────────────────────
// Live URL pasted after the localhost URL, e.g.
//   http://localhost:4502/aem/start.htmlhttps://example.com/us/en?x=1
// Only the PATH is inspected, so query strings such as ?redirect=https://... are never hijacked.
function extractNested(urlObj) {
  let path = urlObj.pathname;
  try { path = decodeURIComponent(path); } catch {}
  const idx = path.search(/https?:\/\/?[^/]/i);
  if (idx < 0) return null;
  const nested = C.parseUrl(path.slice(idx).replace(/^(https?):\/(?!\/)/i, "$1://"));
  if (!nested) return null;
  return {
    path: nested.pathname || "/",
    tail: (nested.search || urlObj.search) + (nested.hash || urlObj.hash)
  };
}

async function processAemRewrite(tabId, urlObj, aem) {
  if (!aem.enabled || !C.isLocalBase(urlObj, aem)) return false;

  const nested = extractNested(urlObj);
  if (!nested) return false;

  const candidates = C.aemCandidates(nested.path, nested.tail, aem);
  // Nested URL is never a valid localhost page: pick first 200 match, else default .html candidate
  const found = await firstAvailable(candidates);
  return navigate(tabId, urlObj.href, isCandidateUrl(found) ? found : candidates[0]);
}

// ─── 3. 404 auto-fix (localhostBase only) ───────────────────
// Every step is idempotent (".html" only if no extension, "/content/{site}" only if not
// already under /content/), so candidates can never grow into /content/x/content/x/...
function fallbackCandidates(urlObj, aem) {
  const path = urlObj.pathname;
  const tail = urlObj.search + urlObj.hash;
  const noSlash = path.length > 1 ? path.replace(/\/+$/, "") : path;
  if (noSlash === "/") return [];

  const last = noSlash.split("/").pop() || "";
  const dot = last.lastIndexOf(".");
  const ext = dot > 0 ? last.slice(dot + 1).toLowerCase() : "";
  if (ext && ext !== "html") return []; // assets, selectors, JSON... not a page-path typo

  const out = [];
  const add = (p) => {
    const u = urlObj.origin + C.cleanSlashes(p) + tail;
    if (u !== urlObj.href && !out.includes(u)) out.push(u);
  };

  const underContent = noSlash.startsWith("/content/");
  const prefixable = !underContent && !C.isAemSystemPath(noSlash);
  const prefixed = prefixable ? `/content/${C.cleanSiteName(aem.defaultSiteName)}${noSlash}` : null;
  const dirLike = !ext && path !== noSlash; // typed with a trailing slash: "/en/"

  // Best guess first. "/en/" is a folder URL -> its index page comes before "/en.html".
  if (ext === "html") { if (path !== noSlash) add(noSlash); }  // "/a.html/" -> "/a.html"
  else {
    if (dirLike) add(noSlash + "/index.html");                 // "/content/site/en/" -> ".../en/index.html"
    add(noSlash + ".html");                                    // "/content/site/a" -> ".../a.html"
    if (!dirLike && underContent) add(noSlash + "/index.html");
  }

  if (prefixed) {
    if (ext) add(prefixed);                                    // "/a.html" -> "/content/site/a.html"
    else {
      if (dirLike) add(prefixed + "/index.html");
      add(prefixed + ".html");                                 // "/us/en" -> "/content/site/us/en.html"
      if (!dirLike) add(prefixed + "/index.html");
    }
  }
  return out;
}

async function processFallback(tabId, urlObj, cfg) {
  if (!C.isLocalBase(urlObj, cfg.aemAuthorRewrite)) return false;
  const candidates = fallbackCandidates(urlObj, cfg.aemAuthorRewrite);
  if (!candidates.length) return false;
  const found = await firstAvailable(candidates);
  if (found === null) return false; // every candidate verified missing: genuinely nothing to fix
  // Probes inconclusive (AEM cold/slow): redirect to the best-guess candidate right away instead
  // of leaving the user stranded on the 404 until they press Enter again. Unverified targets
  // are NOT recorded as learned, so a wrong guess is simply fixed by the next 404 round.
  const valid = isCandidateUrl(found) ? found : candidates[0];
  if (!navigate(tabId, urlObj.href, valid)) return false;
  if (isCandidateUrl(found)) rememberLearned(urlObj.href, valid);
  return true;
}

// ─── Instant redirect (opt-in) ──────────────────────────────
// No probing: an extensionless page path goes straight to the best guess (first candidate).
function processInstant(tabId, urlObj, aem) {
  if (!aem.enabled || !aem.instantRedirect || !C.isLocalBase(urlObj, aem)) return false;
  const last = urlObj.pathname.replace(/\/+$/, "").split("/").pop() || "";
  if (last.includes(".") || C.isAemSystemPath(urlObj.pathname)) return false;
  const [best] = fallbackCandidates(urlObj, aem);
  if (!best || !navigate(tabId, urlObj.href, best)) return false;
  rememberLearned(urlObj.href, best);
  return true;
}

// ─── Speculative prefetch ───────────────────────────────────
// A path without extension (e.g. "/en/about") is almost always a typo that will 404. The probes
// start NOW, in parallel with the page request, so when the 404 arrives the answer is already in
// probeCache and the redirect fires immediately. Never navigates by itself.
function prefetchFallback(urlObj, cfg) {
  const aem = cfg.aemAuthorRewrite;
  if (!aem.enabled || !C.isLocalBase(urlObj, aem)) return;
  const last = urlObj.pathname.replace(/\/+$/, "").split("/").pop() || "";
  if (last.includes(".") || C.isAemSystemPath(urlObj.pathname)) return;
  for (const u of fallbackCandidates(urlObj, aem).slice(0, 3)) probe(u);
}

// ─── Learned redirects ──────────────────────────────────────
// A 404 fixed by the auto-fix is remembered, so the next visit skips the 404 round trip and the probes.
// The mapping is also installed as a session DNR rule, so the next visit is redirected natively by
// the browser: no 404 round trip, no worker wake-up (the worker sleeps after ~30s idle and would
// otherwise forget everything).
const LEARNED_RULE_BASE = 100000;
const LEARNED_PRIORITY = 1000;
const learnedRuleIds = new Map();   // from -> session rule id
let learnedRuleSeq = Date.now() % 1000000000;   // unique across worker restarts (session rules outlive the worker)
let sessionQueue = Promise.resolve();

function sessionUpdate(opts) {
  const run = sessionQueue.then(() => chrome.declarativeNetRequest.updateSessionRules(opts));
  sessionQueue = run.catch(() => {});
  return run.catch(() => {});
}

const withoutHash = (u) => u.replace(/#.*$/, "");

// Session DNR rules outlive the service worker, so the learned map and its rule ids are mirrored
// into storage.session and restored on every cold start. Without this, a worker restart used to
// forget every learned 404-fix (or install duplicate DNR rules for the same URL).
async function loadLearned() {
  if (learned.size || learnedRuleIds.size) return;
  try {
    const data = (await chrome.storage.session.get(LEARNED_STORE_KEY))[LEARNED_STORE_KEY];
    if (!data) return;
    for (const [from, hit] of data.learned || []) {
      if (hit?.to && Date.now() - hit.at <= LEARNED_TTL_MS) learned.set(from, hit);
    }
    for (const [key, id] of data.ids || []) learnedRuleIds.set(key, id);
    for (const id of learnedRuleIds.values()) { // new rule ids must never collide with restored ones
      const seq = id - LEARNED_RULE_BASE;
      if (seq > learnedRuleSeq) learnedRuleSeq = seq;
    }
  } catch {}
}

function persistLearned() {
  chrome.storage.session.set({
    [LEARNED_STORE_KEY]: { learned: [...learned.entries()], ids: [...learnedRuleIds.entries()] }
  }).catch(() => {});
}

function clearLearned() {
  learned.clear();
  learnedRuleIds.clear();
  chrome.storage.session.remove(LEARNED_STORE_KEY).catch(() => {});
  chrome.declarativeNetRequest.getSessionRules()
    .then((rules) => rules.filter((r) => r.id >= LEARNED_RULE_BASE).map((r) => r.id))
    .then((removeRuleIds) => removeRuleIds.length && sessionUpdate({ removeRuleIds }))
    .catch(() => {});
}

function rememberLearned(from, to) {
  if (learned.size >= LEARNED_MAX) clearLearned();
  learned.set(from, { to, at: Date.now() });
  const key = withoutHash(from);   // request URLs never carry the fragment
  if (!learnedRuleIds.has(key)) {
    const id = LEARNED_RULE_BASE + (++learnedRuleSeq);
    learnedRuleIds.set(key, id);
    sessionUpdate({
      addRules: [{
        id, priority: LEARNED_PRIORITY,
        action: { type: "redirect", redirect: { regexSubstitution: C.escapeSubst(to) } },
        condition: { regexFilter: `^${C.escapeRegex(key)}$`, isUrlFilterCaseSensitive: true, resourceTypes: ["main_frame"] }
      }]
    });
  }
  persistLearned();
}

function dropLearnedRule(from) {
  const key = withoutHash(from);
  const id = learnedRuleIds.get(key);
  if (id === undefined) return;
  learnedRuleIds.delete(key);
  sessionUpdate({ removeRuleIds: [id] });
  persistLearned();
}

function navigateLearned(tabId, url) {
  const hit = learned.get(url);
  if (!hit) return false;
  if (Date.now() - hit.at > LEARNED_TTL_MS) { learned.delete(url); persistLearned(); return false; }
  return navigate(tabId, url, hit.to);
}

// A learned target came back 404 (page removed): drop every mapping that points at it.
// Also covers rules created before a worker restart (matched by their target).
function dropLearnedRulesTo(url) {
  const target = C.escapeSubst(url);
  chrome.declarativeNetRequest.getSessionRules()
    .then((rules) => rules.filter((r) => r.id >= LEARNED_RULE_BASE && r.action.redirect?.regexSubstitution === target).map((r) => r.id))
    .then((removeRuleIds) => removeRuleIds.length && sessionUpdate({ removeRuleIds }))
    .catch(() => {});
}

function forgetLearned(url) {
  dropLearnedRulesTo(url);
  learned.delete(url);
  dropLearnedRule(url);
  for (const [from, hit] of learned) if (hit.to === url) { learned.delete(from); dropLearnedRule(from); }
  persistLearned();
}

// ─── Orchestrator ───────────────────────────────────────────
// failed = true when the main frame came back with 403/404.
async function resolveAndRedirect(tabId, url, failed) {
  if (tabId < 0 || !C.isHttp(url)) return;
  if (failed) forgetLearned(url);
  const urlObj = C.parseUrl(url);
  if (!urlObj) return;

  // Cheap sync bail-out before any await when config is already in memory.
  if (cachedConfig && !isTargetUrl(urlObj, cachedConfig)) return;

  // The SAME flow is already running for this URL in this tab -> skip. A 403/404 arriving while
  // the non-failed flow is still in flight is NOT skipped: it does different work (the auto-fix).
  const cur = inflight.get(tabId);
  if (cur?.url === url && cur.failed === failed) return;

  // Normal navigation to a URL we just redirected from/to -> leave it alone (prevents ping-pong
  // and Back-button bounce). A 403/404 is only blocked when we navigated AWAY from that URL: a
  // redirect target that itself 404s must still be fixable (this was the "must press Enter" bug).
  if (failed ? recentlyRedirectedFrom(tabId, url) : recentlyHandled(tabId, url)) return;

  inflight.set(tabId, { url, failed });
  try {
    const cfg = await loadFullConfig();
    if (!isTargetUrl(urlObj, cfg)) return;

    if (processSwOnlyRules(tabId, url)) return;
    if (!failed && navigateLearned(tabId, url)) return;
    if (failed) await processFallback(tabId, urlObj, cfg);
    else if (!(await processAemRewrite(tabId, urlObj, cfg.aemAuthorRewrite)) && !processInstant(tabId, urlObj, cfg.aemAuthorRewrite)) prefetchFallback(urlObj, cfg);
  } catch (err) {
    console.error(LOG, "Resolve error:", err);
  } finally {
    const cur = inflight.get(tabId);
    if (cur?.url === url && cur.failed === failed) inflight.delete(tabId);
  }
}

// ─── Listeners ──────────────────────────────────────────────
chrome.webNavigation.onBeforeNavigate.addListener((d) => {
  if (d.frameId === 0) resolveAndRedirect(d.tabId, d.url, false);
});

// Narrow filter: the auto-fix only runs on localhost, so other sites never wake the worker here.
chrome.webRequest.onHeadersReceived.addListener((d) => {
  if (FALLBACK_STATUSES.has(d.statusCode)) resolveAndRedirect(d.tabId, d.url, true);
}, { urls: ["*://localhost/*", "*://127.0.0.1/*"], types: ["main_frame"] });

chrome.tabs.onRemoved.addListener((tabId) => {
  inflight.delete(tabId);
  hopLog.delete(tabId);
});

// ─── Init & messages ────────────────────────────────────────
async function init() {
  try {
    await loadFullConfig(true);
  } catch (err) {
    console.error(LOG, "Init error:", err);
  }
}

chrome.runtime.onInstalled.addListener(init);
chrome.runtime.onStartup.addListener(init);

async function saveConfig(raw) {
  const config = normalizeConfig(raw);
  cachedConfig = config;                 // set first so onChanged recognizes our own write
  await chrome.storage.local.set({ userConfig: config });
  const skipped = await applyDeclarativeRules(config);
  return { status: "saved", config, skipped };
}

async function handleMessage(msg) {
  switch (msg?.type) {
    case "GET_STATUS":
      return { status: "ok", config: await loadFullConfig() };
    case "SAVE_CONFIG":
      return saveConfig(msg.config);
    case "RESET_CONFIG":
      return saveConfig(await (await fetch(CONFIG_URL)).json());
  }
  return { status: "unknown" };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg)
    .then(sendResponse)
    .catch((err) => sendResponse({ status: "error", error: String(err?.message || err) }));
  return true;
});

