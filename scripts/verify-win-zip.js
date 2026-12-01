#!/usr/bin/env node
'use strict';

/**
 * npm run verify:win-zip — check the real Windows release zip.
 *
 *   node scripts/verify-win-zip.js
 *   node scripts/verify-win-zip.js --zip <file> [--min-bytes N] [--max-bytes N]
 *
 * It reads <productName> and the version from desktop/package.json, opens
 * release/music-player-<version>-windows-x64.zip with a small central-directory
 * reader (no package) and checks:
 *
 *   one top folder    exactly one folder at the root, named <productName>
 *   app files         <productName>.exe, resources/app/package.json, policy.js, index.html
 *   web files match   every web file in resources/app/ (and www/) has the repo's SHA-256
 *   nothing excluded  no test/, android/, scripts/, out/, .git, *.map, keystores, docs, dev tools
 *   size              between 50 and 250 MB (tests pass other limits)
 *   page scripts      index.html links the styles and starts player-core.js then app.js
 *   app icon          assets/icon.png is a 256 × 256 PNG and the exe's icon group holds it
 *
 * Each check prints "PASS <check>" or "FAIL <check>: <what to do>"; any FAIL
 * exits with code 1. Paths inside the zip and every printed path use '/'.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { createRequire } = require('node:module');
const packaging = require('./package-windows.js');

const ROOT = path.resolve(__dirname, '..');
const DESKTOP_PACKAGE_PATH = path.join(ROOT, 'desktop', 'package.json');
const MB = 1024 * 1024;
const DEFAULT_MIN_BYTES = 50 * MB;
const DEFAULT_MAX_BYTES = 250 * MB;

const AGAIN = 'Run npm run package:win again.';
const ICON_FAIL = 'FAIL app icon: run npm run package:win again.';

/** The page's start-up files, in the order index.html must reference them. */
const PAGE_STYLES = ['design/tokens.css', 'css/styles.css'];
const PAGE_SCRIPTS = ['js/player-core.js', 'js/app.js'];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const shownPath = (p) => String(p).split(path.sep).join('/');

/* -------------------------------------------------------------------------
 * A small central-directory reader: names first, contents only when asked
 * ---------------------------------------------------------------------- */

