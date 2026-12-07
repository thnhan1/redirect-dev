# Store screenshots

Assets for the Chrome Web Store / Firefox AMO listing.

## Store upload (1280 × 800, PNG)

Upload these in order. Chrome Web Store accepts 1280 × 800 or 640 × 400 PNG/JPEG screenshots and allows up to five.

| File | Focus |
| --- | --- |
| `01-aem-author-light.png` | AEM author workflow, Editor + CRX/DE quick actions |
| `02-color-coded-rules.png` | Redirect rules with green HTTPS and orange HTTP |
| `03-json-config.png` | JSON editor with syntax highlighting and validation |
| `04-dark-theme.png` | Higher-contrast dark theme |
| `05-dark-rules.png` | Color-coded rules in dark mode |

## Popup captures (`popup/`)

Raw 2× captures of the extension popup (840 px wide). They are useful for READMEs, release notes, or other listings, but are **not** Chrome Web Store screenshots (wrong dimensions). The store-ready images above already embed these captures.

## Regenerate

All images are produced from the current popup UI (demo config, mocked `chrome` API):

```bash
cd tools && npm i && node capture-screenshots.js
```

Requires Chrome or Edge (set `CHROME_PATH` if it is not auto-detected).
