// ============================================================
//  n-redirect - popup.js
// ============================================================

const C = window.RedirectCore;
const DEFAULT_BASE = C.DEFAULT_BASE;
let currentConfig = {
  rules: [],
  aemAuthorRewrite: { enabled: true, localhostBase: DEFAULT_BASE, defaultSiteName: "mysite", liveDomains: [] }
};
let dirty = false;
let autoSaveTimer = null;
let editingRuleIndex = null;
const $ = (id) => document.getElementById(id);

// Static inline icons used by dynamically rendered lists.
const ICONS = {
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>`,
  empty: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 13h4l2 3h4l2-3h4"/><path d="M5 5h14l1 8v6H4v-6Z"/></svg>`,
};

// ─── Auto Save (always on, 1s debounce) ─────────────────────
function scheduleAutoSave() {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => saveAllConfig(true), 1000);
}

// ─── Utils ──────────────────────────────────────────────────
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function toast(msg, ms = 2000) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove("show"), ms);
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast("✓ Copied to clipboard"); }
  catch { toast("Copy failed"); }
}

function setDirty(v = true) {
  dirty = v;
  $("saveAllBtn").classList.toggle("dirty", v);
  if (v) scheduleAutoSave();
}

function renderJsonHighlight(targetEl, text) {
  targetEl.replaceChildren();
  const tokenRe = /("(?:\\.|[^\\"])*")(\s*:)?|\b(true|false)\b|\bnull\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      targetEl.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const [full, str, colon, bool] = match;
    const span = document.createElement("span");
    if (str) {
      if (colon) {
        span.className = "j-key";
        span.textContent = str;
        targetEl.appendChild(span);
        targetEl.appendChild(document.createTextNode(colon));
      } else {
        span.className = "j-str";
        span.textContent = str;
        targetEl.appendChild(span);
      }
    } else if (bool) {
      span.className = "j-bool";
      span.textContent = full;
      targetEl.appendChild(span);
    } else if (full === "null") {
      span.className = "j-null";
      span.textContent = full;
      targetEl.appendChild(span);
    } else {
      span.className = "j-num";
      span.textContent = full;
      targetEl.appendChild(span);
    }
    lastIndex = match.index + full.length;
  }
  if (lastIndex < text.length) {
    targetEl.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
  targetEl.appendChild(document.createTextNode("\n"));
}

function ensureShape() {
  const c = currentConfig;
  c.rules = Array.isArray(c.rules) ? c.rules : [];
  c.aemAuthorRewrite = { enabled: false, localhostBase: DEFAULT_BASE, defaultSiteName: "mysite", ...(c.aemAuthorRewrite || {}) };
  c.aemAuthorRewrite.liveDomains = Array.isArray(c.aemAuthorRewrite.liveDomains) ? c.aemAuthorRewrite.liveDomains : [];
  // Drop legacy keys left by older versions: the editor is opened via the
  // quick action and the 404 fallback is now a built-in, always-on behavior.
  delete c.aemAuthorRewrite.prependEditorHtml;
  delete c.htmlFallback;
}

// ─── Tabs ───────────────────────────────────────────────────
function activeTab() { return document.querySelector(".tab.active")?.dataset.tab; }

// Sync the current tab's edits into currentConfig before leaving it
function leaveTab(from) {
  if (from === "json") {
    try { currentConfig = JSON.parse($("jsonArea").value); ensureShape(); return true; }
    catch { toast("Invalid JSON - fix it before switching tabs"); return false; }
  }
  collectUiToConfig();
  return true;
}

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    const from = activeTab();
    if (from === tab.dataset.tab) return;
    if (!leaveTab(from)) return;

    document.querySelectorAll(".tab").forEach((t) => {
      const active = t === tab;
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", String(active));
    });
    document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
    tab.classList.add("active");
    $(`panel-${tab.dataset.tab}`).classList.add("active");

    if (tab.dataset.tab === "json") setJsonText(JSON.stringify(currentConfig, null, 2));
    else renderAll();
  });
});

