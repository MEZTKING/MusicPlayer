'use strict';

/**
 * Packaging contract tests: scripts/sync-web.js — the ONE copy step that puts
 * the untouched web player into the Android and Windows wrapper targets — plus
 * the root package.json build scripts and the .gitignore rules that keep the
 * generated copies out of git.
 *
 * The wrappers load generated copies of the web app (the Android WebView
 * serves them from inside the APK at
 * https://appassets.androidplatform.net/assets/, Electron loads them from
 * musicplayer://local/), so a copy must be byte-identical to the sources,
 * complete (no source file missing) and clean (no stale file left behind).
 * Every build command therefore starts with its own sync invocation, and the
 * sync set is a hardcoded whitelist that can never pick up test/, scripts/,
 * the README or the package files.
 *
 * Everything here runs on plain Node (20+) with no network, no SDK, no
 * emulator and no npm install: the CLI is driven with --out into temporary
 * directories, and the real wrapper targets are only compared once they exist
 * (a wrapper tree that has never been built is skipped, not failed).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SYNC_SCRIPT = path.join(ROOT, 'scripts', 'sync-web.js');
const syncWeb = require(SYNC_SCRIPT);

/**
 * The web app roots, spelled out here independently of scripts/sync-web.js so
 * the test judges the script's whitelist against the real repository rather
 * than against itself.
 */
const WEB_ROOTS = ['index.html', 'css', 'design', 'fonts', 'js'];

/** Repository trees that must never be shipped inside a wrapper. */
const NEVER_COPIED = ['test', 'scripts', 'android', 'desktop', 'dist', 'node_modules'];

/** A scratch name for the decoy files the whitelist guard drops and removes. */
const DECOY = '.sync-guard-' + process.pid + '.tmp';

/* -------------------------------------------------------------------------
 * Independent expectations
 * ---------------------------------------------------------------------- */

/**
 * Every regular file under `baseDir`, as sorted posix paths relative to it.
 * The test's own walker: it shares no code with the script under test.
 */
function walkFiles(baseDir) {
  const files = [];
  const visit = (relDir) => {
    for (const name of fs.readdirSync(path.join(baseDir, relDir)).sort()) {
      const rel = relDir ? relDir + '/' + name : name;
      if (fs.statSync(path.join(baseDir, rel)).isDirectory()) {
        visit(rel);
      } else {
        files.push(rel);
      }
    }
  };
  visit('');
  return files.sort();
}

/** The exact file set a copy of the web app must contain, read from the repo. */
function expectedWebFiles() {
  const files = [];
  for (const root of WEB_ROOTS) {
    const abs = path.join(ROOT, root);
    if (fs.statSync(abs).isFile()) {
      files.push(root);
    } else {
      for (const rel of walkFiles(abs)) {
        files.push(root + '/' + rel);
      }
    }
  }
  return files.sort();
}

/**
 * Assert that `copyDir` holds exactly the web app files and that every one of
 * them is byte-identical to its source.
 */
function assertTreeMatches(copyDir) {
  const expected = expectedWebFiles();
  const actual = walkFiles(copyDir);
  assert.deepEqual(actual, expected, 'the copy holds exactly the web app files');
  for (const rel of expected) {
    assert.deepEqual(
      fs.readFileSync(path.join(copyDir, rel)),
      fs.readFileSync(path.join(ROOT, rel)),
      rel + ' is byte-identical in the copy'
    );
  }
}

/** A fresh temporary directory the CLI can sync into. */
function tempCopyDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'music-player-sync-'));
}

/**
 * Run scripts/sync-web.js as a real child process, by default from the project
 * root and — for the cases that must prove nothing is written — from `cwd`.
 * Reports { status, stdout, stderr, output }.
 */
function runSync(args, cwd) {
  const result = childProcess.spawnSync(process.execPath, [SYNC_SCRIPT].concat(args), {
    cwd: cwd || ROOT,
    encoding: 'utf8'
  });
  assert.ok(result.status !== null, 'the sync CLI ran at all: ' + (result.stderr || ''));
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: (result.stdout || '') + (result.stderr || '')
  };
}

/**
 * True when this platform lets the test create symlinks (Linux always can;
 * Windows needs developer mode). The stale-symlink contracts are skipped, not
 * failed, where symlinks cannot be made.
 */
