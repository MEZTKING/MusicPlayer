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
