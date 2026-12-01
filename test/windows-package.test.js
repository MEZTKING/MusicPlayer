'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const packaging = require('../scripts/package-windows.js');
const { makeIco, ICON_ERROR } = require('../scripts/make-ico.js');
const { writeZip } = require('../scripts/zip-dir.js');
const { readZipFile } = require('./helpers/zip-reader.js');

/** Names the packaging test asserts inside a stand-in package's page. */
const PLAYER_SCRIPTS = ['js/player-core.js', 'js/app.js'];

function pngHeader(width, height) {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePackagerOutput(out, name, manifest, withWeb) {
  const produced = path.join(out, 'packager-generated-win32-x64');
  const app = path.join(produced, 'resources', 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(produced, name + '.exe'), 'original exe');
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: manifest.name, main: 'main.js' }));
  fs.writeFileSync(path.join(app, 'main.js'), "require('electron');");
  // What the real packager copies from desktop/: its assets (the window icon) go beside main.js.
  fs.cpSync(path.join(ROOT, 'desktop', 'assets'), path.join(app, 'assets'), { recursive: true });
  if (withWeb) {
    for (const entry of ['index.html', 'css', 'design', 'fonts', 'js']) {
      fs.cpSync(path.join(ROOT, entry), path.join(app, 'www', entry), { recursive: true });
    }
  }
  return produced;
}

/**
 * Every entry must sit under exactly one top-level folder, named for the app,
 * with no loose file at the root and nothing outside it.
 */
function assertSingleRootFolder(entries, name) {
  const tops = new Set(entries.map((entry) => entry.name.split('/')[0]));
  assert.deepEqual([...tops], [name], 'exactly one top-level folder, named for the app');
  for (const entry of entries) {
    assert.ok(entry.name.length > name.length + 1, 'no bare folder entry above ' + entry.name);
    assert.ok(entry.name.startsWith(name + '/'), entry.name + ' is inside ' + name + '/');
    const rest = entry.name.slice(name.length + 1);
    assert.ok(!rest.split('/').includes('..'), entry.name + ' stays inside the archive');
  }
}

test('the app name is read verbatim from desktop productName, with name only as fallback', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop', 'package.json'), 'utf8'));
  assert.equal(packaging.appName(), manifest.productName || manifest.name);
  assert.equal(packaging.packagerOptions().name, packaging.appName());
  assert.equal(packaging.appNameFromManifest({ name: 'fallback', productName: 'Music Player' }), 'Music Player',
    'spaces in productName are preserved verbatim');
  assert.equal(packaging.appNameFromManifest({ name: 'fallback' }), 'fallback');
});

test('Windows packager options select win32 x64 without asar or a packager icon', () => {
  const options = packaging.packagerOptions();
  assert.equal(options.platform, 'win32');
  assert.equal(options.arch, 'x64');
  assert.equal(options.asar, false);
  assert.equal(options.prune, true);
  assert.equal(options.name, packaging.appName());
  assert.ok(!Object.hasOwn(options, 'icon'));
});