// ─── Render ─────────────────────────────────────────────────
// Color the http/https scheme wherever a URL is displayed.
function appendUrlText(el, value) {
  const text = String(value ?? "");
  const schemeRe = /(https?:\/\/)/gi;
  let last = 0;
  let match;
  while ((match = schemeRe.exec(text)) !== null) {
    if (match.index > last) el.appendChild(document.createTextNode(text.slice(last, match.index)));
    const scheme = document.createElement("span");
    scheme.className = match[1].toLowerCase() === "https://" ? "scheme-https" : "scheme-http";
    scheme.textContent = match[1];
    el.appendChild(scheme);
    last = match.index + match[1].length;
  }
  if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
}

function renderTags(containerId, list, attr) {
  const container = $(containerId);
  container.replaceChildren();
  list.forEach((v, i) => {
    const span = document.createElement("span");
    span.className = "tag";
    const label = document.createElement("span");
    appendUrlText(label, v);
    const btn = document.createElement("button");
    btn.dataset[attr] = i;
    btn.title = "Remove";
    btn.setAttribute("aria-label", `Remove ${v}`);
    btn.textContent = "×";
    span.append(label, btn);
    container.appendChild(span);
  });
}

function renderAemSettings() {
  const aem = currentConfig.aemAuthorRewrite;
  $("aemEnabled").checked = !!aem.enabled;
  $("aemInstant").checked = !!aem.instantRedirect;
  $("aemSiteName").value = aem.defaultSiteName || "";
  renderTags("liveDomainsList", aem.liveDomains, "domain");
}

function renderRulesList() {
  const rules = currentConfig.rules;
  $("ruleCount").textContent = rules.length;
  const box = $("rulesContainer");
  box.replaceChildren();

  if (!rules.length) {
    const emptyDiv = document.createElement("div");
    emptyDiv.className = "empty";
    const iconDiv = document.createElement("div");
    iconDiv.className = "empty-icon";
    iconDiv.innerHTML = ICONS.empty;
    const titleDiv = document.createElement("div");
    titleDiv.className = "empty-title";
    titleDiv.textContent = "No rules yet";
    const subDiv = document.createElement("div");
    subDiv.className = "empty-sub";
    subDiv.textContent = "Add your first redirect rule above. Rules apply instantly once saved.";
    emptyDiv.append(iconDiv, titleDiv, subDiv);
    box.appendChild(emptyDiv);
    return;
  }

  const issues = new Map(C.validateRules(rules, currentConfig.aemAuthorRewrite).map((i) => [i.index, i.reason]));

  rules.forEach((r, i) => {
    const warn = issues.get(i);
    const ruleDiv = document.createElement("div");
    ruleDiv.className = `rule ${r.enabled ? "" : "off"} ${warn ? "warn" : ""}`.trim();

    // head
    const head = document.createElement("div");
    head.className = "rule-head";

    const idSpan = document.createElement("span");
    idSpan.className = "rule-id";
    idSpan.textContent = C.ruleName(r, i);

    const kindSpan = document.createElement("span");
    kindSpan.className = "kind";
    kindSpan.textContent = r.matchType || "prefix";

    const switchLabel = document.createElement("label");
    switchLabel.className = "switch";
    const toggleInput = document.createElement("input");
    toggleInput.type = "checkbox";
    toggleInput.dataset.ruleToggle = i;
    toggleInput.checked = !!r.enabled;
    toggleInput.setAttribute("aria-label", `Enable ${C.ruleName(r, i)}`);
    const sliderSpan = document.createElement("span");
    sliderSpan.className = "slider";
    switchLabel.append(toggleInput, sliderSpan);

    const editBtn = document.createElement("button");
    editBtn.className = "icon edit";
    editBtn.dataset.ruleEdit = i;
    editBtn.title = "Edit rule";
    editBtn.setAttribute("aria-label", `Edit ${C.ruleName(r, i)}`);
    editBtn.innerHTML = ICONS.edit;

    const delBtn = document.createElement("button");
    delBtn.className = "icon del";
    delBtn.dataset.ruleDelete = i;
    delBtn.title = "Delete rule";
    delBtn.setAttribute("aria-label", `Delete ${C.ruleName(r, i)}`);
    delBtn.innerHTML = ICONS.trash;

    head.append(idSpan, kindSpan, switchLabel, editBtn, delBtn);

    // body
    const body = document.createElement("div");
    body.className = "rule-body";

    const fromFlow = document.createElement("div");
    fromFlow.className = "rule-flow";
    const fromLabel = document.createElement("span");
    fromLabel.className = "flow-label";
    fromLabel.textContent = "FROM";
    const fromDiv = document.createElement("div");
    fromDiv.className = "from";
    const fromList = C.getFromList(r);
    fromList.forEach((f) => {
      const line = document.createElement("div");
      appendUrlText(line, f);
      fromDiv.appendChild(line);
    });
    fromFlow.append(fromLabel, fromDiv);

    const toFlow = document.createElement("div");
    toFlow.className = "rule-flow";
    const toLabel = document.createElement("span");
    toLabel.className = "flow-label";
    toLabel.textContent = "TO";
    const toDiv = document.createElement("div");
    toDiv.className = "to";
    appendUrlText(toDiv, r.to || "");
    toFlow.append(toLabel, toDiv);

    body.append(fromFlow, toFlow);
    if (r.description) {
      const descDiv = document.createElement("div");
      descDiv.className = "rule-desc";
      descDiv.textContent = r.description;
      body.appendChild(descDiv);
    }

    ruleDiv.append(head, body);

    if (warn) {
      const warnDiv = document.createElement("div");
      warnDiv.className = "rule-warn";
      warnDiv.textContent = `Not applied: ${warn}`;
      ruleDiv.appendChild(warnDiv);
    }

    box.appendChild(ruleDiv);
  });
}

