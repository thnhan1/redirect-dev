// Regenerates every image in ../screenshots from the CURRENT popup UI.
//   cd tools && npm i && node capture-screenshots.js
// Requires Chrome or Edge (auto-detected, or set CHROME_PATH).
const fs = require("fs");
const path = require("path");
const puppeteer = require("puppeteer-core");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, "screenshots");
const POPUP_DIR = path.join(OUT, "popup");
const POPUP_URL = "file:///" + path.join(ROOT, "popup.html").replace(/\\/g, "/");

const CHROME = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
].find((p) => p && fs.existsSync(p));
if (!CHROME) throw new Error("Chrome/Edge not found. Set CHROME_PATH.");

// ─── Demo data ──────────────────────────────────────────────
const CONFIG = {
  rules: [
    { name: "Local HTTPS to HTTP", description: "Avoid certificate errors.", enabled: true, matchType: "prefix", from: "https://localhost:4502/", to: "http://localhost:4502/" },
    { name: "Legacy path remap", description: "Map old paths to the new tree.", enabled: true, matchType: "regex", from: "^http://localhost:4502/content/old/(.*)$", to: "http://localhost:4502/content/new/$1" },
    { name: "Example live site", description: "", enabled: false, matchType: "prefix", from: "https://example.com/", to: "http://localhost:4502/content/example.html" }
  ],
  aemAuthorRewrite: {
    enabled: true,
    instantRedirect: false,
    localhostBase: "http://localhost:4502",
    defaultSiteName: "mysite",
    liveDomains: ["https://example.com", "https://www.adobe.com"]
  }
};
const PAGE_URL = "http://localhost:4502/content/mysite/en/index.html";

const SLIDES = [
  { file: "01-aem-author-light.png", theme: "light", panel: "aem", pill: "AEM author workflow", title: "Local AEM,<br>one click away", sub: "Rewrite live URLs, auto-fix 404s, and jump between the AEM Editor and CRX/DE without breaking flow." },
  { file: "02-color-coded-rules.png", theme: "light", panel: "rules", pill: "Color-coded rules", title: "Every redirect,<br>easy to read", sub: "Scan sources and targets at a glance. HTTPS is green, HTTP is orange, and every rule stays legible." },
  { file: "03-json-config.png", theme: "light", panel: "json", pill: "Local-first config", title: "Your config,<br>still yours", sub: "Edit raw JSON with syntax highlighting, instant validation, and one-click formatting." },
  { file: "04-dark-theme.png", theme: "dark", panel: "aem", pill: "Light &amp; dark", title: "Built for<br>late-night debugging", sub: "A higher-contrast dark theme keeps surfaces, controls, and rules clear when the lights go down." },
  { file: "05-dark-rules.png", theme: "dark", panel: "rules", pill: "Dark mode", title: "Rules that stay<br>readable in the dark", sub: "The same color-coded rule list, tuned for low-light sessions with clearer elevation and contrast." }
];

// ─── Popup capture ──────────────────────────────────────────
async function openPopup(browser, theme) {
  const page = await browser.newPage();
  await page.setViewport({ width: 420, height: 560, deviceScaleFactor: 2 });
  await page.evaluateOnNewDocument((theme, config, pageUrl) => {
    try { localStorage.setItem("nec-theme", theme); localStorage.setItem("openTarget", "current"); } catch {}
    const clone = (o) => JSON.parse(JSON.stringify(o));
    window.chrome = {
      runtime: {
        sendMessage: async (m) => {
          if (m.type === "GET_STATUS") return { status: "ok", config: clone(config) };
          if (m.type === "SAVE_CONFIG") return { status: "saved", config: m.config, skipped: [] };
          return { status: "ok" };
        }
      },
      tabs: { query: async () => [{ id: 1, index: 0, url: pageUrl }], update: async () => {}, create: async () => {} }
    };
  }, theme, CONFIG, PAGE_URL);
  await page.goto(POPUP_URL, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => document.querySelector("#liveDomainsList .tag"));
  return page;
}

async function showPanel(page, panel) {
  await page.click(`.tab[data-tab="${panel}"]`);
  await new Promise((r) => setTimeout(r, 250));
}

async function shot(page) {
  return page.$eval("body", (b) => b.getBoundingClientRect().toJSON()).then((r) =>
    page.screenshot({ clip: { x: 0, y: 0, width: r.width, height: Math.ceil(r.height) }, type: "png" }));
}

