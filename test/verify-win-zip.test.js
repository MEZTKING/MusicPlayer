'use strict';

/**
 * scripts/verify-win-zip.js against small stand-in zips.
 *
 * Every stand-in is built in a fresh fs.mkdtempSync(os.tmpdir()) folder: the
 * stand-in app folders live in <tmp>/stage/<case>/ and the zips in <tmp>/zips/,
 * siblings, never one inside the other. The folder is removed afterwards and no
 * symlinks are made. The stand-in exe is a real (empty) Windows executable with
 * the icon set by resedit, so the icon check reads it exactly as it reads the
 * real one.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const verify = require('../scripts/verify-win-zip.js');
const { writeZip } = require('../scripts/zip-dir.js');
const { makeIco } = require('../scripts/make-ico.js');

const NAME = 'MusicPlayer';
const ICON_PNG = fs.readFileSync(path.join(ROOT, 'desktop', 'assets', 'icon.png'));
/** Stand-ins are tiny, so the size limits are given as options. */
const SMALL_LIMITS = { minBytes: 1, maxBytes: 50 * 1024 * 1024 };

let tmp;
let exeBytes;

/** A real, empty PE file whose main icon group holds icon.png, written with resedit. */
async function standInExe() {
  const desktopRequire = createRequire(path.join(ROOT, 'desktop', 'package.json'));
  const { load } = desktopRequire('resedit/cjs');
  const PELibrary = desktopRequire('pe-library');
  const ResEdit = await load();
  const executable = PELibrary.NtExecutable.createEmpty(false, false);
  const resources = PELibrary.NtExecutableResource.from(executable);
  const iconFile = ResEdit.Data.IconFile.from(makeIco(ICON_PNG));
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(resources.entries, 1, 1033, iconFile.icons.map((entry) => entry.data));
  resources.outputResource(executable);
  return Buffer.from(executable.generate());
}

/** Build <tmp>/stage/<label>/<NAME>/ as a correct package, let `change` alter it, zip it. */
function standInZip(label, change) {
  const folder = path.join(tmp, 'stage', label, NAME);
  const app = path.join(folder, 'resources', 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(folder, NAME + '.exe'), exeBytes);
  fs.writeFileSync(path.join(folder, 'LICENSE'), 'Electron licence stand-in');
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'musicplayer', main: 'main.js' }));
  fs.copyFileSync(path.join(ROOT, 'desktop', 'main.js'), path.join(app, 'main.js'));
  fs.copyFileSync(path.join(ROOT, 'desktop', 'policy.js'), path.join(app, 'policy.js'));
  fs.mkdirSync(path.join(app, 'assets'));
  fs.writeFileSync(path.join(app, 'assets', 'icon.png'), ICON_PNG);
  for (const rel of verify.webFiles(ROOT)) {
    const target = path.join(app, ...rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(ROOT, ...rel.split('/')), target);
  }
  if (change) change({ folder, app });
  const zipPath = path.join(tmp, 'zips', label + '.zip');
  writeZip(folder, NAME, zipPath);
  return zipPath;
}

async function check(label, change, limits) {
  const zipPath = standInZip(label, change);
  return verify.verifyWinZip(Object.assign({ zipPath, name: NAME, root: ROOT }, SMALL_LIMITS, limits || {}));
}

function failLines(result) {
  return result.lines.filter((line) => line.startsWith('FAIL '));
}

test.before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-'));
  exeBytes = await standInExe();
});

test.after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a correct stand-in zip gives only PASS lines', async () => {
  const result = await check('correct');
  assert.deepEqual(result.lines, [
    'PASS one top folder',
    'PASS app files',
    'PASS web files match',
    'PASS nothing excluded',
    'PASS size',
    'PASS page scripts',
    'PASS app icon'
  ]);
  assert.equal(result.ok, true);
});

