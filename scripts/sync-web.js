#!/usr/bin/env node
'use strict';

/**
 * scripts/sync-web.js — the ONE copy step between the web player and the
 * native wrappers.
 *
 *   node scripts/sync-web.js android          # -> android/app/src/main/assets/
 *   node scripts/sync-web.js desktop          # -> desktop/www/
 *   node scripts/sync-web.js all              # both of the above
 *   node scripts/sync-web.js <target> --check  # byte-compare, write nothing
 *   node scripts/sync-web.js <target> --out DIR
 *   node scripts/sync-web.js --help
 *
 * The web player (index.html plus the whole css/, design/, fonts/ and js/
 * trees) is the only source of truth. The Android WebView wrapper serves this
 * copy from inside its APK at https://appassets.androidplatform.net/assets/
 * and the Electron Windows app loads the same copy from musicplayer://local/.
 * The wrappers never fork the code: this script is the single, mechanical
 * step that keeps their copies byte-identical, so editing the web files and
 * re-running a build is the whole workflow.
 *
 * The copy set is a hardcoded whitelist of those five roots — never a glob of
 * the repository — so test/, scripts/, the README and the package files can
 * never end up inside a shipped app (assertAllowedRel() enforces that at run
 * time, too). Sync removes the target directory first, so stale files never
 * linger, and reports which files actually changed, so an immediate second
 * run is visibly a no-op. Neither walk ever follows a symlink: a stale
 * dangling link in the target is removed and named like any other stale file
 * instead of crashing the copy with ENOENT, and a link that leads out of the
 * target stays one reportable leaf instead of a door into somewhere else.
 *
 * Both target trees are generated build outputs: they are gitignored and must
 * never be edited by hand. `--check` byte-compares the target (including
 * extra files) and exits 0 when it matches or 1 naming every difference,
 * without writing anything.
 *
 * `--out DIR` redirects the target directory so tests can drive the copy into
 * a temporary folder; it works with one target at a time. A DIR that looks
 * like an option is refused, so a forgotten directory name can never swallow
 * the next flag and copy into a directory literally named "--check".
 *
 * Zero dependencies, CommonJS, Node 20+ — same rules as the app itself.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

/**
 * The single web app entry point. A file, not a directory: copied as
 * <target>/index.html because both wrappers load "<origin>/index.html".
 */
const WEB_ENTRY = 'index.html';

/**
 * The web app directories, copied whole — every file in each tree, licence
 * texts included. Hardcoded on purpose: this is the whitelist, never a
 * repository glob.
 */
const WEB_DIRS = ['css', 'design', 'fonts', 'js'];

/** The full copy whitelist: one entry file plus those four directory roots. */
const WEB_ROOTS = [WEB_ENTRY].concat(WEB_DIRS);

/**
 * The wrapper targets. `dir` is the generated copy the wrapper loads; `origin`
 * (when set) is the URL the wrapper serves it from, so the CLI output can be
 * checked against the wrapper's own load URL.
 */
const TARGETS = {
  android: {
    name: 'android',
    dir: path.join('android', 'app', 'src', 'main', 'assets'),
    // The whole assets directory IS the web app for the WebViewAssetLoader.
    origin: 'https://appassets.androidplatform.net/assets/'
  },
  desktop: {
    name: 'desktop',
    dir: path.join('desktop', 'www')
  }
};

/** The order the `all` target syncs them in (stable, human-readable output). */
const TARGET_ORDER = ['android', 'desktop'];

/** Every accepted target spelling, `all` included. */
const KNOWN_TARGETS = ['android', 'desktop', 'all'];

/**
 * Repository paths that must never be copied into a wrapper. Every entry is
 * either a whole tree the whitelist exists to exclude or a root file that is
 * not part of the web app; assertAllowedRel() refuses them all so widening
 * the walk later still cannot leak them into a shipped package.
 */
const FORBIDDEN_FILES = ['README.md', 'package.json', 'package-lock.json', '.gitignore'];
const FORBIDDEN_DIRS = [
  'test',
  'scripts',
  'android',
  'desktop',
  'dist',
  'node_modules',
  '.git',
  '.harness'
];

/**
 * Refuse the repository paths that are not part of the web app. This is the
 * second lock on the same door as the whitelist: listWebFiles() only ever
 * walks the whitelisted roots, and this throws on the known non-app paths —
 * the repo trees and the packaging files — so widening the walk later still
 * cannot leak them into a shipped wrapper. It also refuses `..` and empty
 * segments, and returns the normalized posix path.
 */
