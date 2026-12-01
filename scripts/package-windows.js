#!/usr/bin/env node
'use strict';

/**
 * npm run package:win — build the Windows release zip from the desktop shell.
 *
 * The six steps, in order:
 *   1. delete desktop/out/ and the old zip of the same name;
 *   2. run scripts/sync-web.js for the desktop target;
 *   3. package desktop/ for win32/x64 into desktop/out/ (asar off, pruned);
 *   4. rename the packaged folder to <productName>;
 *      then write desktop/out/icon.ico and set the exe's main icon with resedit;
 *   5. zip that folder with scripts/zip-dir.js into
 *      release/music-player-<version>-windows-x64.zip;
 *   6. print "Windows zip ready: release/<name> (<size> MB)".
 *
 * Every path is worked out from this file's own location, so the command gives
 * the same result from any current folder. The packager and resedit are found
 * through desktop/package.json, whichever folder the command runs in.
 */

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { createRequire } = require('node:module');
const { makeIco, ICON_ERROR } = require('./make-ico.js');
const { writeZip } = require('./zip-dir.js');

const ROOT = path.resolve(__dirname, '..');
const DESKTOP = path.join(ROOT, 'desktop');
const OUT = path.join(DESKTOP, 'out');
const RELEASE = path.join(ROOT, 'release');
const DESKTOP_PACKAGE_PATH = path.join(DESKTOP, 'package.json');
const ICON_PNG = path.join(DESKTOP, 'assets', 'icon.png');
/** The copies the desktop shell serves and needs; each must exist and match the web sources. */
const REQUIRED_WEB_FILES = [
  'index.html',
  'js/player-core.js',
  'js/app.js',
  'design/tokens.css',
  'css/styles.css'
];

const MISSING_PACKAGER_MESSAGE = "The Windows packager isn't installed. Run npm --prefix desktop ci, then npm run package:win again.";
const DOWNLOAD_FAILED_MESSAGE = 'Could not download Electron for Windows. Check your internet connection and run npm run package:win again.';
const ICON_FAILED_MESSAGE = 'Could not set the app icon. Run npm run package:win again; if it fails again, check desktop/assets/icon.png.';

/** desktop/package.json loaded through the desktop folder, so nested packages resolve from there. */
function desktopRequire() {
  return createRequire(DESKTOP_PACKAGE_PATH);
}

function desktopPackage() {
  return JSON.parse(fs.readFileSync(DESKTOP_PACKAGE_PATH, 'utf8'));
}

/** productName, or name when productName is absent. Never added or changed here. */
function appNameFromManifest(manifest) {
  return manifest.productName || manifest.name;
}

function appName() {
  return appNameFromManifest(desktopPackage());
}

function zipName(version) {
  return 'music-player-' + version + '-windows-x64.zip';
}

/**
 * True when a package name belongs to the desktop app itself (`musicplayer`)
 * rather than to a tool installed beside it (`electron`, `@electron/packager`).
 */
function isDesktopModule(moduleName) {
  const wanted = String(desktopPackage().name || '').toLowerCase();
  if (!wanted) return false;
  return String(moduleName || '').toLowerCase() === wanted;
}

/** Copy a package file only when package.json names it under "dependencies". */
function onlyRuntimeDependencies(filePath) {
  const rel = String(filePath || '').replace(/\\/g, '/');
  const parts = rel.split('/').filter(Boolean);
  const marker = parts.lastIndexOf('package.json');
  if (marker !== -1 && parts.slice(0, marker).slice(-1)[0] !== 'node_modules') return true;
  const manifest = desktopPackage();
  const runtime = Object.keys(manifest.dependencies || {});
  if (runtime.length === 0) return true;
  const at = parts.lastIndexOf('node_modules');
  return at === -1 || runtime.indexOf(parts[at + 1]) !== -1;
}

/**
 * Electron Packager calls this with the path it may copy, usually prefixed with
 * the dir's separator. True means "leave it out". The shell's Node dependencies
 * are pruned separately: the developer tools installed beside it in
 * desktop/node_modules never travel, the app's own runtime packages do.
 */
function ignorePath(filePath) {
  const rel = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel) return false;
  const parts = rel.split('/');
  const base = parts[parts.length - 1];
  // Whole trees that are never part of the app: sources of the wrapper, its
  // tests, and this repository's own bookkeeping and earlier build outputs.
  if (parts[0] === 'node_modules') {
    return !(parts.length > 1 && isDesktopModule(parts[1])) && onlyRuntimeDependencies(rel);
  }
  if (['test', 'android', 'scripts', '.git', 'out', 'dist', 'release'].indexOf(parts[0]) !== -1) return true;
  if (base.endsWith('.map')) return true;
  if (base.endsWith('.jks') || base.endsWith('.keystore') || base === 'keystore.properties') return true;
  // The player's and the repository's own documentation, not the app or the font licences.
  if (base === 'README.md' || base === 'DESIGN.md') return true;
  return false;
}

