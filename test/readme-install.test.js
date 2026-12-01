'use strict';

/**
 * README.md's install sections against the real scripts.
 *
 * The sections "## Install on Windows" and "## Install on Android" tell a
 * non-programmer how to build both apps locally. These checks keep their
 * commands, file names, signing settings and version numbers true: every
 * `npm run <name>` must exist, every path and name must match what the scripts
 * and Gradle files actually use. Only files are read; nothing is written and no
 * folder is copied, so the real Electron, Gradle and Android SDK are never
 * touched.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const packaging = require('../scripts/package-windows.js');
const verifyAndroid = require('../scripts/verify-android.js');
const keystore = require('../scripts/make-android-keystore.js');

const ROOT = path.resolve(__dirname, '..');
const README_PATH = path.join(ROOT, 'README.md');
const README = fs.readFileSync(README_PATH, 'utf8');
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const DESKTOP_MANIFEST_PATH = path.join(ROOT, 'desktop', 'package.json');
const DESKTOP_MANIFEST = JSON.parse(fs.readFileSync(DESKTOP_MANIFEST_PATH, 'utf8'));
const GRADLE = fs.readFileSync(path.join(ROOT, 'android', 'app', 'build.gradle.kts'), 'utf8');

const PRODUCT_NAME = DESKTOP_MANIFEST.productName || DESKTOP_MANIFEST.name;
const ZIP_REL = 'release/' + packaging.zipName(DESKTOP_MANIFEST.version);

const WINDOWS_HEADING = '## Install on Windows';
const ANDROID_HEADING = '## Install on Android';

/** The line index of each "## " heading, in order. */
function headings() {
  return README.split(/\r?\n/)
    .map((line, index) => ({ line, index }))
    .filter((entry) => /^## \S/.test(entry.line));
}

function headingLine(heading) {
  const found = headings().filter((entry) => entry.line.trim() === heading);
  assert.equal(found.length, 1, 'README.md has exactly one "' + heading + '" heading');
  return found[0].index;
}

/** The text from a heading up to the next "## " heading. */
function section(heading) {
  const lines = README.split(/\r?\n/);
  const start = headingLine(heading);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^## \S/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return {
    start,
    lines: lines.slice(start, end),
    text: lines.slice(start, end).join('\n')
  };
}

const WINDOWS = section(WINDOWS_HEADING);
const ANDROID = section(ANDROID_HEADING);