function assertAllowedRel(rel) {
  const normalized = String(rel).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) {
    throw new Error('refusing to copy an empty path');
  }
  const parts = normalized.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw new Error('refusing to copy the unsafe path: ' + rel);
    }
  }
  if (FORBIDDEN_FILES.indexOf(normalized) !== -1) {
    throw new Error('refusing to copy ' + normalized + ': it is not part of the web app');
  }
  if (FORBIDDEN_DIRS.indexOf(parts[0]) !== -1) {
    throw new Error('refusing to copy ' + normalized + ': it is not part of the web app');
  }
  return normalized;
}

/**
 * listWebFiles() -> [{rel, abs}]
 *
 * Every file the whitelist copies, as repo-relative posix paths, sorted. The
 * entry file comes first as a path, the four directory roots are walked
 * recursively, and nothing outside the whitelist can ever appear in the
 * result. `seen` breaks symlink cycles: the web sources are real files, but a
 * mistaken symlink must never hang the copy.
 */
function listWebFiles() {
  const files = [];

  const entryAbs = path.join(ROOT, WEB_ENTRY);
  if (!fs.existsSync(entryAbs)) {
    throw new Error('missing ' + WEB_ENTRY + ' — run this from the project root');
  }
  files.push({ rel: assertAllowedRel(WEB_ENTRY), abs: entryAbs });

  for (const dir of WEB_DIRS) {
    walkWebDir(dir, files, new Set());
  }

  files.sort(function byRel(a, b) {
    return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
  });
  return files;
}

/** Collect every regular file under the whitelist directory `relDir`. */
function walkWebDir(relDir, out, seen) {
  const absDir = path.join(ROOT, relDir);
  let stats;
  try {
    stats = fs.statSync(absDir);
  } catch (error) {
    stats = null;
  }
  if (!stats || !stats.isDirectory()) {
    throw new Error('missing web source directory: ' + relDir + ' — run this from the project root');
  }
  seen.add(dirKey(stats));
  const entries = fs.readdirSync(absDir).sort();
  for (const name of entries) {
    const rel = relDir + '/' + name;
    assertAllowedRel(rel);
    const abs = path.join(ROOT, rel);
    const entryStats = statWebSource(rel, abs);
    if (entryStats.isDirectory()) {
      if (!seen.has(dirKey(entryStats))) {
        walkWebDir(rel, out, seen);
      }
    } else if (entryStats.isFile()) {
      out.push({ rel: rel, abs: abs });
    } else {
      throw new Error('cannot copy ' + rel + ': not a regular file');
    }
  }
}

/**
 * statWebSource(rel, abs) -> stats
 *
 * Stats one whitelisted web source entry. A valid symlink is followed — a
 * link to a real file or directory copies like the thing it names — but a
 * dangling one is a hard error that says so instead of a bare ENOENT: the copy
 * must never quietly skip a source file (the app could reference it), and the
 * developer should not have to decode a stack trace to learn which one broke.
 */
function statWebSource(rel, abs) {
  const lstats = fs.lstatSync(abs);
  if (!lstats.isSymbolicLink()) {
    return lstats;
  }
  try {
    return fs.statSync(abs); // follows a link that resolves
  } catch (error) {
    throw new Error('cannot copy ' + rel + ': it is a dangling symlink');
  }
}

/**
 * A stable identity for a visited directory. The source walk still follows
 * symlinks, so this is what breaks a cycle there; the target walk never
 * follows one, and the set keeps it from descending twice into a directory
 * that is reachable through two paths.
 */
function dirKey(stats) {
  return stats.dev + ':' + stats.ino;
}

/**
 * listDirFiles(dir) -> [rel, ...]
 *
 * Every leaf entry under `dir` as posix paths relative to it, sorted; an
 * empty array when `dir` does not exist. Used to snapshot a target both
 * before cleaning it and when checking it, so extra and stale files are seen.
 * Entries are classified with lstat and never followed: a stale dangling
 * symlink is a leaf like any other — named by --check, removed by a sync —
 * instead of crashing the walk with ENOENT, and a symlink that points at a
 * directory is never descended into (it could lead anywhere, cycles
 * included).
 */
function listDirFiles(dir) {
  const targetDir = path.resolve(dir);
  if (!fs.existsSync(targetDir)) {
    return [];
  }
  if (!fs.statSync(targetDir).isDirectory()) {
    throw new Error('the sync target is not a directory: ' + targetDir);
  }
  const files = [];
  collectDirFiles(targetDir, '', files, new Set());
  files.sort();
  return files;
}