/** No icon option: the packager would need rcedit or Wine to honour one. */
function packagerOptions() {
  return {
    dir: DESKTOP,
    out: OUT,
    name: appName(),
    platform: 'win32',
    arch: 'x64',
    asar: false,
    prune: true,
    overwrite: true,
    ignore: ignorePath
  };
}

/**
 * Drop the developer tools from the packaged dependencies. electron and
 * electron-builder live only in devDependencies but Electron Packager keeps
 * anything listed in desktop/package-lock.json unless it is told otherwise, so
 * a small lock file is written for the packaged app that names only what the
 * shell needs at run time (nothing today: main.js asks only for electron and
 * Node's own modules).
 */
function prunePackagedModules(packagedApp) {
  const manifestPath = path.join(packagedApp, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const runtime = Object.keys(manifest.dependencies || {});
  if (runtime.length === 0) {
    fs.rmSync(path.join(packagedApp, 'node_modules'), { recursive: true, force: true });
    fs.rmSync(path.join(packagedApp, 'package-lock.json'), { force: true });
  }
  delete manifest.devDependencies;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

function loadPackager() {
  return desktopRequire()('@electron/packager');
}

function missingWebFile(rel) {
  return new Error('Missing web file ' + rel + '. Run npm run package:win from the project folder.');
}

function assertWebFiles(wwwDir) {
  for (const rel of REQUIRED_WEB_FILES) {
    if (!fs.existsSync(path.join(wwwDir, ...rel.split('/')))) {
      throw missingWebFile(rel);
    }
  }
}

/** The shell's page root: what main.js serves, and the copy that must equal the repo's files. */
function appFilesDir(packagedApp) {
  return path.join(packagedApp, 'www');
}

/** Copy the synced player beside resources/app/www/ too, so plain files are easy to inspect. */
function mirrorWebFiles(packagedApp) {
  const source = appFilesDir(packagedApp);
  for (const entry of ['index.html', 'css', 'design', 'fonts', 'js']) {
    const from = path.join(source, entry);
    const to = path.join(packagedApp, entry);
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(from, to, { recursive: true });
  }
}

/**
 * Step 2: a fresh copy of the web player into desktop/www/ (what the shell
 * serves at musicplayer://local/), checked byte for byte before it is used.
 * `wwwDir` is where the copy goes; only the tests point it elsewhere.
 */
function syncDesktopWeb(wwwDir) {
  const www = wwwDir || path.join(DESKTOP, 'www');
  assertWebFiles(ROOT);
  const syncScript = path.join(ROOT, 'scripts', 'sync-web.js');
  const result = wwwDir
    ? childProcess.spawnSync(process.execPath, [syncScript, '--out', www, 'desktop'], { cwd: ROOT, encoding: 'utf8' })
    : childProcess.spawnSync(process.execPath, [syncScript, 'desktop'], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) {
    const said = String(result.stderr || '').trim().split(/\r?\n/)[0];
    throw new Error(said || 'Could not copy the web player into desktop/www/. Run npm run package:win again.');
  }
  console.log(String(result.stdout || '').trim());
  verifyWebCopy(www);
}

/** Every packaged web file must exist and be the repo's own bytes. */
function verifyWebCopy(www) {
  assertWebFiles(www);
  for (const rel of REQUIRED_WEB_FILES) {
    const source = fs.readFileSync(path.join(ROOT, ...rel.split('/')));
    const copy = fs.readFileSync(path.join(www, ...rel.split('/')));
    if (!source.equals(copy)) {
      throw new Error('The copied web file ' + rel + ' does not match the source. Run npm run package:win again.');
    }
  }
}

/**
 * Write desktop/out/icon.ico from desktop/assets/icon.png and replace the
 * exe's main icon group with it. Only the icon is touched; nothing else in the
 * executable changes.
 */
async function setAppIcon(exePath, icoPath) {
  const png = fs.readFileSync(ICON_PNG);
  const ico = makeIco(png);
  fs.writeFileSync(icoPath, ico);

  const require = desktopRequire();
  const { load } = require('resedit/cjs');
  const PELibrary = require('pe-library');
  const ResEdit = await load();
  const executable = PELibrary.NtExecutable.from(fs.readFileSync(exePath));
  const resources = PELibrary.NtExecutableResource.from(executable);
  const [mainGroup] = ResEdit.Resource.IconGroupEntry.fromEntries(resources.entries);
  if (!mainGroup) {
    throw new Error('the executable has no main icon group');
  }
  const iconFile = ResEdit.Data.IconFile.from(ico);
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    resources.entries,
    mainGroup.id,
    mainGroup.lang,
    iconFile.icons.map((entry) => entry.data)
  );
  resources.outputResource(executable);
  const replacement = exePath + '.icon.tmp';
  fs.writeFileSync(replacement, Buffer.from(executable.generate()));
  fs.renameSync(replacement, exePath);
}

/** A packager failure caused by not getting Electron, rather than by our own files. */
function looksLikeDownloadFailure(error) {
  const message = String((error && (error.stack || error.message)) || error || '').toLowerCase();
  return /download|status code|network|socket|timed? ?out|enotfound|econn|econnrefused|fetch/.test(message);
}

async function buildWindowsPackage(overrides) {
  const deps = overrides || {};
  const manifest = deps.manifest || desktopPackage();
  const name = appNameFromManifest(manifest);
  const out = deps.out || OUT;
  const release = deps.release || RELEASE;
  const releaseName = zipName(manifest.version);
  const zipPath = path.join(release, releaseName);
  const remove = deps.remove || ((target, options) => fs.rmSync(target, options));
  const sync = deps.sync || syncDesktopWeb;
  const packageApp = deps.packager || null;
  const setIcon = deps.setIcon || setAppIcon;
  const zip = deps.writeZip || writeZip;
  const log = deps.log || console.log;
  const errorLog = deps.error || console.error;

  // 1. Start from nothing, so a stale tree or an older zip can never be shipped.
  remove(out, { recursive: true, force: true });
  remove(zipPath, { force: true });

  // 2.
  sync();

  let packager = packageApp;
  if (!packager) {
    try {
      packager = loadPackager();
    } catch (error) {
      errorLog(MISSING_PACKAGER_MESSAGE);
      return 1;
    }
  }

  // 3.
  let outputPaths;
  try {
    const options = Object.assign({}, packagerOptions(), { out, name });
    outputPaths = await packager(options);
  } catch (error) {
    errorLog(looksLikeDownloadFailure(error) ? DOWNLOAD_FAILED_MESSAGE : 'Could not build the Windows app: ' + (error && error.message));
    return 1;
  }

  // 4. One folder, named for the product; only its runtime files; then the icon.
  const finalPath = path.join(out, name);
  try {
    const packagedPath = path.join(path.dirname(String(outputPaths[0])), name);
    const produced = fs.existsSync(packagedPath) ? packagedPath : String(outputPaths[0]);
    if (path.resolve(produced) !== path.resolve(finalPath)) {
      remove(finalPath, { recursive: true, force: true });
      fs.renameSync(produced, finalPath);
    }
    const packagedApp = path.join(finalPath, 'resources', 'app');
    verifyWebCopy(appFilesDir(packagedApp));
    mirrorWebFiles(packagedApp);
    verifyWebCopy(packagedApp);
    prunePackagedModules(packagedApp);
  } catch (error) {
    errorLog(error && error.message && error.message.startsWith('Missing web file ')
      ? error.message
      : 'Could not prepare the Windows app folder: ' + (error && error.message));
    return 1;
  }

  try {
    await setIcon(path.join(finalPath, name + '.exe'), path.join(out, 'icon.ico'));
  } catch (error) {
    errorLog(error && error.message === ICON_ERROR ? error.message : ICON_FAILED_MESSAGE);
    return 1;
  }

  // 5.
  let result;
  try {
    result = zip(finalPath, name, zipPath);
  } catch (error) {
    errorLog('Could not write the zip: ' + (error && error.message));
    return 1;
  }

  // 6.
  log('Windows zip ready: release/' + releaseName + ' (' + (result.bytes / 1024 / 1024).toFixed(1) + ' MB)');
  return 0;
}

async function main(argv) {
  if (argv.includes('--check-dependencies')) {
    try {
      loadPackager();
      console.log('Windows packager found through ' + DESKTOP_PACKAGE_PATH);
      return 0;
    } catch (error) {
      console.error(MISSING_PACKAGER_MESSAGE);
      return 1;
    }
  }
  return buildWindowsPackage();
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error && error.message ? error.message : error);
      process.exitCode = 1;
    });
}

module.exports = {
  ROOT,
  DESKTOP,
  OUT,
  RELEASE,
  DESKTOP_PACKAGE_PATH,
  REQUIRED_WEB_FILES,
  ICON_FAILED_MESSAGE,
  MISSING_PACKAGER_MESSAGE,
  DOWNLOAD_FAILED_MESSAGE,
  appNameFromManifest,
  appName,
  zipName,
  ignorePath,
  packagerOptions,
  isDesktopModule,
  prunePackagedModules,
  looksLikeDownloadFailure,
  syncDesktopWeb,
  verifyWebCopy,
  appFilesDir,
  mirrorWebFiles,
  setAppIcon,
  buildWindowsPackage,
  main
};