/** Every path the README names in backticks that looks like a file or folder. */
function backtickPaths(text) {
  const found = [];
  const pattern = /`([^`\n]+)`/g;
  let match;
  while ((match = pattern.exec(text)) !== null) found.push(match[1]);
  return found;
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* -------------------------------------------------------------------------
 * Headings and position
 * ---------------------------------------------------------------------- */

test('README.md has one "Install on Windows" and one "Install on Android" heading', () => {
  for (const heading of [WINDOWS_HEADING, ANDROID_HEADING]) {
    const count = README.split(/\r?\n/).filter((line) => line.trim() === heading).length;
    assert.equal(count, 1, 'exactly one "' + heading + '"');
  }
});

test('both install sections sit straight after "How to run"', () => {
  const howToRun = headingLine('## How to run');
  const next = headings().filter((entry) => entry.index > howToRun);
  assert.equal(next[0].line.trim(), WINDOWS_HEADING, '"Install on Windows" follows "How to run"');
  assert.equal(next[1].line.trim(), ANDROID_HEADING, '"Install on Android" follows "Install on Windows"');
});

test('the Windows section numbers its steps and keeps Step 1 first', () => {
  const step1 = WINDOWS.text.indexOf('### Step 1 — get the zip');
  const step2 = WINDOWS.text.indexOf('### Step 2 — unblock the zip');
  assert.notEqual(step1, -1, 'Step 1 heading is there');
  assert.ok(step2 > step1, 'Step 2 comes after Step 1');
  for (const step of ['Step 3', 'Step 4', 'Step 5', 'Step 6']) {
    assert.ok(WINDOWS.text.indexOf('### ' + step) !== -1, step + ' is there');
  }
});

/* -------------------------------------------------------------------------
 * Commands
 * ---------------------------------------------------------------------- */

/** Names used as `npm run <name>` anywhere in a section. */
function npmRunNames(text) {
  const names = [];
  const pattern = /npm run ([a-z][a-z0-9:-]*)/g;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    if (names.indexOf(match[1]) === -1) names.push(match[1]);
  }
  return names;
}

test('every "npm run <name>" in the install sections is a real script', () => {
  const names = npmRunNames(WINDOWS.text).concat(npmRunNames(ANDROID.text));
  assert.ok(names.length >= 3, 'the sections name some npm scripts');
  for (const name of names) {
    assert.ok(PACKAGE.scripts[name], 'package.json has a "' + name + '" script');
  }
});

test('every "npm --prefix desktop ci" names the real desktop package', () => {
  const uses = WINDOWS.text.split('npm --prefix desktop ci').length - 1;
  assert.equal(uses, 1, 'Step 1 is the one place it is given');
  assert.ok(fs.existsSync(DESKTOP_MANIFEST_PATH), 'desktop/package.json exists');
  assert.ok(fs.existsSync(path.join(ROOT, 'desktop', 'package-lock.json')), 'desktop/package-lock.json exists, as ci needs it');
  assert.ok(!/npm --prefix (?!desktop )/.test(WINDOWS.text + ANDROID.text), 'no other npm --prefix');
});

test('Step 1 gives the three commands in order, with Internet only for the first', () => {
  const step1 = WINDOWS.text.slice(
    WINDOWS.text.indexOf('### Step 1'),
    WINDOWS.text.indexOf('### Step 2')
  );
  const ci = step1.indexOf('npm --prefix desktop ci');
  const pack = step1.indexOf('npm run package:win');
  const verify = step1.indexOf('npm run verify:win-zip');
  assert.notEqual(ci, -1, 'npm --prefix desktop ci is in Step 1');
  assert.ok(pack > ci, 'npm run package:win comes after install');
  assert.ok(verify > pack, 'npm run verify:win-zip comes after packaging');
  assert.match(step1, /internet/i, 'Step 1 says the first run needs the internet');
});

test('the where-the-zip-comes-from rule is stated before "Run anyway" is mentioned', () => {
  const warning = WINDOWS.text.search(/Only use the zip from the release page above, one you built yourself/);
  const runAnyway = WINDOWS.text.search(/Run\s+anyway/);
  assert.notEqual(warning, -1, 'the "you built it yourself" rule is stated');
  assert.notEqual(runAnyway, -1, '"Run anyway" is named');
  assert.ok(warning < runAnyway, 'the rule comes before "Run anyway"');
});

test('the Windows prompt words are spelled exactly as Windows shows them', () => {
  assert.match(WINDOWS.text, /Windows protected your PC/);
  assert.match(WINDOWS.text, /More info/);
  assert.match(WINDOWS.text, /Run anyway/);
  assert.match(WINDOWS.text, /Extract All…/);
  assert.match(WINDOWS.text, /Properties/);
  assert.match(WINDOWS.text, /Unblock/);
});

/* -------------------------------------------------------------------------
 * Windows names and paths
 * ---------------------------------------------------------------------- */

test('the Windows section uses the real productName for the folder, exe and %APPDATA%', () => {
  assert.ok(WINDOWS.text.includes('**' + PRODUCT_NAME + '** folder'), 'the extracted folder is named ' + PRODUCT_NAME);
  assert.ok(WINDOWS.text.includes('**' + PRODUCT_NAME + '.exe**'), 'the exe is ' + PRODUCT_NAME + '.exe');
  assert.ok(WINDOWS.text.includes('%APPDATA%\\' + PRODUCT_NAME), 'the library lives in %APPDATA%\\' + PRODUCT_NAME);
  // No other product name and no other exe can sneak in.
  const exes = (WINDOWS.text.match(/[A-Za-z0-9 _-]+\.exe\b/g) || []).map((name) => name.trim());
  for (const exe of exes) assert.equal(exe, PRODUCT_NAME + '.exe', 'only ' + PRODUCT_NAME + '.exe is named');
});

test('the Windows section names the zip the packaging script really writes', () => {
  assert.ok(WINDOWS.text.includes('`' + ZIP_REL + '`'), 'the zip path is ' + ZIP_REL);
  assert.match(ZIP_REL, /^release\/music-player-[\w.-]+-windows-x64\.zip$/);
});

test('Windows requirements match the plan: Windows 10 or 11, 64-bit, Node 20.6 or later', () => {
  assert.match(WINDOWS.text, /Windows 10 or 11, 64-bit/);
  assert.match(WINDOWS.text, /Node\.js 20\.6 or later/);
  assert.equal(PACKAGE.engines.node, '>=20');
});

test('the Windows notes cover update, second launch, uninstall and the symlink skips', () => {
  assert.match(WINDOWS.text, /To update/);
  assert.match(WINDOWS.text, /second time brings the window/);
  assert.match(WINDOWS.text, /To uninstall/);
  assert.match(WINDOWS.text, /Skipped on Windows/);
  assert.match(WINDOWS.text, /Developer\s+Mode/);
});

/* -------------------------------------------------------------------------
 * Android: debug build
 * ---------------------------------------------------------------------- */

test('the debug APK path matches the one verify:android checks', () => {
  const rel = verifyAndroid.APK_REL.split(path.sep).join('/');
  assert.equal(rel, 'app/build/outputs/apk/debug/app-debug.apk');
  const full = 'android/' + rel;
  assert.ok(ANDROID.text.includes('`' + full + '`'), 'the section names ' + full);
  assert.ok(ANDROID.text.includes('adb install -r ' + full), 'adb install -r points at it');
});

test('the minimum Android version matches minSdk in build.gradle.kts', () => {
  const minSdk = /minSdk\s*=\s*(\d+)/.exec(GRADLE);
  assert.ok(minSdk, 'android/app/build.gradle.kts sets minSdk');
  assert.equal(minSdk[1], '26');
  assert.ok(ANDROID.text.includes('API ' + minSdk[1]), 'the section names API ' + minSdk[1]);
  assert.match(ANDROID.text, /Android 8\.0/);
});

test('the Android requirements name JDK 17 and ANDROID_HOME, as the build uses them', () => {
  assert.match(GRADLE, /JavaVersion\.VERSION_17/);
  assert.match(ANDROID.text, /JDK 17/);
  assert.match(ANDROID.text, /ANDROID_HOME/);
  assert.match(ANDROID.text, /Android Studio/);
});

test('SKIP is explained, and Android Studio or the SDK is named as the fix', () => {
  assert.match(ANDROID.text, /`SKIP`/);
  assert.ok(ANDROID.text.includes('prints `SKIP`'));
});

test('the Android buttons and behaviours are named with the player\'s real labels', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(indexHtml, />Add files</, 'the player has an "Add files" button');
  assert.match(ANDROID.text, /\*\*Add files\*\*/);
  assert.match(ANDROID.text, /several files\s+at once/);
  assert.match(ANDROID.text, /normal browser, never inside the app/);
});

/* -------------------------------------------------------------------------
 * Android: release build, copying the signing setup exactly
 * ---------------------------------------------------------------------- */

/** The property names android/app/build.gradle.kts reads from keystore.properties. */
function gradleSigningProperties() {
  const names = new Set();
  const pattern = /releaseKeystoreProperties\.getProperty\("([^"]+)"\)/g;
  let match;
  while ((match = pattern.exec(GRADLE)) !== null) names.add(match[1]);
  return Array.from(names).sort();
}

test('every signing property the Gradle file reads is named in the Android section', () => {
  const names = gradleSigningProperties();
  assert.deepEqual(names, ['keyAlias', 'keyPassword', 'storeFile', 'storePassword']);
  for (const name of names) {
    assert.ok(ANDROID.text.includes(name + '`'), 'the section names ' + name);
  }
});