function collectDirFiles(absDir, relDir, out, seen) {
  const stats = fs.lstatSync(path.join(absDir, relDir)); // never follows links
  seen.add(dirKey(stats));
  const entries = fs.readdirSync(path.join(absDir, relDir)).sort();
  for (const name of entries) {
    const rel = relDir ? relDir + '/' + name : name;
    const abs = path.join(absDir, rel);
    const entryStats = fs.lstatSync(abs);
    if (entryStats.isDirectory()) {
      if (!seen.has(dirKey(entryStats))) {
        collectDirFiles(absDir, rel, out, seen);
      }
    } else {
      // Regular files, and everything else that is not a directory — symlinks
      // included, dangling or not. A generated copy holds regular files only,
      // so such an entry is stale: list it so it can be reported and removed,
      // but never follow it.
      out.push(rel);
    }
  }
}

/**
 * Repository trees a sync target must never sit inside or on top of. `dist`
 * and the two wrapper roots are build outputs, but `android` and `desktop`
 * also carry their own sources (gradle files, main.js, package.json), and
 * test/, scripts/ and the metadata trees are pure source — wiping any of them
 * with a mistaken `--out` would destroy committed work. The only targets
 * allowed inside the wrappers are their configured asset directories.
 */
const PROTECTED_DIRS = ['test', 'scripts', 'android', 'desktop', 'dist', 'node_modules', '.git', '.harness'];

/**
 * True when `parent` is `child` or one of its ancestors: `path.relative`
 * gives '' for an exact match and a path not starting with '..' when child
 * lives inside parent.
 */
function contains(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || rel.split(path.sep)[0] !== '..';
}

/** True for exactly the two configured generated-copy directories. */
function isConfiguredTargetDir(dir) {
  const resolved = path.resolve(dir);
  return TARGET_ORDER.some(function (name) {
    return path.join(ROOT, TARGETS[name].dir) === resolved;
  });
}

/**
 * assertSafeTargetDir(dir) -> resolved path.
 *
 * Sync removes the target directory before writing, so the target is checked
 * first. It must not be the project itself or an ancestor of it, must not
 * overlap the web sources, and must not sit inside (or on top of) any
 * protected repository tree unless it is one of the two configured target
 * directories. Everything else — a temporary directory outside the project,
 * which is what the tests (and only the tests) use --out for — is fine.
 */
function assertSafeTargetDir(dir) {
  const resolved = path.resolve(dir);
  if (contains(resolved, ROOT)) {
    throw new Error('refusing to sync into ' + resolved + ': it would overwrite the project itself');
  }
  for (const root of WEB_ROOTS) {
    const sourceAbs = path.join(ROOT, root);
    if (contains(resolved, sourceAbs) || contains(sourceAbs, resolved)) {
      throw new Error('refusing to sync into ' + resolved + ': it would overwrite the web source ' + root);
    }
  }
  if (!isConfiguredTargetDir(resolved)) {
    for (const protectedDir of PROTECTED_DIRS) {
      const protectedAbs = path.join(ROOT, protectedDir);
      if (contains(protectedAbs, resolved)) {
        throw new Error('refusing to sync into ' + resolved + ': it is inside ' + protectedDir + '/');
      }
      if (contains(resolved, protectedAbs)) {
        throw new Error('refusing to sync into ' + resolved + ': it would overwrite ' + protectedDir + '/');
      }
    }
  }
  return resolved;
}

/**
 * readTargetBytes(dir, rel) -> Buffer | null
 *
 * The current bytes of one file inside a target, or null when it is missing or
 * unreadable (a target snapshot must survive half-written or odd files
 * instead of throwing).
 */
function readTargetBytes(dir, rel) {
  try {
    return fs.readFileSync(path.join(dir, rel));
  } catch (error) {
    return null;
  }
}

/**
 * targetEntryIsRegularFile(dir, rel) -> boolean
 *
 * True when the target really holds a plain regular file at `rel`. The sync
 * only ever writes regular files, so a symlink (or anything else) sitting
 * where a copied file belongs is a difference even when the bytes behind it
 * happen to match — reading it would follow the link and could be fooled. The
 * lstat keeps a dangling link classifiable without following it.
 */
function targetEntryIsRegularFile(dir, rel) {
  try {
    return fs.lstatSync(path.join(dir, rel)).isFile();
  } catch (error) {
    return false;
  }
}

/**
 * syncTarget(dir) -> { targetDir, written, removed }
 *
 * Refreshes the generated copy at `dir` from the web sources:
 *
 *  1. snapshots the current target so the report can say what really changed;
 *  2. removes the whole directory (stale files never linger);
 *  3. writes every whitelisted file, byte for byte, creating subdirectories.
 *
 * `written` is [{rel, bytes, changed}] — `changed` is false when the previous
 * copy already held these exact bytes, which is what makes an immediate
 * second run visibly a no-op. `removed` lists the stale paths that were in
 * the target but not in the source.
 */
