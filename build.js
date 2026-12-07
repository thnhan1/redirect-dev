const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const ROOT_DIR = __dirname;
const DIST_DIR = path.join(ROOT_DIR, "dist");

const COMMON_FILES = [
  "background.js",
  "rules-core.js",
  "popup.html",
  "popup.js",
  "popup.css",
  "theme.js",
  "config.json",
  "LICENSE"
];

const COMMON_DIRS = [
  "icons",
  "fonts"
];

const TARGETS = {
  chrome: {
    name: "Chrome / Chromium",
    manifest: "manifest.json",
    outDir: path.join(DIST_DIR, "chrome"),
    zipFile: path.join(DIST_DIR, "chrome.zip")
  },
  firefox: {
    name: "Firefox",
    manifest: "manifest.firefox.json",
    outDir: path.join(DIST_DIR, "firefox"),
    zipFile: path.join(DIST_DIR, "firefox.zip")
  }
};

function createZip(sourceDir, outZipPath) {
  const files = [];
  function walk(dir, rel) {
    for (const item of fs.readdirSync(dir)) {
      const full = path.join(dir, item);
      const fileRel = rel ? `${rel}/${item}` : item;
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        walk(full, fileRel);
      } else {
        files.push({ full, rel: fileRel.replace(/\\/g, "/") });
      }
    }
  }
  walk(sourceDir, "");

  const localHeaders = [];
  const centralHeaders = [];
  let offset = 0;

  for (const f of files) {
    const data = fs.readFileSync(f.full);
    const uncompressedSize = data.length;
    const crc = zlib.crc32 ? zlib.crc32(data) : 0;
    const compressed = zlib.deflateRawSync(data);
    const compressedSize = compressed.length;
    const nameBuf = Buffer.from(f.rel, "utf8");

    // Local Header
    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); // min version
    lh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lh.writeUInt16LE(8, 8); // compression: deflate
    lh.writeUInt16LE(0, 10); // time
    lh.writeUInt16LE(0, 12); // date
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(compressedSize, 18);
    lh.writeUInt32LE(uncompressedSize, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    nameBuf.copy(lh, 30);

    localHeaders.push(lh, compressed);

    // Central Directory Header
    const ch = Buffer.alloc(46 + nameBuf.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4); // made by
    ch.writeUInt16LE(20, 6); // version needed
    ch.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    ch.writeUInt16LE(8, 10); // compression: deflate
    ch.writeUInt16LE(0, 12); // time
    ch.writeUInt16LE(0, 14); // date
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(compressedSize, 20);
    ch.writeUInt32LE(uncompressedSize, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30); // extra len
    ch.writeUInt16LE(0, 32); // comment len
    ch.writeUInt16LE(0, 34); // disk start
    ch.writeUInt16LE(0, 36); // internal attrs
    ch.writeUInt32LE(0, 38); // external attrs
    ch.writeUInt32LE(offset, 42); // offset of local header
    nameBuf.copy(ch, 46);

    centralHeaders.push(ch);
    offset += lh.length + compressedSize;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const ch of centralHeaders) cdSize += ch.length;

  // End of Central Directory
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk num
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(files.length, 8); // entries on disk
  eocd.writeUInt16LE(files.length, 10); // total entries
  eocd.writeUInt32LE(cdSize, 12); // size of CD
  eocd.writeUInt32LE(cdOffset, 16); // offset of CD
  eocd.writeUInt16LE(0, 20); // comment len

  const outBuf = Buffer.concat([...localHeaders, ...centralHeaders, eocd]);
  fs.writeFileSync(outZipPath, outBuf);
}

function buildTarget(targetKey) {
  const target = TARGETS[targetKey];
  if (!target) {
    console.error(`Unknown target: ${targetKey}. Available targets: chrome, firefox`);
    process.exit(1);
  }

  console.log(`\n📦 Building for ${target.name}...`);
  fs.rmSync(target.outDir, { recursive: true, force: true });
  fs.mkdirSync(target.outDir, { recursive: true });

  // 1. Copy manifest
  const manifestSrc = path.join(ROOT_DIR, target.manifest);
  const manifestDest = path.join(target.outDir, "manifest.json");
  fs.copyFileSync(manifestSrc, manifestDest);
  console.log(`  ✓ Manifest: ${target.manifest} → manifest.json`);

  // 2. Copy common files
  for (const file of COMMON_FILES) {
    const src = path.join(ROOT_DIR, file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(target.outDir, file));
      console.log(`  ✓ File: ${file}`);
    }
  }

  // 3. Copy common directories
  for (const dir of COMMON_DIRS) {
    const src = path.join(ROOT_DIR, dir);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(target.outDir, dir), { recursive: true });
      console.log(`  ✓ Dir: ${dir}/`);
    }
  }

  // 4. Create ZIP archive with manifest.json at root
  createZip(target.outDir, target.zipFile);
  console.log(`  ✓ Package: ${path.relative(ROOT_DIR, target.zipFile)}`);

  console.log(`✅ ${target.name} build ready!`);
  console.log(`   - Unpacked folder: dist/${targetKey}`);
  console.log(`   - Store ZIP archive: dist/${targetKey}.zip`);
}

const args = process.argv.slice(2).map((a) => a.toLowerCase().replace(/^--?/, ""));
const targetKeys = args.length > 0 && args[0] !== "all" ? [args[0]] : Object.keys(TARGETS);

for (const key of targetKeys) {
  buildTarget(key);
}

console.log(`
🎉 Build complete!
  - Firefox AMO Upload: Upload "dist/firefox.zip" directly to addons.mozilla.org
  - Chrome Web Store Upload: Upload "dist/chrome.zip" to Chrome Web Store
  - Local Dev Testing:
      • Chrome:  Load unpacked from "dist/chrome" at chrome://extensions/
      • Firefox: Load temporary add-on from "dist/firefox/manifest.json" at about:debugging
`);