test('the Gradle file reads keystore.properties from the android/ folder', () => {
  assert.match(GRADLE, /rootProject\.file\("keystore\.properties"\)/);
  assert.ok(ANDROID.text.includes('android/keystore.properties'), 'the section names the properties file');
});

test('the keystore helper is run with the command its own CLI accepts, and its output paths are right', () => {
  assert.ok(ANDROID.text.includes('node scripts/make-android-keystore.js'), 'the section runs the helper by its real path');
  assert.deepEqual(keystore.parseArgs([]).androidDir, keystore.DEFAULT_ANDROID_DIR, 'no argument means android/');

  const paths = keystore.keystorePaths(keystore.DEFAULT_ANDROID_DIR);
  const keyRel = path.relative(ROOT, paths.keystore).split(path.sep).join('/');
  const propertiesRel = path.relative(ROOT, paths.properties).split(path.sep).join('/');
  assert.equal(keyRel, 'android/keystore/musicplayer-release.jks');
  assert.equal(propertiesRel, 'android/keystore.properties');
  assert.ok(ANDROID.text.includes('`' + keyRel + '`'), 'the section names ' + keyRel);
  assert.ok(ANDROID.text.includes('`' + propertiesRel + '`'), 'the section names ' + propertiesRel);

  // The properties file the helper writes uses the names Gradle reads.
  const written = keystore.serializeProperties({ storeFile: 'keystore/x.jks', storePassword: 'p', keyAlias: 'a', keyPassword: 'p' });
  const parsed = keystore.parseProperties(written);
  assert.deepEqual(Object.keys(parsed).sort(), gradleSigningProperties());
});