function syncTarget(dir) {
  const targetDir = assertSafeTargetDir(dir);

  const expected = listWebFiles();
  const expectedSet = new Set(expected.map((file) => file.rel));

  const before = new Map();
  for (const rel of listDirFiles(targetDir)) {
    before.set(rel, readTargetBytes(targetDir, rel));
  }

  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });

  const written = [];
  for (const file of expected) {
    const bytes = fs.readFileSync(file.abs);
    const dest = path.join(targetDir, file.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes);
    const previous = before.get(file.rel);
    written.push({
      rel: file.rel,
      bytes: bytes.length,
      changed: previous === null || previous === undefined || !previous.equals(bytes)
    });
  }

  const removed = [];
  for (const rel of before.keys()) {
    if (!expectedSet.has(rel)) {
      removed.push(rel);
    }
  }
  removed.sort();

  return { targetDir: targetDir, written: written, removed: removed };
}

/**
 * checkTarget(dir) -> { ok, differences, expected, actual }
 *
 * Byte-compares the generated copy at `dir` against the web sources without
 * writing anything. Every difference is named as `<kind>: <target>/<rel>`:
 * `missing` (in the sources, not in the copy), `differs` (the bytes do not
 * match, or the entry is not the regular file a copy is made of) or `extra`
 * (in the copy, not in the sources). `ok` is true only when there is no
 * difference at all.
 */
function checkTarget(dir) {
  const targetDir = path.resolve(dir);
  const expected = listWebFiles();
  const expectedSet = new Set(expected.map((file) => file.rel));
  const actual = listDirFiles(targetDir);
  const actualSet = new Set(actual);
  const differences = [];

  for (const file of expected) {
    if (!actualSet.has(file.rel)) {
      differences.push('missing: ' + displayPath(path.join(targetDir, file.rel)));
      continue;
    }
    if (!targetEntryIsRegularFile(targetDir, file.rel)) {
      differences.push(
        'differs: ' + displayPath(path.join(targetDir, file.rel)) + ' (not a regular file — the copy is made of plain files)'
      );
      continue;
    }
    const targetBytes = readTargetBytes(targetDir, file.rel);
    const sourceBytes = fs.readFileSync(file.abs);
    if (targetBytes === null || !targetBytes.equals(sourceBytes)) {
      differences.push('differs: ' + displayPath(path.join(targetDir, file.rel)));
    }
  }

  for (const rel of actual) {
    if (!expectedSet.has(rel)) {
      differences.push('extra: ' + displayPath(path.join(targetDir, rel)));
    }
  }

  return {
    ok: differences.length === 0,
    differences: differences,
    expected: expected.length,
    actual: actual.length
  };
}

function usage() {
  return [
    'Usage: node scripts/sync-web.js <android|desktop|all> [--check] [--out DIR] [--help]',
    '',
    'Copies the web player (index.html plus the whole css/, design/, fonts/',
    'and js/ trees) into a wrapper target. This is the ONE copy step: the',
    'wrappers load these generated copies, never the web sources themselves.',
    '',
    'Targets:',
    '  android    ' + TARGETS.android.dir + '  (served by the WebView at ' + TARGETS.android.origin + ')',
    '  desktop    ' + TARGETS.desktop.dir + '  (loaded by Electron from musicplayer://local/)',
    '  all        both targets',
    '',
    'Options:',
    '  --check    compare the target byte-for-byte (extra files included) and',
    '             exit 0 in sync or 1 naming the difference, without writing',
    '  --out DIR  copy into DIR instead of the target directory (one target)',
    '  --help, -h show this help'
  ].join('\n');
}

/**
 * parseOutDirValue(value) -> resolved directory path
 *
 * The directory after `--out` (or inside `--out=`). An empty value is a
 * missing directory, and so is one that looks like an option: `--out --check
 * desktop` must be a usage error, never a copy into a directory literally
 * named "--check" that silently swallows the flag after the forgotten name.
 */
function parseOutDirValue(value) {
  const text = value === undefined || value === null ? '' : String(value);
  if (!text) {
    throw new Error('--out needs a directory');
  }
  if (text.charAt(0) === '-') {
    throw new Error('--out needs a directory: "' + text + '" looks like an option, not a directory');
  }
  return path.resolve(text);
}

/**
 * parseArgs(argv) -> { target, check, outDir, help }
 * Throws on anything unrecognised so a typo can never copy somewhere odd.
 */