test('Windows package ignore rules omit sources and secrets but keep the player and icon', () => {
  for (const omitted of [
    'test/example.test.js', 'android/app.apk', 'scripts/tool.js', '.git/config',
    'js/app.js.map', 'private.jks', 'keys/release.keystore', 'keys/keystore.properties',
    'README.md', 'www/design/DESIGN.md', 'www/fonts/README.md',
    'node_modules/electron/index.js', 'node_modules/electron-builder/package.json',
    'node_modules/@electron/packager/index.js', 'node_modules/resedit/package.json',
    'node_modules/.bin/electron.cmd'
  ]) {
    assert.equal(packaging.ignorePath(omitted), true, omitted + ' is omitted');
    assert.equal(packaging.ignorePath(omitted.replace(/\//g, '\\')), true, omitted + ' is omitted with backslashes');
  }
  for (const kept of [
    'main.js', 'package.json', 'www/index.html', 'www/js/app.js', 'www/js/player-core.js',
    'www/css/styles.css', 'www/design/tokens.css', 'www/fonts/fraunces-latin.woff2',
    'www/fonts/OFL-Fraunces.txt', 'www/fonts/OFL-Instrument-Sans.txt', 'assets/icon.png'
  ]) {
    assert.equal(packaging.ignorePath(kept), false, kept + ' is kept');
    assert.equal(packaging.ignorePath(kept.replace(/\//g, '\\')), false, kept + ' is kept with backslashes');
  }
});

test('packaged modules drop the developer tools, keeping only the shell own runtime packages', () => {
  const work = tempDir('music-player-prune-');
  try {
    const app = path.join(work, 'resources', 'app');
    for (const tool of ['electron', '@electron/packager']) {
      fs.mkdirSync(path.join(app, 'node_modules', tool), { recursive: true });
      fs.writeFileSync(path.join(app, 'node_modules', tool, 'package.json'), '{"name":"' + tool + '"}');
    }
    fs.writeFileSync(path.join(app, 'package-lock.json'), '{"lockfileVersion":3}');
    fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({
      name: 'musicplayer', main: 'main.js', devDependencies: { electron: '1.0.0' }
    }));
    packaging.prunePackagedModules(app);
    assert.equal(fs.existsSync(path.join(app, 'node_modules')), false, 'no packages to carry today');
    assert.equal(fs.existsSync(path.join(app, 'package-lock.json')), false, 'no lock file for a tool tree');
    const manifest = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
    assert.equal(manifest.main, 'main.js');
    assert.equal(manifest.devDependencies, undefined, 'checked-in dev tools are not shipped');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('the packager resolver works when the current folder is outside the project', () => {
  const cwd = tempDir('music-player-packager-cwd-');
  try {
    const result = childProcess.spawnSync(process.execPath, [
      path.join(ROOT, 'scripts', 'package-windows.js'), '--check-dependencies'
    ], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, (result.stdout || '') + (result.stderr || ''));
    assert.match(result.stdout, /Windows packager found/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('the zipped release has one appName() top folder holding the exe and the player files', () => {
  const work = tempDir('mp-win-zip-');
  const name = packaging.appName();
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop', 'package.json'), 'utf8'));
  const releaseName = packaging.zipName(manifest.version);
  const zipPath = path.join(work, 'release', releaseName);
  try {
    assert.equal(releaseName, 'music-player-' + manifest.version + '-windows-x64.zip');
    assert.equal(path.basename(zipPath), 'music-player-1.0.0-windows-x64.zip');

    // Build the stand-in only under this test's fresh temp folder. Sources are
    // read from the repository; every destination is under tmp/stage/.
    const staged = path.join(work, 'stage', name);
    const stagedApp = path.join(staged, 'resources', 'app');
    fs.writeFileSync(path.join(work, 'marker.txt'), 'not part of the app');
    fs.mkdirSync(stagedApp, { recursive: true });
    for (const entry of ['index.html', 'css', 'design', 'fonts', 'js']) {
      const source = path.join(ROOT, entry);
      const destination = path.join(stagedApp, entry);
      fs.cpSync(source, destination, {
        recursive: true,
        filter: (candidate) => {
          const rel = path.relative(ROOT, candidate).replace(/\\/g, '/');
          return rel === '' || !packaging.ignorePath(rel);
        }
      });
    }
    assert.equal(fs.existsSync(path.join(stagedApp, 'design', 'DESIGN.md')), false, 'the ignore rules applied');
    fs.writeFileSync(path.join(staged, name + '.exe'), 'stand-in exe');
    fs.writeFileSync(path.join(stagedApp, 'package.json'), JSON.stringify({ name: manifest.name }));

    // The script's own zip step, called exactly as buildWindowsPackage calls it.
    const result = writeZip(staged, name, zipPath);
    assert.equal(result.output, zipPath);
    assert.ok(result.entryCount > 0);
    assert.equal(result.bytes, fs.statSync(zipPath).size);

    // Read the archive back the way an extractor would and check its shape.
    const entries = readZipFile(zipPath);
    assert.equal(entries.length, result.entryCount);
    assertSingleRootFolder(entries, name);

    const names = entries.map((entry) => entry.name);
    assert.ok(names.includes(name + '/' + name + '.exe'), 'the exe is inside the one folder');
    for (const rel of packaging.REQUIRED_WEB_FILES) {
      const entry = entries.find((candidate) => candidate.name === name + '/resources/app/' + rel);
      assert.ok(entry, name + '/resources/app/' + rel + ' is archived');
      assert.deepEqual(entry.content, fs.readFileSync(path.join(ROOT, rel)), rel + ' is the repo bytes');
    }
    assert.ok(names.includes(name + '/resources/app/fonts/fraunces-latin.woff2'), 'the fonts travel with it');
    assert.ok(!names.includes(name + '/marker.txt'), 'nothing from beside the folder is archived');
    assert.ok(!names.some((entry) => entry.endsWith('.map')), 'no source maps');
    assert.ok(!names.some((entry) => /(^|\/)(README\.md|DESIGN\.md)$/.test(entry)), 'no repository docs');
    assert.ok(names.includes(name + '/resources/app/fonts/OFL-Fraunces.txt'), 'font licences stay');

    // The page in the archive starts the player the same way the repo does.
    const archivedHtml = entries.find((entry) => entry.name === name + '/resources/app/index.html').content.toString('utf8');
    const tokenLink = archivedHtml.indexOf('href="design/tokens.css"');
    const styleLink = archivedHtml.indexOf('href="css/styles.css"');
    assert.ok(tokenLink >= 0 && styleLink > tokenLink, 'design/tokens.css is linked before css/styles.css');
    let previous = -1;
    for (const script of PLAYER_SCRIPTS) {
      const at = archivedHtml.indexOf('<script src="' + script + '">');
      assert.ok(at > previous, script + ' is loaded, in order, by a relative path');
      assert.equal(archivedHtml.indexOf('src="/' + script + '"'), -1, script + ' does not start with a slash');
      previous = at;
    }
    assert.doesNotMatch(archivedHtml, /src\/main\.ts/);
    assert.doesNotMatch(archivedHtml, /<script[^>]*type="module"/, 'both scripts stay classic scripts');
    for (const script of PLAYER_SCRIPTS) {
      assert.ok(entries.some((entry) => entry.name === name + '/resources/app/' + script), script + ' is present in the package');
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('the orchestrator cleans, syncs, packages, renames, sets the icon, zips and reports success', async () => {
  const tmp = tempDir('mp-win-');
  const out = path.join(tmp, 'out');
  const release = path.join(tmp, 'release');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop', 'package.json'), 'utf8'));
  const name = manifest.productName || manifest.name;
  const zipPath = path.join(release, packaging.zipName(manifest.version));
  const events = [];
  try {
    fs.mkdirSync(out, { recursive: true });
    fs.mkdirSync(release, { recursive: true });
    fs.writeFileSync(path.join(out, 'stale.txt'), 'old output');
    fs.writeFileSync(zipPath, 'old zip');

    const code = await packaging.buildWindowsPackage({
      manifest,
      out,
      release,
      remove(target, options) {
        events.push('remove:' + path.relative(tmp, target).replace(/\\/g, '/'));
        fs.rmSync(target, options);
      },
      sync() {
        events.push('sync');
        assert.equal(fs.existsSync(path.join(out, 'stale.txt')), false, 'out is clean before sync');
        assert.equal(fs.existsSync(zipPath), false, 'the old release is gone before sync');
      },
      async packager(options) {
        events.push('package');
        assert.equal(options.name, name);
        assert.equal(options.platform, 'win32');
        assert.equal(options.arch, 'x64');
        assert.equal(options.asar, false);
        assert.equal(options.prune, true);
        assert.ok(!Object.hasOwn(options, 'icon'));
        const produced = makePackagerOutput(out, name, manifest, true);
        return [produced];
      },
      async setIcon(exePath, icoPath) {
        events.push('icon');
        assert.equal(exePath, path.join(out, name, name + '.exe'));
        const ico = makeIco(fs.readFileSync(path.join(ROOT, 'desktop', 'assets', 'icon.png')));
        fs.writeFileSync(icoPath, ico);
        fs.appendFileSync(exePath, ':icon replaced');
      },
      writeZip(source, rootFolder, destination) {
        events.push('zip');
        assert.equal(source, path.join(out, name));
        assert.equal(rootFolder, name);
        assert.equal(destination, zipPath);
        assert.ok(fs.readFileSync(path.join(source, name + '.exe'), 'utf8').endsWith(':icon replaced'));
        assert.equal(fs.readFileSync(path.join(out, 'icon.ico')).readUInt16LE(2), 1, 'ICO was generated before zipping');
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.writeFileSync(destination, 'stand-in zip');
        return { bytes: 2 * 1024 * 1024 };
      },
      log(message) {
        events.push('log');
        assert.equal(message, 'Windows zip ready: release/' + packaging.zipName(manifest.version) + ' (2.0 MB)');
      },
      error(message) {
        assert.fail('unexpected packaging error: ' + message);
      }
    });

    assert.equal(code, 0);
    assert.deepEqual(events, [
      'remove:out',
      'remove:release/' + packaging.zipName(manifest.version),
      'sync', 'package', 'remove:out/' + name, 'icon', 'zip', 'log'
    ]);
    assert.equal(fs.existsSync(path.join(out, 'packager-generated-win32-x64')), false, 'packager output was renamed');
    assert.equal(fs.existsSync(path.join(out, name, name + '.exe')), true);
    assert.equal(fs.existsSync(zipPath), true);
    for (const rel of packaging.REQUIRED_WEB_FILES) {
      assert.deepEqual(fs.readFileSync(path.join(out, name, 'resources', 'app', rel)), fs.readFileSync(path.join(ROOT, rel)));
    }
    // The window and exe icon travels inside the package, byte for byte.
    assert.deepEqual(
      fs.readFileSync(path.join(out, name, 'resources', 'app', 'assets', 'icon.png')),
      fs.readFileSync(path.join(ROOT, 'desktop', 'assets', 'icon.png'))
    );
    assert.equal(fs.existsSync(path.join(out, name, 'resources', 'app', 'out')), false, 'no build output inside the app');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the orchestrator prints the specified download, missing-web and icon failure messages', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop', 'package.json'), 'utf8'));
  const name = manifest.productName || manifest.name;

  const runFailure = async (configure) => {
    const tmp = tempDir('mp-win-failure-');
    const errors = [];
    try {
      const options = {
        manifest,
        out: path.join(tmp, 'out'),
        release: path.join(tmp, 'release'),
        sync() {},
        error(message) { errors.push(message); },
        log() { assert.fail('a failed package must not report success'); },
        writeZip() { assert.fail('a failed package must not be zipped'); }
      };
      configure(options, tmp);
      const code = await packaging.buildWindowsPackage(options);
      assert.equal(code, 1);
      assert.equal(errors.length, 1);
      return errors[0];
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  assert.equal(await runFailure((options) => {
    options.packager = async () => { throw new Error('network download timed out'); };
  }), packaging.DOWNLOAD_FAILED_MESSAGE);

  assert.equal(await runFailure((options) => {
    options.packager = async () => [makePackagerOutput(options.out, name, manifest, false)];
  }), 'Missing web file index.html. Run npm run package:win from the project folder.');

  assert.equal(await runFailure((options) => {
    options.packager = async () => [makePackagerOutput(options.out, name, manifest, true)];
    options.setIcon = async () => { throw new Error('stand-in resedit failure'); };
  }), packaging.ICON_FAILED_MESSAGE);
});

test('the sync step copies the player byte for byte, with relative styles and classic scripts in order', () => {
  const tmp = tempDir('mp-win-');
  try {
    // Source and destination are siblings under a fresh temporary root. No copy
    // or rename can place a folder inside itself.
    const synced = path.join(tmp, 'synced-web');
    const app = path.join(tmp, 'stage', packaging.appName(), 'resources', 'app');
    packaging.syncDesktopWeb(synced);
    for (const rel of packaging.REQUIRED_WEB_FILES) {
      assert.deepEqual(fs.readFileSync(path.join(synced, rel)), fs.readFileSync(path.join(ROOT, rel)), rel + ' is the repo copy');
    }
    const html = fs.readFileSync(path.join(synced, 'index.html'), 'utf8');
    const tokens = html.indexOf('href="design/tokens.css"');
    const styles = html.indexOf('href="css/styles.css"');
    assert.ok(tokens >= 0 && styles > tokens, 'design/tokens.css is linked before css/styles.css');
    const core = html.indexOf('<script src="js/player-core.js">');
    const ui = html.indexOf('<script src="js/app.js">');
    assert.ok(core >= 0 && ui > core, 'js/player-core.js loads before js/app.js');
    assert.ok(html.indexOf('src="/js/player-core.js"') === -1 && html.indexOf('src="/js/app.js"') === -1,
      'no script path starts with a slash');
    assert.doesNotMatch(html, /src\/main\.ts/);
    assert.doesNotMatch(html, /<script[^>]*type="module"/, 'both scripts stay classic scripts');

    fs.mkdirSync(app, { recursive: true });
    fs.cpSync(synced, path.join(app, 'www'), { recursive: true });
    packaging.mirrorWebFiles(app);
    packaging.verifyWebCopy(app);
    for (const rel of packaging.REQUIRED_WEB_FILES) {
      assert.deepEqual(fs.readFileSync(path.join(app, rel)), fs.readFileSync(path.join(ROOT, rel)), 'app root ' + rel);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('makeIco writes the specified one-entry ICO and rejects the wrong dimensions', () => {
  const png = pngHeader(256, 256);
  const ico = makeIco(png);
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 1);
  assert.equal(ico[6], 0);
  assert.equal(ico[7], 0);
  assert.equal(ico.readUInt16LE(10), 1);
  assert.equal(ico.readUInt16LE(12), 32);
  assert.equal(ico.readUInt32LE(14), png.length);
  assert.equal(ico.readUInt32LE(18), 22);
  assert.deepEqual(ico.subarray(22), png);
  assert.throws(() => makeIco(pngHeader(128, 128)), { message: ICON_ERROR });
});

test('without the installed packager the script says what to run and exits 1', () => {
  const work = tempDir('music-player-no-packager-');
  try {
    fs.mkdirSync(path.join(work, 'scripts'));
    fs.mkdirSync(path.join(work, 'desktop', 'assets'), { recursive: true });
    for (const file of ['make-ico.js', 'zip-dir.js', 'package-windows.js']) {
      fs.copyFileSync(path.join(ROOT, 'scripts', file), path.join(work, 'scripts', file));
    }
    fs.copyFileSync(path.join(ROOT, 'desktop', 'assets', 'icon.png'), path.join(work, 'desktop', 'assets', 'icon.png'));
    for (const rel of packaging.REQUIRED_WEB_FILES) {
      fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), path.join(work, rel));
    }
    // A stand-in for scripts/sync-web.js: it copies the same files into desktop/www/.
    fs.writeFileSync(path.join(work, 'scripts', 'sync-web.js'), [
      "'use strict';",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const root = path.resolve(__dirname, '..');",
      "const www = path.join(root, 'desktop', 'www');",
      "for (const rel of ['index.html', 'js/player-core.js', 'js/app.js', 'design/tokens.css', 'css/styles.css']) {",
      "  fs.mkdirSync(path.dirname(path.join(www, rel)), { recursive: true });",
      "  fs.copyFileSync(path.join(root, rel), path.join(www, rel));",
      '}',
      "console.log('copied');"
    ].join('\n'));
    fs.writeFileSync(path.join(work, 'desktop', 'package.json'), JSON.stringify({
      name: 'musicplayer', productName: 'MusicPlayer', version: '1.0.0', main: 'main.js'
    }));
    const result = childProcess.spawnSync(process.execPath, [path.join(work, 'scripts', 'package-windows.js')], {
      cwd: work,
      encoding: 'utf8'
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /The Windows packager isn't installed\. Run npm --prefix desktop ci, then npm run package:win again\./);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('the committed window icon is a transparent-capable 256 by 256 PNG', () => {
  const png = fs.readFileSync(path.join(ROOT, 'desktop', 'assets', 'icon.png'));
  assert.deepEqual(png.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  assert.equal(png.readUInt32BE(16), 256);
  assert.equal(png.readUInt32BE(20), 256);
  assert.equal(png[25], 6, 'PNG colour type 6 carries an alpha channel');
});

test('root scripts reserve all wrapper verification commands for their owning parts', () => {
  const scripts = require('../package.json').scripts;
  assert.equal(scripts['package:win'], 'node scripts/package-windows.js');
  assert.equal(scripts['verify:win-zip'], 'node scripts/verify-win-zip.js');
  assert.equal(scripts['smoke:win'], 'node scripts/smoke-packaged.mjs');
  assert.equal(scripts['verify:android'], 'node scripts/verify-android.js');
});