function renderAll() {
  renderAemSettings();
  renderRulesList();
}

function setJsonText(text) {
  $("jsonArea").value = text;
  syncJson();
}

function syncJson() {
  const text = $("jsonArea").value;
  renderJsonHighlight($("jsonHighlight"), text);
  const s = $("jsonStatus");
  try { JSON.parse(text); s.textContent = "✓ Valid JSON"; s.className = "status ok"; }
  catch (e) { s.textContent = "✗ " + e.message; s.className = "status err"; }
}

// ─── Collect / Load / Save ──────────────────────────────────
function collectUiToConfig() {
  ensureShape();
  const aem = currentConfig.aemAuthorRewrite;
  aem.enabled = $("aemEnabled").checked;
  aem.instantRedirect = $("aemInstant").checked;
  aem.localhostBase = aem.localhostBase || DEFAULT_BASE;
  aem.defaultSiteName = $("aemSiteName").value.trim() || "mysite";
}

async function send(msg) {
  const res = await chrome.runtime.sendMessage(msg);
  if (!res || res.status === "error") throw new Error(res?.error || "No response from background");
  return res;
}

async function refreshEditorButton() {
  let tab = null;
  try { [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch {}
  const urlObj = C.parseUrl(tab?.url);
  $("editorBtnLabel").textContent = urlObj?.pathname.startsWith("/editor.html/") ? "Switch to Preview" : "Open in AEM Editor";
}

async function loadData() {
  try {
    const res = await send({ type: "GET_STATUS" });
    if (res.config) currentConfig = res.config;
  } catch (err) {
    toast("Could not load config: " + err.message);
  }
  ensureShape();
  renderAll();
  await refreshEditorButton();
  setDirty(false);
}

async function persist(msg, isAuto = false) {
  const res = await send(msg);
  currentConfig = res.config;
  ensureShape();
  // Don't re-render inputs the user may still be typing in during an auto-save
  if (activeTab() === "json") { if (!isAuto) setJsonText(JSON.stringify(currentConfig, null, 2)); }
  else if (isAuto) { renderRulesList(); renderTags("liveDomainsList", currentConfig.aemAuthorRewrite.liveDomains, "domain"); }
  else renderAll();
  setDirty(false);
  if (res.skipped?.length) {
    toast(`Saved. Skipped ${res.skipped.length} rule(s): ${res.skipped.map((s) => `${s.name} (${s.reason})`).join("; ")}`, 5000);
  } else {
    toast(isAuto ? "✓ Auto-saved" : "✓ Saved & applied");
  }
}

async function saveAllConfig(isAuto = false) {
  try {
    if (!leaveTab(activeTab())) return;
    await persist({ type: "SAVE_CONFIG", config: currentConfig }, isAuto);
  } catch (err) {
    if (!isAuto) toast("Save failed: " + err.message);
  }
}

// ─── Current page path + copy ───────────────────────────────
let pageUrlObj = null;

async function refreshPagePath() {
  let tab = null;
  try { [tab] = await chrome.tabs.query({ active: true, currentWindow: true }); } catch {}
  pageUrlObj = C.parseUrl(tab?.url);
  const ok = !!pageUrlObj && C.isHttp(tab.url);
  const text = ok ? pageUrlObj.pathname + pageUrlObj.search + pageUrlObj.hash : "-";
  $("pagePath").textContent = text;
  $("pagePath").title = ok ? pageUrlObj.href : "No page";
  $("copyPathBtn").disabled = $("copyUrlBtn").disabled = !ok;
}

async function copyText(btn, text, label) {
  try {
    await navigator.clipboard.writeText(text);
    btn.classList.add("done");
    setTimeout(() => btn.classList.remove("done"), 1000);
    toast(`Copied ${label}`);
  } catch (err) {
    toast("Copy failed: " + err.message);
  }
}

$("copyPathBtn").addEventListener("click", () => {
  if (pageUrlObj) copyText($("copyPathBtn"), pageUrlObj.pathname + pageUrlObj.search + pageUrlObj.hash, "path");
});
$("copyUrlBtn").addEventListener("click", () => {
  if (pageUrlObj) copyText($("copyUrlBtn"), pageUrlObj.href, "URL");
});
refreshPagePath();
// ─── Open target: current tab or new tab (remembered) ───────
let openTarget = localStorage.getItem("openTarget") === "new" ? "new" : "current";

function renderOpenTarget() {
  document.querySelectorAll(".open-target .seg").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.target === openTarget)));
}
document.querySelectorAll(".open-target .seg").forEach((b) => b.addEventListener("click", () => {
  openTarget = b.dataset.target;
  localStorage.setItem("openTarget", openTarget);
  renderOpenTarget();
}));
renderOpenTarget();

