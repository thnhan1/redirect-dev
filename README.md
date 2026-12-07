# Redirect local

Browser extension for developers working with a local AEM author instance (`http://localhost:4502` by default).

**Features**

- Rewrites live-site URLs pasted into localhost to `/content/{site}/...html`
- 404/403 auto-fix: appends `.html` or the `/content/{site}` prefix
- Redirect rules run in the browser's native DNR engine (C++), with loop protection
- Optional per-rule `exclude` regexes, compiled to native `allow` rules
- Quick actions: Preview ↔ Editor, open current resource in CRX/DE Lite
- Light & dark theme

| | |
|---|---|
| ![AEM author panel](screenshots/01-aem-author-light.png) | ![Color-coded rules](screenshots/02-color-coded-rules.png) |
| ![JSON config editor](screenshots/03-json-config.png) | ![Dark theme](screenshots/04-dark-theme.png) |

## Install

[![Chrome Web Store](badges/chrome-web-store.svg)](https://chromewebstore.google.com/detail/redirect-local/nammcnlocinediehekepkbimplmidhao) [![Firefox Add-ons](badges/firefox-add-ons.svg)](https://addons.mozilla.org/en-US/firefox/addon/redirect-for-localhost/)

Dev build: `npm run build`, then load `dist/chrome` at `chrome://extensions/` (Developer mode), or `dist/firefox/manifest.json` at `about:debugging`.

## Configure

Use the popup UI or its JSON tab. Copy [`sample-config.json`](sample-config.json) and replace `mysite` with your site name.

Match types: `prefix`, `exact`, `wildcard` (`*`), `regex` (`$1` back-references). Rules are evaluated in order; the first match wins.

Every rule accepts an optional `exclude` list of regexes; matching URLs are never rewritten. Keep `from` and `exclude` free of lookaheads and back-references (`(?!…)`, `\1`) so rules stay native instead of falling back to the service worker.

## Build

```bash
npm run build           # dist/chrome + dist/firefox, unpacked and zipped
npm run build:chrome
npm run build:firefox
```

## Privacy

Fully local: no analytics, no tracking, no third-party requests. See [PRIVACY_POLICY.md](PRIVACY_POLICY.md).

## License

[MIT](LICENSE)