const SYMLINKS_OK = (() => {
  const probe = tempCopyDir();
  try {
    fs.symlinkSync('nowhere', path.join(probe, 'probe-link'));
    return fs.lstatSync(path.join(probe, 'probe-link')).isSymbolicLink();
  } catch (error) {
    return false;
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
})();

/* -------------------------------------------------------------------------
 * The whitelist
 * ---------------------------------------------------------------------- */

test('sync: the copy whitelist is index.html plus the css/, design/, fonts/ and js/ trees', () => {
  assert.equal(syncWeb.WEB_ENTRY, 'index.html');
  assert.deepEqual(syncWeb.WEB_ROOTS, WEB_ROOTS, 'the whitelist is exactly the five web roots');

  const listed = syncWeb.listWebFiles();
  assert.ok(listed.length >= 10, 'the web app has a real file set to copy');
  for (const file of listed) {
    const root = file.rel === 'index.html' ? 'index.html' : file.rel.split('/')[0];
    assert.ok(WEB_ROOTS.indexOf(root) !== -1, file.rel + ' lives under a whitelisted root');
  }
  assert.deepEqual(listed.map((file) => file.rel), expectedWebFiles(),
    'the script lists exactly the web app files the repository really has');
});

test('sync: test/, scripts/ and README.md can never be part of the copy', () => {
  // The whitelist itself can never name them.
  for (const outside of NEVER_COPIED) {
    assert.ok(syncWeb.WEB_ROOTS.indexOf(outside) === -1, outside + '/ is not a copy root');
  }
  assert.ok(syncWeb.WEB_ROOTS.indexOf('README.md') === -1);
  assert.ok(syncWeb.WEB_ROOTS.indexOf('package.json') === -1);

  // The runtime guard refuses them, so widening the walk later still cannot
  // leak repo files into a shipped wrapper.
  assert.throws(() => syncWeb.assertAllowedRel('test/player-core.test.js'), /not part of the web app/);
  assert.throws(() => syncWeb.assertAllowedRel('scripts/sync-web.js'), /not part of the web app/);
  assert.throws(() => syncWeb.assertAllowedRel('README.md'), /not part of the web app/);
  assert.throws(() => syncWeb.assertAllowedRel('package.json'), /not part of the web app/);
  assert.throws(() => syncWeb.assertAllowedRel('android/app/src/main/assets/index.html'), /not part of the web app/);
  assert.throws(() => syncWeb.assertAllowedRel('desktop/www/index.html'), /not part of the web app/);
  assert.throws(() => syncWeb.assertAllowedRel('../outside-the-repo.css'), /unsafe path/);
  assert.throws(() => syncWeb.assertAllowedRel('js/../README.md'), /unsafe path/);
  assert.doesNotThrow(() => syncWeb.assertAllowedRel('index.html'));
  assert.doesNotThrow(() => syncWeb.assertAllowedRel('fonts/OFL-Fraunces.txt'),
    'the licence texts in fonts/ are part of the web app');

  // And the listing really does not pick them up: drop a decoy file into
  // test/ and scripts/, re-list, and the copy set is unchanged.
  const before = syncWeb.listWebFiles().map((file) => file.rel);
  const decoys = [path.join(ROOT, 'test', DECOY), path.join(ROOT, 'scripts', DECOY)];
  try {
    for (const decoy of decoys) {
      fs.writeFileSync(decoy, 'a file that must never be copied');
    }
    assert.deepEqual(syncWeb.listWebFiles().map((file) => file.rel), before,
      'files under test/ and scripts/ are invisible to the copy');
  } finally {
    for (const decoy of decoys) {
      fs.rmSync(decoy, { force: true });
    }
  }
});

test('sync: a sync target that would wipe real work is refused before anything is removed', () => {
  for (const dangerous of ['.', 'test', 'scripts', 'css', 'js', 'fonts', 'design', 'index.html', 'android', 'desktop', 'dist']) {
    assert.throws(() => syncWeb.assertSafeTargetDir(path.join(ROOT, dangerous)),
      /refusing to sync into/, dangerous + ' is refused as a sync target');
  }
  // The two configured target directories are exactly what a wrapper build uses.
  assert.doesNotThrow(() => syncWeb.assertSafeTargetDir(path.join(ROOT, 'android', 'app', 'src', 'main', 'assets')));
  assert.doesNotThrow(() => syncWeb.assertSafeTargetDir(path.join(ROOT, 'desktop', 'www')));
  // A temporary directory outside the project — the documented --out use — is fine.
  const temp = tempCopyDir();
  try {
    assert.doesNotThrow(() => syncWeb.assertSafeTargetDir(temp));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * The copy itself
 * ---------------------------------------------------------------------- */

test('sync: --out DIR copies the exact web app into DIR, byte for byte', () => {
  for (const targetName of syncWeb.TARGET_ORDER) {
    const dir = tempCopyDir();
    try {
      const run = runSync(['--out', dir, targetName]);
      assert.equal(run.status, 0, 'the CLI syncs the ' + targetName + ' target:\n' + run.output);
      assertTreeMatches(dir);
      assert.match(run.stdout, /files in /, 'the CLI reports the copy');
      if (targetName === 'android') {
        assert.match(run.stdout, /appassets\.androidplatform\.net\/assets\//,
          'the android copy is documented with the origin the WebView serves it from');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('sync: the exported sync/check functions drive the same copy', () => {
  const dir = tempCopyDir();
  try {
    const result = syncWeb.syncTarget(dir);
    assert.deepEqual(result.written.map((entry) => entry.rel), expectedWebFiles(),
      'the function copies the exact whitelist set');
    assert.ok(result.written.every((entry) => entry.changed), 'a fresh target reports every file as changed');
    assert.deepEqual(result.removed, []);
    assert.equal(syncWeb.checkTarget(dir).ok, true, 'the fresh copy is in sync');
    assertTreeMatches(dir);

    // Idempotence: a second sync of identical bytes reports nothing changed.
    const second = syncWeb.syncTarget(dir);
    assert.ok(second.written.every((entry) => !entry.changed), 'a second sync rewrites nothing');
    assert.deepEqual(second.removed, []);
    assert.equal(syncWeb.checkTarget(dir).ok, true);
    assertTreeMatches(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync: running the CLI twice changes nothing the second time', () => {
  const dir = tempCopyDir();
  try {
    const first = runSync(['--out', dir, 'android']);
    assert.equal(first.status, 0);
    assert.ok(first.stdout.indexOf('updated') !== -1, 'a fresh target reports the copied files');

    const second = runSync(['--out', dir, 'android']);
    assert.equal(second.status, 0);
    assert.equal(second.stdout.indexOf('updated'), -1, 'the second run rewrites nothing:\n' + second.stdout);
    assert.match(second.stdout, /unchanged/, 'the second run reports the files as unchanged');
    assertTreeMatches(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync: stale and extra files in the target are removed', () => {
  const dir = tempCopyDir();
  try {
    syncWeb.syncTarget(dir);
    fs.writeFileSync(path.join(dir, 'stale-root.txt'), 'stale');
    fs.writeFileSync(path.join(dir, 'js', 'old-app.js'), 'stale');
    fs.mkdirSync(path.join(dir, 'fonts', 'extra'));
    fs.writeFileSync(path.join(dir, 'fonts', 'extra', 'deep.css'), 'stale');

    const result = syncWeb.syncTarget(dir);

    assertTreeMatches(dir, 'the copy is exactly the web app again');
    assert.deepEqual(result.removed, ['fonts/extra/deep.css', 'js/old-app.js', 'stale-root.txt'],
      'the report names the stale files it removed');
    assert.ok(!fs.existsSync(path.join(dir, 'fonts', 'extra')),
      'a directory that only held stale files is gone');
    assert.equal(syncWeb.checkTarget(dir).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * --check
 * ---------------------------------------------------------------------- */

test('sync: --check exits 0 in sync and 1 naming the file otherwise, without writing', () => {
  const dir = tempCopyDir();
  try {
    syncWeb.syncTarget(dir);
    const inSync = runSync(['--check', '--out', dir, 'desktop']);
    assert.equal(inSync.status, 0, '--check passes on a fresh copy:\n' + inSync.output);
    assert.match(inSync.stdout, /in sync/, '--check reports the copy as in sync');

    // A modified file.
    const appJs = path.join(dir, 'js', 'app.js');
    fs.appendFileSync(appJs, '\n// touched by the packaging test');
    const modified = runSync(['--check', '--out', dir, 'desktop']);
    assert.equal(modified.status, 1, '--check fails on a modified file');
    assert.match(modified.stderr, /differs/, 'the message says the file differs');
    assert.match(modified.stderr, /js\/app\.js/, 'the message names the modified file');
    assert.ok(fs.readFileSync(appJs, 'utf8').endsWith('// touched by the packaging test'),
      '--check wrote nothing: the modification survives it');

    // An extra file.
    syncWeb.syncTarget(dir);
    fs.writeFileSync(path.join(dir, 'leftover.css'), 'extra');
    const extra = runSync(['--check', '--out', dir, 'desktop']);
    assert.equal(extra.status, 1, '--check fails on an extra file');
    assert.match(extra.stderr, /extra/, 'the message says the file is extra');
    assert.match(extra.stderr, /leftover\.css/, 'the message names the extra file');
    assert.ok(fs.existsSync(path.join(dir, 'leftover.css')), '--check wrote nothing');

    // A missing file.
    fs.rmSync(path.join(dir, 'leftover.css'));
    fs.rmSync(path.join(dir, 'index.html'));
    const missing = runSync(['--check', '--out', dir, 'desktop']);
    assert.equal(missing.status, 1, '--check fails on a missing file');
    assert.match(missing.stderr, /missing/, 'the message says the file is missing');
    assert.match(missing.stderr, /index\.html/, 'the message names the missing file');
    assert.equal(missing.stdout.indexOf('in sync'), -1, 'a failing check does not also claim to be in sync');

    // A target that does not exist at all is simply all-missing — and --check
    // never creates it.
    const absent = path.join(os.tmpdir(), 'music-player-sync-absent-' + process.pid);
    fs.rmSync(absent, { recursive: true, force: true });
    try {
      const none = runSync(['--check', '--out', absent, 'android']);
      assert.equal(none.status, 1, '--check fails when nothing was ever copied');
      assert.match(none.stderr, /missing: .*index\.html/);
      assert.ok(!fs.existsSync(absent), '--check creates nothing');
    } finally {
      fs.rmSync(absent, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * Stale symlinks in the target (regression: a dangling link used to crash
 * sync and --check with ENOENT and survive the sync)
 * ---------------------------------------------------------------------- */

test('sync: a dangling symlink in the target is named by --check and removed by a sync, never followed', (t) => {
  if (!SYMLINKS_OK) return t.skip('this platform cannot create symlinks');
  const dir = tempCopyDir();
  try {
    syncWeb.syncTarget(dir);
    fs.symlinkSync(path.join(dir, 'js', 'nowhere-at-all.js'), path.join(dir, 'js', 'dangling.js'));
    fs.symlinkSync('no-such-directory-either', path.join(dir, 'stale-root-link'));

    // The snapshot lists the dead links like any other leaf instead of
    // throwing ENOENT on them (the old walker statSync'd every entry).
    const listed = syncWeb.listDirFiles(dir);
    assert.ok(listed.indexOf('js/dangling.js') !== -1, 'the nested dangling symlink is a listed entry');
    assert.ok(listed.indexOf('stale-root-link') !== -1, 'the root dangling symlink is a listed entry');

    // --check reports both as extra files instead of dying on the dead links.
    const check = runSync(['--check', '--out', dir, 'desktop']);
    assert.equal(check.status, 1, '--check survives a dangling symlink:\n' + check.output);
    assert.equal(check.output.indexOf('Could not check'), -1, 'the dangling link is not an ENOENT crash');
    assert.match(check.stderr, /extra: .*js\/dangling\.js/, 'the message names the nested link');
    assert.match(check.stderr, /extra: .*stale-root-link/, 'the message names the root link');
    assert.ok(fs.lstatSync(path.join(dir, 'js', 'dangling.js')).isSymbolicLink(),
      '--check wrote nothing: the stale links survive it');

    // The CLI sync cleans them instead of failing and leaving them behind.
    const run = runSync(['--out', dir, 'desktop']);
    assert.equal(run.status, 0, 'sync succeeds despite the stale symlinks:\n' + run.output);
    assert.match(run.stdout, /removed 2 stale files/, 'the report counts the removed links');
    assert.ok(!fs.existsSync(path.join(dir, 'js', 'dangling.js')), 'the nested link is gone');
    assert.ok(!fs.existsSync(path.join(dir, 'stale-root-link')), 'the root link is gone');
    assertTreeMatches(dir, 'the copy is exactly the web app again');
    assert.equal(syncWeb.checkTarget(dir).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync: a symlink leading out of the target is one stale entry, and a sync never follows it', (t) => {
  if (!SYMLINKS_OK) return t.skip('this platform cannot create symlinks');
  const outside = tempCopyDir();
  const dir = tempCopyDir();
  try {
    fs.writeFileSync(path.join(outside, 'keep-me.txt'), 'a real file outside the sync target');
    syncWeb.syncTarget(dir);
    fs.symlinkSync(outside, path.join(dir, 'fonts', 'escape-hatch'));

    // The symlink itself is the leaf entry; the walker must not descend into
    // the directory it names and list that directory's files as target files.
    const listed = syncWeb.listDirFiles(dir);
    assert.ok(listed.indexOf('fonts/escape-hatch') !== -1, 'the symlink itself is listed');
    assert.equal(listed.filter((rel) => rel.indexOf('escape-hatch/') !== -1 || rel.indexOf('/keep-me.txt') !== -1).length, 0,
      'nothing behind the symlink is listed');

    const check = runSync(['--check', '--out', dir, 'desktop']);
    assert.equal(check.status, 1);
    assert.match(check.stderr, /extra: .*fonts\/escape-hatch/, 'the message names the symlink, once');
    assert.equal(check.stderr.split('escape-hatch').length, 2, 'the symlink is reported exactly once');

    // A sync removes the link but never deletes through it.
    const result = syncWeb.syncTarget(dir);
    assert.deepEqual(result.removed, ['fonts/escape-hatch'], 'the report names the removed symlink');
    assert.ok(!fs.existsSync(path.join(dir, 'fonts', 'escape-hatch')), 'the link is gone');
    assert.equal(fs.readFileSync(path.join(outside, 'keep-me.txt'), 'utf8'), 'a real file outside the sync target',
      'the sync removed the symlink without touching what it pointed at');
    assertTreeMatches(dir);
    assert.equal(syncWeb.checkTarget(dir).ok, true);
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync: a symlink standing in for a copied file is a difference even when its bytes match', (t) => {
  if (!SYMLINKS_OK) return t.skip('this platform cannot create symlinks');
  const dir = tempCopyDir();
  try {
    syncWeb.syncTarget(dir);
    fs.rmSync(path.join(dir, 'js', 'app.js'));
    fs.symlinkSync(path.join(ROOT, 'js', 'app.js'), path.join(dir, 'js', 'app.js'));

    // Reading through the link compares equal, so only the file-type check
    // can catch it: a generated copy is made of plain regular files.
    assert.deepEqual(fs.readFileSync(path.join(dir, 'js', 'app.js')), fs.readFileSync(path.join(ROOT, 'js', 'app.js')),
      'the link really does resolve to the same bytes');
    assert.equal(syncWeb.targetEntryIsRegularFile(dir, 'js/app.js'), false);

    const check = runSync(['--check', '--out', dir, 'desktop']);
    assert.equal(check.status, 1, '--check is not fooled by the matching bytes:\n' + check.output);
    assert.match(check.stderr, /differs: .*js\/app\.js/, 'the message names the file');
    assert.match(check.stderr, /not a regular file/, 'the message says what is wrong with it');
    assert.ok(fs.lstatSync(path.join(dir, 'js', 'app.js')).isSymbolicLink(), '--check wrote nothing');

    // And a sync replaces the link with the real file.
    syncWeb.syncTarget(dir);
    assert.equal(syncWeb.targetEntryIsRegularFile(dir, 'js/app.js'), true);
    assertTreeMatches(dir);
    assert.equal(syncWeb.checkTarget(dir).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sync: a dangling symlink among the web sources fails loudly and copies nothing', (t) => {
  if (!SYMLINKS_OK) return t.skip('this platform cannot create symlinks');
  const decoy = path.join(ROOT, 'fonts', DECOY);
  const dir = tempCopyDir();
  try {
    fs.writeFileSync(path.join(dir, 'sentinel.txt'), 'must survive a refused sync');
    fs.symlinkSync(path.join(ROOT, 'fonts', 'no-such-file-at-all'), decoy);

    // A broken source must be refused with a message that names it — not a
    // bare ENOENT — and never silently skipped: the app could reference it.
    assert.throws(() => syncWeb.listWebFiles(), /dangling symlink/);
    assert.throws(() => syncWeb.checkTarget(dir), /dangling symlink/);
    assert.throws(() => syncWeb.syncTarget(dir), /dangling symlink/,
      'a broken source is refused before the target is cleaned');
    assert.equal(fs.readFileSync(path.join(dir, 'sentinel.txt'), 'utf8'), 'must survive a refused sync',
      'a refused sync leaves the target untouched');
  } finally {
    fs.rmSync(decoy, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * --help and argument errors
 * ---------------------------------------------------------------------- */

test('sync: --help documents the CLI and bad arguments exit 1', () => {
  const help = runSync(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node scripts\/sync-web\.js <android\|desktop\|all>/);
  assert.match(help.stdout, /--check/);
  assert.match(help.stdout, /--out DIR/);
  assert.match(help.stdout, /appassets\.androidplatform\.net\/assets\//,
    'the help names the origin the android copy is served from');

  const failures = [
    [[], 'name a target'],
    [['--nope'], 'unknown argument: --nope'],
    [['moon'], 'unknown argument: moon'],
    [['--out'], '--out needs a directory'],
    [['--out=', 'desktop'], '--out needs a directory'],
    [['--out', 'some-dir', 'all'], '--out redirects one target'],
    [['android', 'desktop'], 'give only one target']
  ];
  for (const [args, message] of failures) {
    const run = runSync(args);
    assert.equal(run.status, 1, 'bad arguments exit 1: ' + JSON.stringify(args));
    assert.match(run.stderr, new RegExp(message.replace(/([()|\\^$*+?.[\]])/g, '\\$&')),
      'the error explains itself for ' + JSON.stringify(args));
  }
  assert.equal(runSync(['--help']).status, 0);
});

test('sync: --out refuses an option-looking value instead of swallowing the next flag', () => {
  // Regression: `--out --check desktop` used to copy the whole web app into a
  // directory literally named "--check" and exit 0. A forgotten directory name
  // must be a usage error, and it must not write anything anywhere.
  assert.throws(() => syncWeb.parseArgs(['--out', '--check', 'desktop']), /--out needs a directory/);
  assert.throws(() => syncWeb.parseArgs(['--out', '--out', 'android']), /--out needs a directory/);
  assert.throws(() => syncWeb.parseArgs(['desktop', '--out', '--check']), /--out needs a directory/);
  assert.throws(() => syncWeb.parseArgs(['--out=--check', 'desktop']), /--out needs a directory/);
  assert.throws(() => syncWeb.parseArgs(['--out', '-h']), /looks like an option/);
  // The helper itself: a real directory resolves, anything else is refused.
  assert.equal(syncWeb.parseOutDirValue(os.tmpdir()), path.resolve(os.tmpdir()));
  assert.throws(() => syncWeb.parseOutDirValue(''), /--out needs a directory/);
  assert.throws(() => syncWeb.parseOutDirValue(undefined), /--out needs a directory/);
  assert.throws(() => syncWeb.parseOutDirValue('--check'), /looks like an option/);

  const cases = [
    ['--out', '--check', 'desktop'],
    ['--out', '--out', 'android'],
    ['--out', '-h', 'desktop'],
    ['--out=--check', 'android'],
    ['desktop', '--out', '--check']
  ];
  for (const args of cases) {
    // Run from a scratch working directory: the old behaviour would have
    // created "<cwd>/--check" (or "<cwd>/--out") right here.
    const cwd = tempCopyDir();
    try {
      const run = runSync(args, cwd);
      assert.equal(run.status, 1, 'a swallowed flag exits 1: ' + JSON.stringify(args) + '\n' + run.output);
      assert.match(run.stderr, /--out needs a directory/,
        'the error names the missing directory for ' + JSON.stringify(args));
      assert.deepEqual(fs.readdirSync(cwd), [],
        'nothing is written for ' + JSON.stringify(args));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }

  // The exact command line from the report leaves no "--check" directory in
  // the project root either — the old code wrote one there.
  const stray = path.join(ROOT, '--check');
  try {
    const atRoot = runSync(['--out', '--check', 'desktop']);
    assert.equal(atRoot.status, 1);
    assert.ok(!fs.existsSync(stray), 'no "--check" directory is created in the project root');
  } finally {
    fs.rmSync(stray, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------
 * The real wrapper targets
 * ---------------------------------------------------------------------- */

test('sync: the real wrapper targets stay byte-identical to the web sources (self-healing)', () => {
  for (const targetName of syncWeb.TARGET_ORDER) {
    const target = syncWeb.TARGETS[targetName];
    const realDir = path.join(ROOT, target.dir);
    const wrapperExists = fs.existsSync(path.join(ROOT, targetName));
    const copyExists = fs.existsSync(realDir);
    if (!wrapperExists && !copyExists) {
      // A fresh clone before any wrapper has been added or built: nothing to
      // compare yet. The wrapper tasks bring their own target trees.
      continue;
    }

    // Self-heal the gitignored copy if the web sources moved ahead of it, the
    // same way the build scripts' own sync step would.
    if (!syncWeb.checkTarget(realDir).ok) {
      syncWeb.syncTarget(realDir);
    }

    assert.equal(syncWeb.checkTarget(realDir).ok, true,
      'the ' + targetName + ' generated copy matches the web sources');
    assertTreeMatches(realDir);
  }
});

/* -------------------------------------------------------------------------
 * Root package.json and .gitignore
 * ---------------------------------------------------------------------- */

test('packaging: the root package.json is private, dependency-free and builds self-contained', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.private, true, 'the root package is private');
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = pkg[key];
    assert.ok(!deps || Object.keys(deps).length === 0, 'the root package.json has no ' + key);
  }
  assert.match(pkg.engines && pkg.engines.node || '', />=20/);

  assert.equal(pkg.scripts.test, 'node --test');
  assert.equal(pkg.scripts.fixtures, 'node scripts/make-fixtures.js');
  assert.equal(pkg.scripts['sync:web'], 'node scripts/sync-web.js all');

  // Every build command carries its own copy step, so a fresh clone never
  // needs a separate, easy-to-forget sync invocation.
  assert.ok(pkg.scripts['build:android'].startsWith('node scripts/sync-web.js all && '),
    'build:android starts with its own sync');
  assert.match(pkg.scripts['build:android'], /gradlew assembleDebug/);
  assert.match(pkg.scripts['build:android'], /dist\/MusicPlayer-debug\.apk/);

  assert.ok(pkg.scripts['build:windows'].startsWith('node scripts/sync-web.js desktop && '),
    'build:windows starts with its own sync');
  assert.match(pkg.scripts['build:windows'], /npm ci/);
  assert.match(pkg.scripts['build:windows'], /npm run build/);
  assert.match(pkg.scripts['build:windows'], /zip-dir\.js dist\/electron\/win-unpacked dist\/MusicPlayer-windows-x64\.zip MusicPlayer-windows-x64/);
});

test('packaging: .gitignore keeps the generated wrapper outputs out of git', () => {
  const lines = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim());
  const ignored = [
    'dist/',
    'desktop/node_modules/',
    'desktop/www/',
    'desktop/dist/',
    'android/local.properties',
    'android/.gradle/',
    'android/.kotlin/',
    'android/build/',
    'android/app/build/',
    'android/app/src/main/assets/',
    // Still ignored from the fixture task; must survive this edit.
    'test/fixtures/'
  ];
  for (const entry of ignored) {
    assert.ok(lines.indexOf(entry) !== -1, entry + ' is listed in .gitignore');
  }
});

/* -------------------------------------------------------------------------
 * scripts/zip-dir.js — the Windows archive step
 *
 * The Windows build ends with `node scripts/zip-dir.js
 * dist/electron/win-unpacked dist/MusicPlayer-windows-x64.zip
 * MusicPlayer-windows-x64`, so unzipping anywhere yields one folder with
 * MusicPlayer.exe inside. The writer is hand-written (the build story is "just
 * Node + npm": no zip binary, no npm package), so these tests read the archive
 * back with an INDEPENDENT parser — an EOCD and central-directory reader of
 * their own, inflating through zlib and checking CRCs — rather than trusting the
 * writer's own helpers to agree with themselves.
 * ---------------------------------------------------------------------- */

const zlib = require('node:zlib');

const ZIP_SCRIPT = path.join(ROOT, 'scripts', 'zip-dir.js');
const zipDir = require(ZIP_SCRIPT);

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;

/**
 * CRC-32 of a buffer, independent of scripts/zip-dir.js: node:zlib exposes one
 * on modern Node, and this file carries its own table for older runtimes.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function referenceCrc32(buffer) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buffer) >>> 0;
  }
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** The offset of the end-of-central-directory record, found from the end. */
function findEocd(buffer) {
  const earliest = Math.max(0, buffer.length - (22 + 0xffff));
  for (let offset = buffer.length - 22; offset >= earliest; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      return offset;
    }
  }
  throw new Error('no end-of-central-directory record in the archive');
}

/**
 * Read an archive the way a ZIP tool would: EOCD → central directory → local
 * headers → data. Returns one object per entry with its stored fields and the
 * inflated bytes. Every structural field is asserted, so a writer that gets an
 * offset or a length wrong fails here instead of "working" by accident.
 */
function readArchive(buffer) {
  const eocd = findEocd(buffer);
  assert.equal(buffer.readUInt16LE(eocd + 4), 0, 'the archive is a single disk');
  assert.equal(buffer.readUInt16LE(eocd + 6), 0, 'the directory lives on that disk');
  const entryCount = buffer.readUInt16LE(eocd + 10);
  assert.equal(buffer.readUInt16LE(eocd + 8), entryCount, 'both entry counts agree');
  assert.equal(buffer.readUInt16LE(eocd + 20), 0, 'no archive comment');
  const directorySize = buffer.readUInt32LE(eocd + 12);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  assert.equal(directoryOffset + directorySize, eocd,
    'the central directory ends exactly where the EOCD starts');

  const entries = [];
  let cursor = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    assert.equal(buffer.readUInt32LE(cursor), CENTRAL_SIGNATURE, 'central header signature at ' + cursor);
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const dosTime = buffer.readUInt16LE(cursor + 12);
    const dosDate = buffer.readUInt16LE(cursor + 14);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('ascii', cursor + 46, cursor + 46 + nameLength);

    assert.equal(buffer.readUInt32LE(localOffset), LOCAL_SIGNATURE, 'local header for ' + name);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    assert.equal(buffer.toString('ascii', localOffset + 30, localOffset + 30 + localNameLength), name,
      'the two headers name ' + name + ' identically');
    assert.equal(buffer.readUInt16LE(localOffset + 8), method, 'the local header agrees on the method');
    assert.equal(buffer.readUInt32LE(localOffset + 14), crc, 'the local header agrees on the CRC');

    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const stored = buffer.subarray(dataStart, dataStart + compressedSize);
    const content = method === 0 ? Buffer.from(stored) : zlib.inflateRawSync(stored);
    entries.push({
      name,
      method,
      flags,
      crc,
      dosDate,
      dosTime,
      compressedSize,
      uncompressedSize,
      localOffset,
      content
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  assert.equal(cursor, eocd, 'every central-directory byte was read');
  return entries;
}

/** Run scripts/zip-dir.js as a real child process. */
function runZip(args, cwd) {
  const result = childProcess.spawnSync(process.execPath, [ZIP_SCRIPT].concat(args), {
    cwd: cwd || ROOT,
    encoding: 'utf8'
  });
  assert.ok(result.status !== null, 'the zip CLI ran at all: ' + (result.stderr || ''));
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: (result.stdout || '') + (result.stderr || '')
  };
}

/** A fresh temporary directory. */
function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'music-player-zip-'));
}

/**
 * A small tree shaped like electron-builder's win-unpacked output: a top-level
 * .exe with binary bytes, a nested directory, a zero-byte file and a file whose
 * name has a space in it (the Windows tree has plenty of those).
 */
function buildSampleTree() {
  const root = tempDir();
  const files = {
    'MusicPlayer.exe': Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0xff, 0xfe, 0x0d, 0x0a, 0x00, 0x01]),
    'empty.txt': Buffer.alloc(0),
    'locales/en-US.pak': Buffer.from('locale data '.repeat(50)),
    'resources/app.asar': Buffer.from(Array.from({ length: 5000 }, (unused, index) => index % 251))
  };
  for (const [relative, content] of Object.entries(files)) {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  }
  return { root, files };
}

test('zip: a nested tree zips under its root folder, with a valid directory, CRCs and data', (t) => {
  const tree = buildSampleTree();
  t.after(() => fs.rmSync(tree.root, { recursive: true, force: true }));
  const output = path.join(tempDir(), 'out.zip');
  t.after(() => fs.rmSync(path.dirname(output), { recursive: true, force: true }));

  // The real command shape: <srcDir> <outZip> <rootFolder>.
  const run = runZip([tree.root, output, 'MusicPlayer-windows-x64']);
  assert.equal(run.status, 0, 'the CLI exits 0: ' + run.output);
  assert.ok(fs.existsSync(output), 'the CLI wrote the archive');
  assert.match(run.stdout, /wrote /, 'the CLI says where the archive landed');

  const archive = fs.readFileSync(output);
  const entries = readArchive(archive);
  assert.deepEqual(
    entries.map((entry) => entry.name),
    [
      'MusicPlayer-windows-x64/MusicPlayer.exe',
      'MusicPlayer-windows-x64/empty.txt',
      'MusicPlayer-windows-x64/locales/en-US.pak',
      'MusicPlayer-windows-x64/resources/app.asar'
    ],
    'every entry sits under the root folder, nested paths kept, entries sorted'
  );

  for (const entry of entries) {
    const relative = entry.name.slice('MusicPlayer-windows-x64/'.length);
    const expected = tree.files[relative];
    assert.ok(expected, 'the archive names a file that is in the tree: ' + entry.name);
    assert.deepEqual(entry.content, expected, entry.name + ' comes back byte for byte');
    assert.equal(entry.uncompressedSize, expected.length, entry.name + ' records its real size');
    assert.equal(entry.crc, referenceCrc32(expected), entry.name + ' has the correct CRC-32');
    assert.equal(entry.flags, 0, entry.name + ' sets no general-purpose flags');
    assert.equal(entry.dosTime, zipDir.FIXED_DOS_TIME, entry.name + ' carries the fixed DOS time');
    assert.equal(entry.dosDate, zipDir.FIXED_DOS_DATE, entry.name + ' carries the fixed DOS date');
    if (expected.length === 0) {
      assert.equal(entry.method, 0, entry.name + ' (empty) is STOREd');
      assert.equal(entry.compressedSize, 0);
    } else {
      assert.equal(entry.method, 8, entry.name + ' is DEFLATEd');
      // Raw DEFLATE can grow incompressible data by a few bytes of block
      // headers, so this is a sanity bound, not a compression claim.
      assert.ok(entry.compressedSize <= expected.length + 32,
        entry.name + ' is not meaningfully larger than its input');
    }
  }

  // The repetitive file really is deflated: it is stored smaller than it is.
  const pak = entries.find((entry) => entry.name.endsWith('locales/en-US.pak'));
  assert.ok(pak.compressedSize < pak.uncompressedSize / 2,
    'a repetitive file compresses (' + pak.compressedSize + ' < ' + pak.uncompressedSize + ')');

  // The exe itself: a plain read of the first local header, no helpers involved.
  assert.equal(archive.readUInt32LE(0), LOCAL_SIGNATURE);
  assert.ok(archive.length > 0);
});

test('zip: the same tree always produces byte-identical archives', (t) => {
  const tree = buildSampleTree();
  t.after(() => fs.rmSync(tree.root, { recursive: true, force: true }));
  const outDir = tempDir();
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  const first = path.join(outDir, 'first.zip');
  const second = path.join(outDir, 'second.zip');
  assert.equal(runZip([tree.root, first, 'MusicPlayer-windows-x64']).status, 0);
  assert.equal(runZip([tree.root, second, 'MusicPlayer-windows-x64']).status, 0);
  const firstBytes = fs.readFileSync(first);
  assert.deepEqual(fs.readFileSync(second), firstBytes,
    'two runs over the same tree are byte-identical (fixed timestamps, sorted entries)');

  // Copying the tree (new mtimes, new directory) must not change the bytes: the
  // archive is a function of the file names and contents only.
  const copy = path.join(outDir, 'copy');
  fs.cpSync(tree.root, copy, { recursive: true });
  const future = new Date('2031-05-04T03:02:01Z');
  for (const relative of Object.keys(tree.files)) {
    fs.utimesSync(path.join(copy, relative), future, future);
  }
  const third = path.join(outDir, 'third.zip');
  assert.equal(runZip([copy, third, 'MusicPlayer-windows-x64']).status, 0);
  assert.deepEqual(fs.readFileSync(third), firstBytes,
    'a copy with different mtimes zips to the same bytes');

  // And the in-process builder agrees with what the CLI wrote.
  assert.deepEqual(zipDir.buildZipBuffer(tree.root, 'MusicPlayer-windows-x64').buffer, firstBytes,
    'buildZipBuffer and the CLI produce the same archive');
});

test('zip: a missing or empty source directory is refused with exit 1', (t) => {
  const outDir = tempDir();
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const output = path.join(outDir, 'out.zip');

  const missing = path.join(outDir, 'nowhere');
  const missingRun = runZip([missing, output, 'MusicPlayer-windows-x64']);
  assert.equal(missingRun.status, 1, 'a missing srcDir exits 1');
  assert.match(missingRun.stderr, /no source directory to zip/);
  assert.ok(!fs.existsSync(output), 'nothing is written for a missing srcDir');

  const empty = path.join(outDir, 'empty-tree');
  fs.mkdirSync(empty);
  const emptyRun = runZip([empty, output, 'MusicPlayer-windows-x64']);
  assert.equal(emptyRun.status, 1, 'an empty srcDir exits 1');
  assert.match(emptyRun.stderr, /empty directory/);
  assert.ok(!fs.existsSync(output), 'nothing is written for an empty srcDir');

  // The exported functions refuse the same cases, so a caller cannot slip past.
  assert.throws(() => zipDir.writeZip(missing, 'MusicPlayer-windows-x64', output), /no source directory/);
  assert.throws(() => zipDir.writeZip(empty, 'MusicPlayer-windows-x64', output), /empty directory/);
});

test('zip: non-ASCII entry names and unsafe paths are refused, never written', (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outDir = tempDir();
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  const output = path.join(outDir, 'out.zip');

  fs.writeFileSync(path.join(root, 'café.txt'), 'accented name');
  const accented = runZip([root, output, 'MusicPlayer-windows-x64']);
  assert.equal(accented.status, 1, 'an accented file name exits 1');
  assert.match(accented.stderr, /non-ASCII/);
  assert.ok(!fs.existsSync(output), 'nothing is written when a name cannot be represented');

  // The same rule for the root folder, and for names that would escape the
  // archive or mean something different to an extractor.
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'plain.txt'), 'plain');
  const accentedRoot = runZip([root, output, 'Música']);
  assert.equal(accentedRoot.status, 1, 'an accented root folder exits 1');
  assert.match(accentedRoot.stderr, /non-ASCII/);

  assert.throws(() => zipDir.normalizeRootFolder('../escape'), /unsafe/);
  assert.throws(() => zipDir.normalizeRootFolder('a/b/../c'), /unsafe/);
  assert.throws(() => zipDir.assertEntryName('back\\slash.txt'), /backslash/);
  assert.throws(() => zipDir.normalizeRootFolder('   '), /root folder name is required/);

  if (SYMLINKS_OK) {
    const linked = path.join(root, 'link-to-nothing');
    fs.symlinkSync(path.join(root, 'missing-target'), linked);
    const symlinked = runZip([root, output, 'MusicPlayer-windows-x64']);
    assert.equal(symlinked.status, 1, 'a symlink in the tree exits 1');
    assert.match(symlinked.stderr, /refusing to zip a symlink/);
    assert.ok(!fs.existsSync(output), 'nothing is written when the tree is not plain files');
  }
});

test('zip: --help documents the CLI and bad arguments exit 1', () => {
  const help = runZip(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node scripts\/zip-dir\.js <srcDir> <outZip> <rootFolder>/);
  assert.match(help.stdout, /MusicPlayer-windows-x64/);
  assert.match(help.stdout, /ASCII/);
  assert.equal(zipDir.parseArgs(['--help']).help, true);

  const failures = [
    [[], /give exactly three arguments/],
    [['a', 'b'], /give exactly three arguments/],
    [['a', 'b', 'c', 'd'], /give exactly three arguments/],
    [['--nope', 'a', 'b', 'c'], /unknown argument: --nope/],
    [['-x', 'a', 'b', 'c'], /unknown argument: -x/]
  ];
  for (const [args, pattern] of failures) {
    const run = runZip(args);
    assert.equal(run.status, 1, 'bad arguments exit 1: ' + JSON.stringify(args));
    assert.match(run.stderr, pattern);
    assert.match(run.stderr, /Usage: node scripts\/zip-dir\.js/, 'the usage line is printed');
  }
});