function findEndOfDirectory(buffer) {
  const earliest = Math.max(0, buffer.length - (22 + 0xffff));
  for (let offset = buffer.length - 22; offset >= earliest; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw new Error('the file is not a zip (no end-of-central-directory record)');
}

/** [{ name, size, read() }] for every entry in the archive buffer. */
function readZipEntries(buffer) {
  const eocd = findEndOfDirectory(buffer);
  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('the zip central directory is damaged');
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength).replace(/\\/g, '/');
    entries.push({
      name,
      size,
      read() {
        if (buffer.readUInt32LE(localOffset) !== 0x04034b50) {
          throw new Error('the zip entry ' + name + ' is damaged');
        }
        const start = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
        const stored = buffer.subarray(start, start + compressedSize);
        if (method === 0) return Buffer.from(stored);
        if (method === 8) return compressedSize === 0 ? Buffer.alloc(0) : zlib.inflateRawSync(stored);
        throw new Error('the zip entry ' + name + ' uses an unknown compression method');
      }
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/* -------------------------------------------------------------------------
 * What the zip must and must not hold
 * ---------------------------------------------------------------------- */

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** Every web file the player needs, as repo-relative '/' paths. */
function webFiles(root) {
  const files = ['index.html', 'design/tokens.css', 'css/styles.css', 'js/player-core.js', 'js/app.js'];
  const fontsDir = path.join(root, 'fonts');
  if (fs.existsSync(fontsDir)) {
    for (const name of fs.readdirSync(fontsDir).sort()) {
      if (name.endsWith('.woff2') || /^OFL.*\.txt$/i.test(name) || /licen[cs]e/i.test(name)) {
        files.push('fonts/' + name);
      }
    }
  }
  return files;
}

/** Packages that are build tools, never part of the running app. */
const DEV_TOOL_PACKAGES = ['electron', 'electron-builder', '@electron', 'resedit', 'pe-library', '.bin'];

/** Why a path inside <productName>/ must not ship, or null when it may. */
function excludedReason(rel) {
  const parts = rel.split('/');
  const base = parts[parts.length - 1];
  for (const folder of ['test', 'android', 'scripts', 'out', '.git']) {
    if (parts.slice(0, -1).includes(folder) || (base === folder && parts.length === 1)) return folder + '/';
  }
  if (base === '.git') return '.git';
  if (base.endsWith('.map')) return '*.map';
  if (base.endsWith('.jks') || base.endsWith('.keystore') || base === 'keystore.properties') return 'keystore';
  if (base === 'README.md' || base === 'DESIGN.md') return base;
  const modules = parts.indexOf('node_modules');
  if (modules !== -1 && DEV_TOOL_PACKAGES.includes(parts[modules + 1])) return 'dev tools';
  return null;
}

function isPng256(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 24 &&
    buffer.subarray(0, 8).equals(PNG_SIGNATURE) &&
    buffer.toString('ascii', 12, 16) === 'IHDR' &&
    buffer.readUInt32BE(16) === 256 && buffer.readUInt32BE(20) === 256;
}

/**
 * The images in the exe's main icon group, read with resedit (found through
 * desktop/package.json, like the packager). Each is the raw RT_ICON data.
 */
async function readExeIcons(exeBuffer) {
  const desktopRequire = createRequire(DESKTOP_PACKAGE_PATH);
  const { load } = desktopRequire('resedit/cjs');
  const PELibrary = desktopRequire('pe-library');
  const ResEdit = await load();
  const executable = PELibrary.NtExecutable.from(exeBuffer);
  const resources = PELibrary.NtExecutableResource.from(executable);
  const [mainGroup] = ResEdit.Resource.IconGroupEntry.fromEntries(resources.entries);
  if (!mainGroup) return [];
  const ids = mainGroup.icons.map((icon) => icon.iconID);
  return resources.entries
    .filter((entry) => entry.type === 3 && entry.lang === mainGroup.lang && ids.includes(entry.id))
    .map((entry) => Buffer.from(entry.bin));
}

/** Where index.html links the styles and starts the scripts, or the first problem. */
function pageProblem(html, has) {
  const scripts = Array.from(html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi), (match) => match[1]);
  const styles = Array.from(html.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi), (match) => match[1]);
  if (/src\/main\.ts/.test(html)) return 'src/main.ts is missing from the zip. ' + AGAIN;
  for (const file of PAGE_STYLES.concat(PAGE_SCRIPTS)) {
    if (!has(file)) return file + ' is missing from the zip. ' + AGAIN;
  }
  for (const file of PAGE_STYLES) {
    if (!styles.includes(file)) return 'index.html does not link ' + file + ' by a relative path. ' + AGAIN;
  }
  const core = scripts.indexOf(PAGE_SCRIPTS[0]);
  const app = scripts.indexOf(PAGE_SCRIPTS[1]);
  if (core === -1 || app === -1 || core > app) {
    return 'index.html must start js/player-core.js then js/app.js by relative paths. ' + AGAIN;
  }
  return null;
}

/* -------------------------------------------------------------------------
 * The checks
 * ---------------------------------------------------------------------- */

function defaults() {
  const manifest = JSON.parse(fs.readFileSync(DESKTOP_PACKAGE_PATH, 'utf8'));
  return {
    name: packaging.appNameFromManifest(manifest),
    zipPath: path.join(ROOT, 'release', packaging.zipName(manifest.version))
  };
}

function displayPath(target, root) {
  const relative = path.relative(root, target);
  return shownPath(relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : target);
}

/**
 * verifyWinZip(options) -> { ok, lines }
 * options: zipPath, name, root (the repo whose web files are the truth),
 * minBytes, maxBytes, readExeIcons (the exe icon reader; resedit by default).
 */
async function verifyWinZip(options) {
  const opts = Object.assign({}, options || {});
  const fallback = opts.name && opts.zipPath ? null : defaults();
  const name = opts.name || fallback.name;
  const zipPath = opts.zipPath || fallback.zipPath;
  const root = opts.root || ROOT;
  const minBytes = typeof opts.minBytes === 'number' ? opts.minBytes : DEFAULT_MIN_BYTES;
  const maxBytes = typeof opts.maxBytes === 'number' ? opts.maxBytes : DEFAULT_MAX_BYTES;
  const iconReader = opts.readExeIcons || readExeIcons;
  const lines = [];
  const pass = (check) => lines.push('PASS ' + check);
  const fail = (check, todo) => lines.push('FAIL ' + check + ': ' + todo);
  const shownZip = displayPath(zipPath, root);

  let buffer;
  try {
    buffer = fs.readFileSync(zipPath);
  } catch (error) {
    fail('zip found', shownZip + ' is missing. Run npm run package:win first.');
    return { ok: false, lines };
  }
  let entries;
  try {
    entries = readZipEntries(buffer);
  } catch (error) {
    fail('zip readable', shownZip + ' could not be read (' + error.message + '). ' + AGAIN);
    return { ok: false, lines };
  }
  const files = new Map();
  for (const entry of entries) {
    if (!entry.name.endsWith('/')) files.set(entry.name, entry);
  }
  const prefix = name + '/';
  const appPrefix = prefix + 'resources/app/';

  // (1) one top folder
  const tops = Array.from(new Set(entries.map((entry) => entry.name.split('/')[0])));
  const loose = entries.filter((entry) => !entry.name.includes('/'));
  if (tops.length === 1 && tops[0] === name && loose.length === 0) {
    pass('one top folder');
  } else {
    fail('one top folder', 'the zip must hold only the folder ' + name + '/ (found: ' + tops.slice(0, 5).join(', ') + '). ' + AGAIN);
  }

  // (2) app files
  const required = [prefix + name + '.exe', appPrefix + 'package.json', appPrefix + 'policy.js', appPrefix + 'index.html'];
  const missingApp = required.filter((file) => !files.has(file));
  if (missingApp.length === 0) {
    pass('app files');
  } else {
    fail('app files', missingApp.join(', ') + ' missing from the zip. ' + AGAIN);
  }

  // (3) web files match, by SHA-256, at the app root and in www/ when it is there
  const hasWww = Array.from(files.keys()).some((file) => file.startsWith(appPrefix + 'www/'));
  const webProblems = [];
  for (const rel of webFiles(root)) {
    const expected = sha256(fs.readFileSync(path.join(root, ...rel.split('/'))));
    for (const base of hasWww ? [appPrefix, appPrefix + 'www/'] : [appPrefix]) {
      const entry = files.get(base + rel);
      if (!entry) {
        webProblems.push(base + rel + ' is missing');
      } else if (sha256(entry.read()) !== expected) {
        webProblems.push(base + rel + ' differs from the project copy');
      }
    }
  }
  if (webProblems.length === 0) {
    pass('web files match');
  } else {
    fail('web files match', webProblems.slice(0, 3).join('; ') + '. ' + AGAIN);
  }

  // (4) nothing excluded
  const excluded = [];
  for (const entry of entries) {
    const rel = entry.name.startsWith(prefix) ? entry.name.slice(prefix.length) : entry.name;
    const reason = rel ? excludedReason(rel.replace(/\/$/, '')) : null;
    if (reason) excluded.push(entry.name + ' (' + reason + ')');
  }
  if (excluded.length === 0) {
    pass('nothing excluded');
  } else {
    fail('nothing excluded', excluded.slice(0, 3).join(', ') + ' must not be in the zip. ' + AGAIN);
  }

  // (5) size
  const bytes = buffer.length;
  const shownMb = (bytes / MB).toFixed(1) + ' MB';
  const limits = 'between ' + (minBytes / MB).toFixed(1).replace(/\.0$/, '') + ' and ' + (maxBytes / MB).toFixed(1).replace(/\.0$/, '') + ' MB';
  if (bytes < minBytes) {
    fail('size', 'the zip is ' + shownMb + ', so Electron is missing; it must be ' + limits + '. ' + AGAIN);
  } else if (bytes > maxBytes) {
    fail('size', 'the zip is ' + shownMb + ', so something unwanted got in; it must be ' + limits + '. ' + AGAIN);
  } else {
    pass('size');
  }

  // Page start-up files
  const pageRoots = hasWww ? [appPrefix, appPrefix + 'www/'] : [appPrefix];
  let pageFail = null;
  for (const base of pageRoots) {
    const page = files.get(base + 'index.html');
    if (!page) {
      pageFail = 'index.html is missing from the zip. ' + AGAIN;
      break;
    }
    pageFail = pageProblem(page.read().toString('utf8'), (file) => files.has(base + file));
    if (pageFail) break;
  }
  if (pageFail) fail('page scripts', pageFail);
  else pass('page scripts');

  // App icon
  const iconEntry = files.get(appPrefix + 'assets/icon.png');
  const exeEntry = files.get(prefix + name + '.exe');
  let iconOk = false;
  if (iconEntry && exeEntry) {
    const png = iconEntry.read();
    if (isPng256(png)) {
      try {
        const icons = await iconReader(exeEntry.read());
        iconOk = icons.some((icon) => Buffer.from(icon).equals(png));
      } catch (error) {
        iconOk = false;
      }
    }
  }
  if (iconOk) pass('app icon');
  else lines.push(ICON_FAIL);

  return { ok: lines.every((line) => line.startsWith('PASS ')), lines };
}

/* -------------------------------------------------------------------------
 * CLI
 * ---------------------------------------------------------------------- */

function parseArgs(argv) {
  const options = {};
  const args = Array.isArray(argv) ? argv : [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    const value = args[index + 1];
    if (arg === '--zip' && value) {
      options.zipPath = path.resolve(String(value));
      index += 1;
    } else if ((arg === '--min-bytes' || arg === '--max-bytes') && value !== undefined && /^\d+$/.test(String(value))) {
      options[arg === '--min-bytes' ? 'minBytes' : 'maxBytes'] = Number(value);
      index += 1;
    } else {
      throw new Error('Unknown option ' + arg + '. Use: node scripts/verify-win-zip.js [--zip <file>] [--min-bytes N] [--max-bytes N]');
    }
  }
  return options;
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  const result = await verifyWinZip(options);
  for (const line of result.lines) console.log(line);
  return result.ok ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error('FAIL verify: ' + (error && error.message ? error.message : error) + ' ' + AGAIN);
      process.exitCode = 1;
    });
}

module.exports = {
  DEFAULT_MIN_BYTES,
  DEFAULT_MAX_BYTES,
  ICON_FAIL,
  readZipEntries,
  webFiles,
  excludedReason,
  readExeIcons,
  pageProblem,
  verifyWinZip,
  parseArgs,
  main
};