async function openUrl(tab, url) {
  if (openTarget === "current" && tab?.id != null) return chrome.tabs.update(tab.id, { url });
  if (openTarget === "current") {
    const [cur] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (cur) return chrome.tabs.update(cur.id, { url });
  }
  return chrome.tabs.create({ url, index: tab ? tab.index + 1 : undefined });
}
// ─── Edit mode (toggle AEM Editor / Preview) ────────────────
$("openInEditorBtn").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const urlObj = C.parseUrl(tab?.url);
  if (!urlObj) return toast("Invalid page URL");

  const aem = currentConfig.aemAuthorRewrite;
  const base = (aem.localhostBase || DEFAULT_BASE).replace(/\/+$/, "");
  const tail = urlObj.search + urlObj.hash;
  let path = C.cleanSlashes(urlObj.pathname);

  // Đang ở Editor (/editor.html/...) -> Về Preview (bỏ /editor.html)
  if (path.startsWith("/editor.html/")) {
    const previewPath = path.slice("/editor.html".length);
    await openUrl(tab, base + previewPath + tail);
    return toast("Switched to Preview");
  }

  // Đang ở Preview -> Mở trong Editor (/editor.html/page...)
  // Đảm bảo có .html nếu chưa có phần mở rộng
  const lastSeg = path.split("/").pop() || "";
  if (!lastSeg.includes(".")) {
    path = path.replace(/\/+$/, "") + ".html";
  }

  await openUrl(tab, `${base}/editor.html${path.startsWith("/") ? "" : "/"}${path}${tail}`);
  toast("Opened in AEM Editor");
});

