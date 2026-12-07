# Redirect local

A lightweight, powerful Manifest V3 Chrome Extension for local web developers and **Adobe Experience Manager (AEM)** authors.

Automatically redirects live-site URLs into local AEM Author environments, recovers 404 missing `.html` pages, and executes instant native URL redirect rules with recursion loop protection.

---

## ✨ Features

- **⚡ AEM Author Rewriter**: Automatically rewrites live domains (or nested URLs accidentally pasted into localhost) into `http://localhost:4502/content/{site}/...html`. Only redirects when the local target returns HTTP 200.
- **✏️ One-Click AEM Actions**: Toggle the current AEM page between **Preview** and **Editor** (`/editor.html/...`), or jump straight to the current resource in **CRX/DE Lite**.
- **📋 Native DNR Rules**: Custom redirect rules compiled directly into Chrome's **DeclarativeNetRequest (DNR)** engine for instant, C++ native redirection speed before network requests go out.
- **🛡️ Anti-Recursion Engine**: Advanced loop detection prevents circular redirects (such as `/index/index/index...` or ping-pong chains) before rules are saved.
- **🔍 404 Auto-Fix**: Automatically appends `.html` or prefixes `/content/{site}` when a local page returns 404 or 403. Always on, no configuration needed.
- **💾 Silent Auto-Save**: All changes are automatically debounced and saved in the background.
- **🌓 Light & Dark Theme**: Built-in dark mode with automatic OS preference sync.

---

## 🖼️ Store Screenshots

Chrome Web Store-ready images live in [`screenshots/`](./screenshots). Upload the five `1280×800` PNGs in filename order. Raw 2× popup captures are available in `screenshots/popup/`.

---

## 🚀 Build & Packaging

### Build & Package

Run the zero-dependency build script:

```bash
npm run build           # Builds unpacked folders & .zip packages in dist/
npm run build:chrome    # Builds only Chrome target
npm run build:firefox   # Builds only Firefox target
```

Output in `dist/`:
- `dist/chrome/` & `dist/chrome.zip` (for Chrome Web Store)
- `dist/firefox/` & `dist/firefox.zip` (ready for addons.mozilla.org)

### Installation & Testing

#### Chrome / Edge / Chromium
1. Open `chrome://extensions/` (or `edge://extensions/`).
2. Enable **Developer mode** in the top right corner.
3. Click **Load unpacked**.
4. Select `dist/chrome` (or the project root folder).

#### Firefox
- **Local testing**: Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on...**, and select `dist/firefox/manifest.json`.
- **Add-on submission**: Upload `dist/firefox.zip` directly to [addons.mozilla.org (AMO)](https://addons.mozilla.org/).

### Install via Extension store
- Chrome/Edge: [Install Now](https://chromewebstore.google.com/detail/nammcnlocinediehekepkbimplmidhao)
- Firefox: Updating
---

## ⚙️ Configuration Format

A complete, ready-to-use example lives in [`sample-config.json`](sample-config.json) — copy it into the popup's JSON tab and replace `mysite` with your site name.

You can configure options through the popup UI or directly edit the **JSON** tab:

```json
{
  "rules": [
    {
      "name": "Localhost HTTPS to HTTP",
      "description": "Redirect https://localhost:4502/* → http://localhost:4502/*",
      "enabled": true,
      "matchType": "prefix",
      "from": "https://localhost:4502/",
      "to": "http://localhost:4502/"
    }
  ],
  "aemAuthorRewrite": {
    "enabled": true,
    "localhostBase": "http://localhost:4502",
    "defaultSiteName": "mysite",
    "liveDomains": [
      "https://example.com"
    ]
  }
}
```

### Match types

| Type | `from` | Behavior |
|------|--------|----------|
| `prefix` | URL prefix | Literal prefix match, the rest of the URL is kept. |
| `exact` | Full URL | Exact match only. |
| `wildcard` | URL with `*` | `*` captures a path part (never `?` or `#`). Captures fill the `*` in `to` in order, and the query/hash is kept. |
| `regex` | RE2-compatible regex | Full regex with `$1` / `\1` back-references. |

Wildcard example, map every `/en/...` page to its AEM path:

```json
{
  "name": "EN pages",
  "matchType": "wildcard",
  "from": "http://localhost:4502/en/*",
  "to": "http://localhost:4502/content/mysite/en/*.html"
}
```

- `/en/` and `/en` go to `/content/mysite/en/index.html` (an empty `*` becomes `index`).
- `/en/about/` goes to `/content/mysite/en/about.html` (trailing slash removed).
- `/en/about/team?x=1` goes to `/content/mysite/en/about/team.html?x=1`.
- Every `*` is replaced in order. The `.html` in `to` is added once, `/en/about.html` does not become `about.html.html`.
- `*` in `from` on a `prefix` rule is upgraded to `wildcard` automatically, so older configs keep working.

Rules are evaluated in order and the first matching rule wins. Anchored patterns do not affect other URLs, for example `/en/*` does not match `/en-us/...`. Note that `/en/*` also rewrites static assets under `/en/` (for example `/en/x.css` becomes `/en/x.css.html`), so keep such files out of the wildcard path.

### Excludes (native `allow` rules)

Every rule accepts an optional `exclude` list of regexes. A URL matching any of them is never rewritten by that rule. Each pattern compiles into a higher-priority DNR `allow` rule, so exclusions are evaluated in the browser's native C++ engine too — no service-worker wake-up.

```json
{
  "matchType": "regex",
  "from": "^http://localhost:4502/([^/?#][^?#]*?)(?:\\.html)?/*([?#].*)?$",
  "to": "http://localhost:4502/content/mysite/$1.html$2",
  "exclude": [
    "^http://localhost:4502/(?:libs|apps|etc)(?:[/?#]|$)",
    "^http://localhost:4502/[^?#]*\\.(?:css|js|png)(?:[?#]|$)"
  ]
}
```

Keep `from` and `exclude` free of lookaheads/lookbehinds/back-references (`(?!…)`, `(?<=…)`, `\1`): the DNR regex engines (RE2 in Chrome, the Rust regex crate in Firefox) do not support them, and a rule using them falls back to the slower service-worker path.

---

## 🔒 Privacy & Permissions

- **100% Local**: No external analytics, tracking, or network requests to third parties.
- See full details in [PRIVACY_POLICY.md](./PRIVACY_POLICY.md).

---

## 📄 License

This project is licensed under the [MIT License](./LICENSE).