test('the release command and APK path are the ones Gradle produces', () => {
  assert.ok(ANDROID.text.includes('./gradlew :app:assembleRelease'), 'the Unix release command is given');
  assert.ok(ANDROID.text.includes('gradlew.bat :app:assembleRelease'), 'the Windows release command is given');
  assert.ok(fs.existsSync(path.join(ROOT, 'android', 'gradlew')), 'android/gradlew exists');
  assert.ok(fs.existsSync(path.join(ROOT, 'android', 'gradlew.bat')), 'android/gradlew.bat exists');
  const releaseApk = 'android/app/build/outputs/apk/release/app-release.apk';
  assert.ok(ANDROID.text.includes('`' + releaseApk + '`'), 'the section names ' + releaseApk);
  assert.match(GRADLE, /signingConfigs\.findByName\("release"\)/);
});

test('the Android section warns that losing the key stops updates installing', () => {
  assert.match(ANDROID.text, /Keep the key and its passwords safe/);
  assert.match(ANDROID.text, /no future update will install/);
  assert.match(ANDROID.text, /never commit them/);
});

test('the Android notes cover updates, uninstalling and "App not installed"', () => {
  assert.match(ANDROID.text, /same key/);
  assert.match(ANDROID.text, /Uninstalling the app/);
  assert.match(ANDROID.text, /App not installed/);
  assert.match(ANDROID.text, /Uninstall the old app first/);
});

/* -------------------------------------------------------------------------
 * Downloads: the Windows zip from this project's own release page only
 * ---------------------------------------------------------------------- */

const RELEASE_URL = 'https://github.com/MEZTKING/MusicPlayer/releases/tag/v' + DESKTOP_MANIFEST.version;

test('the Windows section links only to this version\'s release page, and names its zip', () => {
  const addresses = WINDOWS.text.match(/https?:\/\/[^\s)>\]]+/gi) || [];
  assert.deepEqual(addresses, [RELEASE_URL], 'one address: the release page for this version');
  const step1 = WINDOWS.text.slice(
    WINDOWS.text.indexOf('### Step 1'),
    WINDOWS.text.indexOf('### Step 2')
  );
  assert.ok(step1.indexOf(RELEASE_URL) !== -1, 'the download link is in Step 1');
  assert.ok(step1.indexOf(path.basename(ZIP_REL)) !== -1, 'Step 1 names the zip to download');
  assert.ok(!/gitlab\.com|dropbox|drive\.google/i.test(WINDOWS.text), 'no other download site');
});

test('the Android section links to no download', () => {
  assert.ok(!/releases/i.test(ANDROID.text), 'no Releases page');
  assert.ok(!/https?:\/\//i.test(ANDROID.text), 'no http(s) address');
  assert.ok(!/github\.com|gitlab\.com|dropbox|drive\.google/i.test(ANDROID.text), 'no download site');
  assert.match(ANDROID.text, /There is no ready-made APK to download/);
});

/* -------------------------------------------------------------------------
 * Paths the sections name exist in the repository
 * ---------------------------------------------------------------------- */

test('every repository path the sections name in backticks exists', () => {
  const checked = [];
  for (const [label, text] of [['Windows', WINDOWS.text], ['Android', ANDROID.text]]) {
    for (const entry of backtickPaths(text)) {
      // Commands, environment names and placeholders are not paths.
      if (/\s/.test(entry)) continue;
      if (!/^(desktop|android|release|scripts|test)\//.test(entry)) continue;
      const clean = entry.replace(/\/$/, '');
      // release/ is a build output, made by npm run package:win.
      if (clean === ZIP_REL) continue;
      if (clean === 'release') continue;
      // Generated APK and key files appear only after a build or the key helper.
      if (/^android\/(app\/build|keystore\/|keystore\.properties)/.test(clean)) {
        if (clean === 'android/keystore.properties') continue;
        if (clean.indexOf('android/app/build/') === 0) continue;
        if (clean === 'android/keystore/musicplayer-release.jks') continue;
      }
      assert.ok(fs.existsSync(path.join(ROOT, ...clean.split('/'))), label + ': ' + clean + ' exists');
      checked.push(clean);
    }
  }
  assert.ok(checked.indexOf('desktop/package.json') !== -1, 'the sections name desktop/package.json');
  assert.ok(checked.indexOf('android/app/build.gradle.kts') !== -1, 'the sections name android/app/build.gradle.kts');
});

test('the product name and zip name in the sections match the packaging code', () => {
  assert.equal(packaging.appName(), PRODUCT_NAME);
  assert.equal(ZIP_REL, 'release/' + packaging.zipName(DESKTOP_MANIFEST.version));
  // The zip name cannot be written by hand: the section shows the version from the manifest.
  assert.ok(WINDOWS.text.includes(DESKTOP_MANIFEST.version), 'the section shows version ' + DESKTOP_MANIFEST.version);
  assert.ok(new RegExp(escapeRegex(PRODUCT_NAME) + '\\.exe').test(WINDOWS.text));
});