test('the command line prints the PASS lines and exits 0 for a correct zip', () => {
  const zipPath = standInZip('cli-correct');
  const run = childProcess.spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'verify-win-zip.js'), '--zip', zipPath, '--min-bytes', '1', '--max-bytes', String(50 * 1024 * 1024)
  ], { cwd: tmp, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^PASS one top folder$/m);
  assert.match(run.stdout, /^PASS app icon$/m);
  assert.doesNotMatch(run.stdout, /FAIL/);
});

test('a missing exe fails the app files check and the command exits 1', async () => {
  const result = await check('no-exe', ({ folder }) => fs.rmSync(path.join(folder, NAME + '.exe')));
  assert.equal(result.ok, false);
  assert.ok(failLines(result).some((line) => line === 'FAIL app files: MusicPlayer/MusicPlayer.exe missing from the zip. Run npm run package:win again.'),
    result.lines.join('\n'));

  const zipPath = path.join(tmp, 'zips', 'no-exe.zip');
  const run = childProcess.spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'verify-win-zip.js'), '--zip', zipPath, '--min-bytes', '1'
  ], { cwd: tmp, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /^FAIL app files: /m);
});

test('a changed js/app.js fails the SHA-256 web file check', async () => {
  const result = await check('changed-app', ({ app }) => fs.appendFileSync(path.join(app, 'js', 'app.js'), '\n// changed'));
  const fails = failLines(result);
  assert.equal(fails.length, 1, result.lines.join('\n'));
  assert.match(fails[0], /^FAIL web files match: MusicPlayer\/resources\/app\/js\/app\.js differs from the project copy\. Run npm run package:win again\.$/);
});

test('an included test/ folder fails the excluded paths check', async () => {
  const result = await check('with-test', ({ app }) => {
    fs.mkdirSync(path.join(app, 'test'));
    fs.writeFileSync(path.join(app, 'test', 'example.test.js'), 'test');
  });
  const fails = failLines(result);
  assert.equal(fails.length, 1, result.lines.join('\n'));
  assert.match(fails[0], /^FAIL nothing excluded: MusicPlayer\/resources\/app\/test\/example\.test\.js \(test\/\) must not be in the zip\./);
});

test('an included out/ folder fails the excluded paths check', async () => {
  const result = await check('with-out', ({ app }) => {
    fs.mkdirSync(path.join(app, 'out', NAME), { recursive: true });
    fs.writeFileSync(path.join(app, 'out', 'icon.ico'), 'ico');
  });
  const fails = failLines(result);
  assert.equal(fails.length, 1, result.lines.join('\n'));
  assert.match(fails[0], /^FAIL nothing excluded: MusicPlayer\/resources\/app\/out\/icon\.ico \(out\/\)/);
});

test('a missing css/styles.css fails the page scripts check', async () => {
  const result = await check('no-styles', ({ app }) => fs.rmSync(path.join(app, 'css', 'styles.css')));
  assert.ok(failLines(result).includes('FAIL page scripts: css/styles.css is missing from the zip. Run npm run package:win again.'),
    result.lines.join('\n'));
  assert.ok(failLines(result).some((line) => line.startsWith('FAIL web files match: ')), 'the web file check notices too');
});

test('a missing js/app.js fails the page scripts check', async () => {
  const result = await check('no-app-js', ({ app }) => fs.rmSync(path.join(app, 'js', 'app.js')));
  assert.ok(failLines(result).includes('FAIL page scripts: js/app.js is missing from the zip. Run npm run package:win again.'),
    result.lines.join('\n'));
});

test('a zipped index.html that references src/main.ts fails the page scripts check', async () => {
  const result = await check('main-ts', ({ app }) => {
    const html = fs.readFileSync(path.join(app, 'index.html'), 'utf8');
    fs.writeFileSync(path.join(app, 'index.html'), html.replace('</body>', '<script type="module" src="/src/main.ts"></script>\n</body>'));
  });
  assert.ok(failLines(result).includes('FAIL page scripts: src/main.ts is missing from the zip. Run npm run package:win again.'),
    result.lines.join('\n'));
});