function parseArgs(argv) {
  const options = { target: null, check: false, outDir: null, help: false };
  const args = Array.isArray(argv) ? argv : [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--check') {
      options.check = true;
    } else if (arg === '--out') {
      index += 1;
      options.outDir = parseOutDirValue(args[index]);
    } else if (arg.indexOf('--out=') === 0) {
      options.outDir = parseOutDirValue(arg.slice('--out='.length));
    } else if (KNOWN_TARGETS.indexOf(arg) !== -1) {
      if (options.target !== null) {
        throw new Error('give only one target: ' + options.target + ' and ' + arg);
      }
      options.target = arg;
    } else {
      throw new Error('unknown argument: ' + arg);
    }
  }

  if (options.help) {
    return options; // --help works without a target
  }
  if (options.target === null) {
    throw new Error('name a target: android, desktop or all');
  }
  if (options.outDir !== null && options.target === 'all') {
    throw new Error('--out redirects one target: run it once per target instead of using "all"');
  }
  return options;
}

/** The targets a parsed option set applies to, in a stable order. */
function selectedTargets(options) {
  return options.target === 'all' ? TARGET_ORDER.slice() : [options.target];
}

/** Where a target's generated copy goes for this run. */
function resolveTargetDir(options, targetName) {
  const target = TARGETS[targetName];
  if (!target) {
    throw new Error('unknown target: ' + targetName);
  }
  if (options.outDir !== null) {
    return options.outDir;
  }
  return path.join(ROOT, target.dir);
}

const shownPath = (p) => p.split(path.sep).join('/');

function displayPath(target) {
  const relative = path.relative(ROOT, target);
  return shownPath(relative && relative.split(path.sep).indexOf('..') === -1 ? relative : target);
}

/** Report one synced target: what changed, and what was stale. */
function printSyncResult(result, origin) {
  for (const entry of result.written) {
    console.log(
      (entry.changed ? 'updated   ' : 'unchanged ') +
        displayPath(path.join(result.targetDir, entry.rel)) +
        '  (' +
        entry.bytes +
        ' bytes)'
    );
  }
  const stale = result.removed.length
    ? ' (removed ' + result.removed.length + ' stale file' + (result.removed.length === 1 ? '' : 's') + ')'
    : '';
  const served = origin ? ' — served at ' + origin : '';
  console.log('');
  console.log(
    result.written.length +
      ' files in ' +
      displayPath(result.targetDir) +
      stale +
      served +
      ' — generated copy, never edit it by hand'
  );
}

/** main(argv) -> exit code (0 ok, 1 usage/IO/verification error). */
function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(error.message);
    console.error('');
    console.error(usage());
    return 1;
  }

  if (options.help) {
    console.log(usage());
    return 0;
  }

  const targets = selectedTargets(options);

  if (options.check) {
    let failed = false;
    for (const targetName of targets) {
      const targetDir = resolveTargetDir(options, targetName);
      let result;
      try {
        result = checkTarget(targetDir);
      } catch (error) {
        console.error('Could not check ' + displayPath(targetDir) + ': ' + (error && error.message));
        failed = true;
        continue;
      }
      if (result.ok) {
        console.log(
          'in sync   ' + displayPath(targetDir) + '  (' + result.expected + ' files match the web sources)'
        );
      } else {
        failed = true;
        console.error('NOT IN SYNC  ' + displayPath(targetDir) + '  (' + result.differences.length + ' difference' + (result.differences.length === 1 ? '' : 's') + ')');
        for (const difference of result.differences) {
          console.error('  ' + difference);
        }
        console.error('');
        console.error('Run `node scripts/sync-web.js ' + targetName + '` to refresh it.');
      }
    }
    return failed ? 1 : 0;
  }

  for (const targetName of targets) {
    const targetDir = resolveTargetDir(options, targetName);
    let result;
    try {
      result = syncTarget(targetDir);
    } catch (error) {
      console.error('Could not sync ' + displayPath(targetDir) + ': ' + (error && error.message));
      return 1;
    }
    printSyncResult(result, TARGETS[targetName].origin);
  }
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  ROOT,
  WEB_ENTRY,
  WEB_DIRS,
  WEB_ROOTS,
  TARGETS,
  TARGET_ORDER,
  KNOWN_TARGETS,
  PROTECTED_DIRS,
  FORBIDDEN_FILES,
  FORBIDDEN_DIRS,
  assertAllowedRel,
  assertSafeTargetDir,
  listWebFiles,
  listDirFiles,
  readTargetBytes,
  targetEntryIsRegularFile,
  syncTarget,
  checkTarget,
  parseArgs,
  parseOutDirValue,
  selectedTargets,
  resolveTargetDir,
  usage,
  main
};