// ─── Store composite ────────────────────────────────────────
function composite(s, popupB64, h) {
  const dark = s.theme === "dark";
  const top = Math.round((800 - h) / 2);
  return `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="../fonts/fonts.css"><style>
  *{box-sizing:border-box;margin:0}
  body{width:1280px;height:800px;overflow:hidden;position:relative;font-family:"Geist",system-ui,sans-serif;-webkit-font-smoothing:antialiased;
    background:${dark
      ? "radial-gradient(900px 500px at 85% 0%,rgba(30,64,120,.35),transparent 70%),radial-gradient(700px 400px at 0% 100%,rgba(16,70,60,.25),transparent 70%),#0a0a0d"
      : "radial-gradient(900px 520px at 90% 0%,#dfe5f7,transparent 70%),radial-gradient(700px 420px at 100% 100%,#f1e8e4,transparent 70%),linear-gradient(135deg,#f9f9fa,#f1f1f3)"};
    color:${dark ? "#f5f5f7" : "#0b0b0d"}}
  .brand{position:absolute;left:80px;top:54px;display:flex;align-items:center;gap:12px;font-size:21px;font-weight:620;letter-spacing:-.03em}
  .brand img{width:38px;height:38px;border-radius:11px}
  .copy{position:absolute;left:80px;top:252px;width:620px}
  .pill{display:inline-flex;align-items:center;gap:12px;height:36px;padding:0 14px;border-radius:999px;font-size:14px;font-weight:600;
    background:${dark ? "rgba(255,255,255,.04)" : "#fff"};border:1px solid ${dark ? "rgba(255,255,255,.14)" : "rgba(0,0,0,.06)"};box-shadow:0 1px 2px rgba(0,0,0,.05)}
  .bar{display:flex;width:46px;height:8px;border-radius:3px;overflow:hidden}.bar i{flex:1}
  h1{margin-top:28px;font-size:64px;line-height:1.02;font-weight:650;letter-spacing:-.045em}
  p{margin-top:24px;max-width:500px;font-size:20px;line-height:1.6;letter-spacing:-.01em;color:${dark ? "rgba(235,235,245,.62)" : "#52525b"}}
  .frame{position:absolute;left:782px;top:${top}px;width:422px;border-radius:16px;overflow:hidden;
    border:1px solid ${dark ? "rgba(255,255,255,.14)" : "rgba(0,0,0,.08)"};
    box-shadow:${dark ? "0 30px 80px rgba(0,0,0,.6)" : "0 30px 70px rgba(30,40,80,.18),0 2px 6px rgba(0,0,0,.06)"}}
  .frame img{display:block;width:420px}
  </style></head><body>
  <div class="brand"><img src="../icons/icon48.png" alt="">Redirect local</div>
  <div class="copy"><div class="pill"><span class="bar"><i style="background:#2563eb"></i><i style="background:#0f7a4f"></i><i style="background:#ee9a1d"></i></span>${s.pill}</div>
  <h1>${s.title}</h1><p>${s.sub}</p></div>
  <div class="frame"><img src="data:image/png;base64,${popupB64}"></div>
  </body></html>`;
}

(async () => {
  fs.mkdirSync(POPUP_DIR, { recursive: true });
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--allow-file-access-from-files", "--force-color-profile=srgb"] });
  const store = {}; // `${theme}-${panel}` -> { b64, h }

  for (const theme of ["light", "dark"]) {
    const page = await openPopup(browser, theme);
    for (const panel of ["aem", "rules", "json"]) {
      await showPanel(page, panel);
      // Store frame: the popup as the user sees it (fixed height, list scrolled to the saved rules).
      await page.evaluate((panel) => {
        const m = document.querySelector("main");
        m.scrollTop = 0;
        if (panel === "rules") {
          const head = [...document.querySelectorAll("#panel-rules .section-head")].pop();
          m.scrollTop = head.getBoundingClientRect().top - m.getBoundingClientRect().top + m.scrollTop - 12;
        }
      }, panel);
      const png = await shot(page);
      store[`${theme}-${panel}`] = { b64: png.toString("base64"), h: png.readUInt32BE(20) / 2 };

      // Raw capture: whole panel, no scrolling.
      const full = await page.addStyleTag({ content: "body{max-height:none!important}main{overflow:visible!important}" });
      await page.evaluate(() => (document.querySelector("main").scrollTop = 0));
      const name = { aem: "author", rules: "rules", json: "json" }[panel];
      fs.writeFileSync(path.join(POPUP_DIR, `${name}-${theme}.png`), await shot(page));
      await full.evaluate((e) => e.remove());
    }
    await page.close();
  }

  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  for (const s of SLIDES) {
    const { b64, h } = store[`${s.theme}-${s.panel}`];
    const file = path.join(OUT, `.tmp-${s.file}.html`);
    fs.writeFileSync(file, composite(s, b64, h));
    await page.goto("file:///" + file.replace(/\\/g, "/"), { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(OUT, s.file), type: "png" });
    fs.unlinkSync(file);
    console.log("✓", s.file);
  }
  await browser.close();
  console.log("✓ popup captures in screenshots/popup");
})().catch((e) => { console.error(e); process.exit(1); });