test('a zip under or over the size limits fails the size check', async () => {
  const small = await check('too-small', null, { minBytes: 1024 * 1024 * 1024, maxBytes: 2 * 1024 * 1024 * 1024 });
  const smallFails = failLines(small);
  assert.equal(smallFails.length, 1, small.lines.join('\n'));
  assert.match(smallFails[0], /^FAIL size: the zip is [\d.]+ MB, so Electron is missing; it must be between 1024 and 2048 MB\./);

  const large = await check('too-large', null, { minBytes: 1, maxBytes: 1024 });
  const largeFails = failLines(large);
  assert.equal(largeFails.length, 1, large.lines.join('\n'));
  assert.match(largeFails[0], /^FAIL size: the zip is [\d.]+ MB, so something unwanted got in;/);
});

test('the default limits are 50 and 250 MB', () => {
  assert.equal(verify.DEFAULT_MIN_BYTES, 50 * 1024 * 1024);
  assert.equal(verify.DEFAULT_MAX_BYTES, 250 * 1024 * 1024);
});

test('a missing resources/app/assets/icon.png fails the app icon check', async () => {
  const result = await check('no-icon', ({ app }) => fs.rmSync(path.join(app, 'assets', 'icon.png')));
  assert.deepEqual(failLines(result), ['FAIL app icon: run npm run package:win again.']);
});

test('an exe whose icon group does not hold icon.png fails the app icon check', async () => {
  const result = await check('wrong-exe-icon', ({ folder }) => fs.writeFileSync(path.join(folder, NAME + '.exe'), 'not a windows executable'));
  assert.deepEqual(failLines(result), ['FAIL app icon: run npm run package:win again.']);
});

test('a zip whose one top folder is not named for the app fails the one top folder check', async () => {
  const zipPath = path.join(tmp, 'zips', 'two-tops.zip');
  const outer = path.join(tmp, 'stage', 'two-tops');
  fs.mkdirSync(path.join(outer, 'Extra'), { recursive: true });
  fs.writeFileSync(path.join(outer, 'Extra', 'stray.txt'), 'stray');
  fs.mkdirSync(path.join(outer, NAME), { recursive: true });
  fs.writeFileSync(path.join(outer, NAME, NAME + '.exe'), exeBytes);
  writeZip(outer, 'wrapper', zipPath);
  const result = await verify.verifyWinZip(Object.assign({ zipPath, name: NAME, root: ROOT }, SMALL_LIMITS));
  assert.ok(failLines(result).some((line) => line.startsWith('FAIL one top folder: the zip must hold only the folder MusicPlayer/')),
    result.lines.join('\n'));
});

test('a missing zip says to build it first, with a / path', async () => {
  const result = await verify.verifyWinZip({ zipPath: path.join(ROOT, 'release', 'no-such.zip'), name: NAME, root: ROOT });
  assert.deepEqual(result.lines, ['FAIL zip found: release/no-such.zip is missing. Run npm run package:win first.']);
  assert.equal(result.ok, false);
});

test('excluded paths cover the plan list and leave the runtime alone', () => {
  for (const rel of ['resources/app/test/a.js', 'resources/app/android/b', 'resources/app/scripts/c.js', 'resources/app/out/x',
    'resources/app/js/app.js.map', 'resources/app/k.jks', 'resources/app/r.keystore', 'resources/app/keystore.properties',
    'resources/app/design/DESIGN.md', 'resources/app/README.md', 'resources/app/.git/config',
    'resources/app/node_modules/electron/index.js', 'resources/app/node_modules/@electron/packager/x.js']) {
    assert.ok(verify.excludedReason(rel), rel + ' is excluded');
  }
  for (const rel of ['MusicPlayer.exe', 'locales/en-GB.pak', 'LICENSE', 'LICENSES.chromium.html', 'resources/app/fonts/OFL-Fraunces.txt',
    'resources/app/js/app.js', 'resources/app/assets/icon.png', 'resources/app/www/index.html']) {
    assert.equal(verify.excludedReason(rel), null, rel + ' may ship');
  }
});