// ─── Open the current resource in CRX/DE Lite ───────────────
$("openInCrxBtn").addEventListener("click", async () => {
  const base = (currentConfig.aemAuthorRewrite.localhostBase || DEFAULT_BASE).replace(/\/+$/, "");
  let hash = "";
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const urlObj = C.parseUrl(tab?.url);
    if (urlObj) {
      const path = C.cleanSlashes(urlObj.pathname)
        .replace(/^\/editor\.html/, "")
        .replace(/\.html$/, "");
      if (path.startsWith("/content/")) hash = "#" + path;
    }
  } catch {}
  try {
    await openUrl(null, `${base}/crx/de/index.jsp${hash}`);
  } catch (err) {
    toast("Could not open CRX/DE: " + err.message);
  }
});

// ─── Events ─────────────────────────────────────────────────
$("saveAllBtn").addEventListener("click", () => saveAllConfig(false));

// Any form change marks the config as dirty
["aemEnabled", "aemSiteName", "aemInstant"].forEach((id) => {
  $(id).addEventListener("input", () => { collectUiToConfig(); setDirty(); });
});

// Live domain: scheme comes from the selector, the user only types the host.
// A pasted full URL is accepted too: its scheme wins and the path is dropped.
function addDomain() {
  const input = $("newLiveDomainInput");
  const raw = input.value.trim();
  if (!raw) return;
  const pastedScheme = raw.match(/^(https?):\/\//i)?.[1]?.toLowerCase();
  if (pastedScheme) $("newLiveDomainScheme").value = pastedScheme;
  const origin = C.toOrigin(raw, $("newLiveDomainScheme").value);
  if (!origin) return toast("Invalid domain");

  const aem = currentConfig.aemAuthorRewrite;
  if (origin === C.toOrigin(aem.localhostBase || DEFAULT_BASE, "http")) return toast("Live domain cannot be the localhost base (redirect loop)");
  if (aem.liveDomains.includes(origin)) return toast("Already exists");

  aem.liveDomains.push(origin);
  input.value = "";
  renderAemSettings();
  setDirty();
}

$("addLiveDomainBtn").addEventListener("click", addDomain);
$("newLiveDomainInput").addEventListener("keydown", (e) => e.key === "Enter" && addDomain());
// Typing/pasting "https://..." switches the selector and strips the scheme from the field
$("newLiveDomainInput").addEventListener("input", (e) => {
  const m = e.target.value.match(/^\s*(https?):\/\/(.*)$/i);
  if (!m) return;
  $("newLiveDomainScheme").value = m[1].toLowerCase();
  e.target.value = m[2];
});

// Event delegation: no need to re-bind listeners after each render
$("liveDomainsList").addEventListener("click", (e) => {
  const b = e.target.closest("[data-domain]");
  if (!b) return;
  currentConfig.aemAuthorRewrite.liveDomains.splice(+b.dataset.domain, 1);
  renderAemSettings(); setDirty();
});
$("rulesContainer").addEventListener("change", (e) => {
  if (e.target.dataset.ruleToggle === undefined) return;
  currentConfig.rules[+e.target.dataset.ruleToggle].enabled = e.target.checked;
  renderRulesList(); setDirty();
});

function startEditRule(idx) {
  const r = currentConfig.rules[idx];
  if (!r) return;
  editingRuleIndex = idx;
  $("rulesFormTitle").textContent = `Edit rule: ${C.ruleName(r, idx)}`;
  $("ruleNameInput").value = r.name || "";
  $("ruleTypeInput").value = r.matchType || "prefix";
  $("ruleFromInput").value = C.getFromList(r).join("\n");
  $("ruleToInput").value = r.to || "";
  $("ruleExcludeInput").value = C.getExcludeList(r).join("\n");
  $("ruleDescInput").value = r.description || "";
  $("addRuleBtnLabel").textContent = "Save changes";
  $("cancelRuleEditBtn").classList.remove("hidden");
  $("ruleFormCard").scrollIntoView({ behavior: "smooth", block: "start" });
  $("ruleFromInput").focus();
}

const RULE_FORM_FIELDS = ["ruleNameInput", "ruleFromInput", "ruleToInput", "ruleExcludeInput", "ruleDescInput"];

function cancelEditRule() {
  editingRuleIndex = null;
  $("rulesFormTitle").textContent = "Add new rule";
  RULE_FORM_FIELDS.forEach((i) => ($(i).value = ""));
  $("addRuleBtnLabel").textContent = "Add rule";
  $("cancelRuleEditBtn").classList.add("hidden");
}

$("rulesContainer").addEventListener("click", (e) => {
  const editBtn = e.target.closest("[data-rule-edit]");
  if (editBtn) return startEditRule(+editBtn.dataset.ruleEdit);
  const delBtn = e.target.closest("[data-rule-delete]");
  if (delBtn) {
    const idx = +delBtn.dataset.ruleDelete;
    if (editingRuleIndex === idx) cancelEditRule();
    else if (editingRuleIndex !== null && editingRuleIndex > idx) editingRuleIndex--;
    currentConfig.rules.splice(idx, 1);
    renderRulesList(); setDirty();
  }
});

$("cancelRuleEditBtn").addEventListener("click", cancelEditRule);

$("addRuleBtn").addEventListener("click", () => {
  const fromRaw = $("ruleFromInput").value.trim();
  const to = $("ruleToInput").value.trim();
  const matchType = $("ruleTypeInput").value;

  if (!fromRaw || !to) return toast("From and To are required");

  const fromList = fromRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!fromList.length) return toast("At least one source URL is required");

  // Name is a free label: optional and may repeat (rules are identified by position)
  const idx = editingRuleIndex !== null ? editingRuleIndex : currentConfig.rules.length;
  const name = $("ruleNameInput").value.trim() || `Rule ${idx + 1}`;
  const from = fromList.length > 1 ? fromList : fromList[0];
  const enabled = editingRuleIndex !== null ? (currentConfig.rules[editingRuleIndex]?.enabled ?? true) : true;
  const excludeList = $("ruleExcludeInput").value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const ruleData = { name, description: $("ruleDescInput").value.trim(), enabled, matchType: C.resolveMatchType({ matchType, from }), from, to };
  // Preserve fields the form does not edit (id), and add excludes only when present.
  if (editingRuleIndex !== null && currentConfig.rules[editingRuleIndex]?.id) ruleData.id = currentConfig.rules[editingRuleIndex].id;
  if (excludeList.length) ruleData.exclude = excludeList;

  // Validate against the full rule set: rejects invalid regex and recursive / looping rules
  const nextRules = [...currentConfig.rules];
  nextRules[idx] = { ...ruleData, enabled: true };
  const issue = C.validateRules(nextRules, currentConfig.aemAuthorRewrite).find((i) => i.index === idx);
  if (issue) return toast(`✗ ${issue.reason}`, 5000);

  if (editingRuleIndex !== null) {
    currentConfig.rules[editingRuleIndex] = ruleData;
    cancelEditRule();
    toast("✓ Rule updated");
  } else {
    currentConfig.rules.push(ruleData);
    RULE_FORM_FIELDS.forEach((i) => ($(i).value = ""));
    toast("✓ Rule added");
  }

  renderRulesList(); setDirty();
});

// JSON editor
$("jsonArea").addEventListener("input", () => {
  syncJson();
  // Only auto-save once the JSON is valid
  try {
    JSON.parse($("jsonArea").value);
    setDirty();
  } catch {
    // still typing
  }
});
$("jsonArea").addEventListener("scroll", (e) => {
  $("jsonHighlight").scrollTop = e.target.scrollTop;
  $("jsonHighlight").scrollLeft = e.target.scrollLeft;
});
$("copyJsonBtn").addEventListener("click", () => copy($("jsonArea").value));
$("formatJsonBtn").addEventListener("click", () => {
  try { setJsonText(JSON.stringify(JSON.parse($("jsonArea").value), null, 2)); toast("✓ Formatted"); }
  catch { toast("Invalid JSON"); }
});
$("resetBtn").addEventListener("click", async () => {
  if (!confirm("Restore the whole configuration to defaults?")) return;
  try { await persist({ type: "RESET_CONFIG" }); } catch (err) { toast("Error: " + err.message); }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "s" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveAllConfig(false); }
});

// Theme toggle lives in theme.js (loaded in <head>).

// ─── Init ───────────────────────────────────────────────────
loadData();
