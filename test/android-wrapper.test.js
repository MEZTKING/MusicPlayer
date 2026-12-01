'use strict';

/**
 * The Android shell's checks that run on any machine. The real Kotlin tests
 * (android/app/src/test/.../UrlPolicyTest.kt) run only where the Android SDK
 * is installed, through npm run verify:android; these text checks sit beside
 * them and never replace them. Synced copies go into fresh os.tmpdir()
 * folders that are removed afterwards. Nothing here runs Gradle.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const syncWeb = require('../scripts/sync-web.js');
const verifyAndroid = require('../scripts/verify-android.js');

const ROOT = path.resolve(__dirname, '..');
const ANDROID = path.join(ROOT, 'android');
const APP = path.join(ANDROID, 'app');
const KOTLIN_DIR = path.join(APP, 'src', 'main', 'java', 'com', 'roundtable', 'musicplayer');
const MAIN_ACTIVITY = fs.readFileSync(path.join(KOTLIN_DIR, 'MainActivity.kt'), 'utf8');
const URL_POLICY = fs.readFileSync(path.join(KOTLIN_DIR, 'UrlPolicy.kt'), 'utf8');
const URL_POLICY_TEST_PATH = path.join(APP, 'src', 'test', 'java', 'com', 'roundtable', 'musicplayer', 'UrlPolicyTest.kt');
const MANIFEST = fs.readFileSync(path.join(APP, 'src', 'main', 'AndroidManifest.xml'), 'utf8');
const GRADLE = fs.readFileSync(path.join(APP, 'build.gradle.kts'), 'utf8');
const VERIFY_SCRIPT = path.join(ROOT, 'scripts', 'verify-android.js');

const NO_SDK_TEXT =
  'Android SDK not found: the Android build and its unit tests were not run. ' +
  'Install Android Studio or set ANDROID_HOME, then run npm run verify:android again.';

const cleanups = [];
test.afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()();
});

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Kotlin source with comments and string contents blanked, so checks read only code. */
function codeOnly(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, (m) => m.replace(/./g, ' '));
}

/** The body of `fun name(...)`: the braces' contents, or the expression after '='. */
function functionBody(source, name) {
  const code = codeOnly(source);
  const start = code.search(new RegExp('fun\\s+' + name + '\\s*\\('));
  assert.notEqual(start, -1, 'fun ' + name + ' exists');
  let index = code.indexOf('(', start);
  let depth = 0;
  for (; index < code.length; index += 1) {
    if (code[index] === '(') depth += 1;
    if (code[index] === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  for (index += 1; index < code.length; index += 1) {
    if (code[index] === '{' || code[index] === '=') break;
  }
  if (code[index] === '=') {
    // Expression body: up to the next blank line or the next declaration.
    const rest = code.slice(index + 1);
    const end = rest.search(/\n\s*\n|\n\s*(override\s+|private\s+)?fun\s/);
    return rest.slice(0, end === -1 ? rest.length : end);
  }
  depth = 0;
  const open = index;
  for (; index < code.length; index += 1) {
    if (code[index] === '{') depth += 1;
    if (code[index] === '}') {
      depth -= 1;
      if (depth === 0) return code.slice(open + 1, index);
    }
  }
  throw new Error('unbalanced braces in fun ' + name);
}

function webAppUrl() {
  const match = /const\s+val\s+WEB_APP_URL\s*=\s*"([^"]+)"/.exec(MAIN_ACTIVITY);
  assert.ok(match, 'MainActivity declares WEB_APP_URL');
  return match[1];
}

function envWithoutSdk() {
  const env = Object.assign({}, process.env);
  delete env.ANDROID_HOME;
  delete env.ANDROID_SDK_ROOT;
  return env;
}

// --- app id and manifest --------------------------------------------------

test('the Android app id is com.roundtable.musicplayer and JUnit 4.13.2 is a test dependency', () => {
  assert.match(GRADLE, /applicationId\s*=\s*"com\.roundtable\.musicplayer"/);
  assert.match(GRADLE, /namespace\s*=\s*"com\.roundtable\.musicplayer"/);
  assert.match(GRADLE, /testImplementation\("junit:junit:4\.13\.2"\)/);
  assert.match(MAIN_ACTIVITY, /^package com\.roundtable\.musicplayer$/m);
  assert.match(URL_POLICY, /^package com\.roundtable\.musicplayer$/m);
});

test('MainActivity is exported with the MAIN action and LAUNCHER category', () => {
  const activity = /<activity\b([^>]*)>([\s\S]*?)<\/activity>/.exec(MANIFEST);
  assert.ok(activity, 'the manifest has an activity');
  assert.match(activity[1], /android:name="\.MainActivity"/);
  assert.match(activity[1], /android:exported="true"/);
  const filter = /<intent-filter>([\s\S]*?)<\/intent-filter>/.exec(activity[2]);
  assert.ok(filter, 'the activity has an intent filter');
  assert.match(filter[1], /<action android:name="android\.intent\.action\.MAIN"\s*\/>/);
  assert.match(filter[1], /<category android:name="android\.intent\.category\.LAUNCHER"\s*\/>/);
});

test('the app declares no INTERNET permission, because nothing loads a remote address', () => {
  // The plan: INTERNET is removed while nothing loads a remote address. The
  // bundled page comes from this APK's assets (the asset loader answers every
  // request, with a 404 for a missing file) and an outside https: link is
  // handed to the browser through an ACTION_VIEW intent, so this app never
  // needs network access itself.
  assert.doesNotMatch(MANIFEST, /android\.permission\.INTERNET/, 'the manifest never declares INTERNET');
  const declared = MANIFEST.match(/<uses-permission\b[^>]*>/g) || [];
  for (const permission of declared) {
    assert.doesNotMatch(permission, /\bINTERNET\b/, 'a uses-permission entry does not smuggle in INTERNET');
  }

  // Why it is safe: the asset loader is the only thing serving requests, and
  // the one address the WebView loads is the bundled origin, not a website.
  assert.match(functionBody(MAIN_ACTIVITY, 'buildWebView'), /shouldInterceptRequest\([\s\S]*?assetLoader\.shouldInterceptRequest\(request\.url\)/,
    'every request is answered by the asset loader');
  assert.match(codeOnly(MAIN_ACTIVITY), /webView\.loadUrl\(WEB_APP_URL\)/, 'the only page loaded is the bundled one');
  assert.equal(webAppUrl(), syncWeb.TARGETS.android.origin + 'index.html', 'that page is the synced copy in appassets');

  // An outside link goes to another app, so this one is not the loader of it.
  const follow = functionBody(MAIN_ACTIVITY, 'followLinkPolicy');
  assert.match(follow, /UrlPolicy\.Decision\.OPEN_EXTERNAL -> \{\s*openInBrowser\(url\)\s*true\s*\}/);
  assert.match(functionBody(MAIN_ACTIVITY, 'openInBrowser'), /Intent\(Intent\.ACTION_VIEW, Uri\.parse\(url\)\)/);
});

// --- WebView settings -----------------------------------------------------

test('JavaScript and DOM storage are enabled in the WebView and mixed content is never allowed', () => {
  const build = functionBody(MAIN_ACTIVITY, 'buildWebView');
  assert.match(build, /\.settings\.javaScriptEnabled\s*=\s*true/);
  assert.match(build, /\.settings\.domStorageEnabled\s*=\s*true/);
  assert.match(build, /\.settings\.mixedContentMode\s*=\s*WebSettings\.MIXED_CONTENT_NEVER_ALLOW/);
  const code = codeOnly(MAIN_ACTIVITY);
  assert.doesNotMatch(code, /javaScriptEnabled\s*=\s*false/);
  assert.doesNotMatch(code, /domStorageEnabled\s*=\s*false/);
  assert.doesNotMatch(code, /MIXED_CONTENT_ALWAYS_ALLOW|MIXED_CONTENT_COMPATIBILITY_MODE/);
  assert.match(code, /webView\.loadUrl\(WEB_APP_URL\)/, 'the page loaded is the bundled one');
});

// --- file picker ----------------------------------------------------------

test('MainActivity sets a WebChromeClient whose onShowFileChooser answers its callback on pick, cancel and failure', () => {
  const build = functionBody(MAIN_ACTIVITY, 'buildWebView');
  assert.match(build, /webChromeClient\s*=\s*object\s*:\s*WebChromeClient\(\)/);
  assert.match(build, /override fun onShowFileChooser\([\s\S]*?\)\s*:\s*Boolean\s*=\s*openSystemPicker\(callback, params\)/);

  // The one place a stored callback is answered, then forgotten.
  const resolve = functionBody(MAIN_ACTIVITY, 'resolvePendingFileChooser');
  assert.match(resolve, /pendingFileChooser\s*=\s*null/);
  assert.match(resolve, /callback\?\.onReceiveValue\(uris\)/);

  const open = functionBody(MAIN_ACTIVITY, 'openSystemPicker');
  // A request still waiting is answered first.
  const firstCancel = open.indexOf('resolvePendingFileChooser(null)');
  assert.ok(firstCancel !== -1 && firstCancel < open.indexOf('createIntent()'), 'an older callback is cancelled first');
  assert.ok(open.indexOf('pendingFileChooser = callback') < open.indexOf('createIntent()'),
    'the callback is stored before anything can fail, so every failure can answer it');
  assert.match(open, /params\.createIntent\(\)/);
  assert.match(open, /params\.mode\s*==\s*WebChromeClient\.FileChooserParams\.MODE_OPEN_MULTIPLE/);
  assert.match(open, /putExtra\(Intent\.EXTRA_ALLOW_MULTIPLE, true\)/);
  assert.match(open, /fileChooserLauncher\.launch\(picker\)/);
  assert.match(open, /catch \(error: ActivityNotFoundException\)\s*\{\s*noPickerFound\(error\)/);
  assert.match(open, /catch \(error: Exception\)\s*\{\s*noPickerFound\(error\)/);
  assert.match(open, /return true\s*$/, 'the WebView always waits for our answer');

  // Failure: answered with null and a toast.
  const failure = functionBody(MAIN_ACTIVITY, 'noPickerFound');
  assert.match(failure, /resolvePendingFileChooser\(null\)/);
  assert.match(failure, /Toast\.makeText\(this, NO_PICKER_MESSAGE/);
  assert.match(MAIN_ACTIVITY, /NO_PICKER_MESSAGE = "No file picker found on this phone\."/);

  // Pick and cancel: the launcher result always reaches the callback.
  assert.match(MAIN_ACTIVITY, /registerForActivityResult\(ActivityResultContracts\.StartActivityForResult\(\)\)\s*\{\s*result ->\s*onPickerResult\(result\.resultCode, result\.data\)/);
  const result = functionBody(MAIN_ACTIVITY, 'onPickerResult');
  assert.match(result, /resultCode == Activity\.RESULT_OK\) pickedUris\(data\) else null/, 'cancel passes null');
  assert.match(result, /catch \(error: Exception\)[\s\S]*null/, 'an unreadable result passes null');
  assert.match(result, /resolvePendingFileChooser\(picked\)\s*$/, 'the callback is answered after every result');

  const picked = functionBody(MAIN_ACTIVITY, 'pickedUris');
  assert.match(picked, /data\.clipData/);
  assert.match(picked, /for \(index in 0 until clip\.itemCount\)/, 'every Uri of a multi-pick');
  assert.match(picked, /data\.data\?\.let/, 'a single pick');

  // A destroyed activity never leaves the page waiting.
  assert.match(functionBody(MAIN_ACTIVITY, 'onDestroy'), /resolvePendingFileChooser\(null\)/);

  // No other code completes or drops the callback behind the helper's back.
  const code = codeOnly(MAIN_ACTIVITY);
  assert.equal((code.match(/onReceiveValue\(/g) || []).length, 1, 'onReceiveValue is called in one helper only');
  assert.equal((code.match(/pendingFileChooser\s*=\s*null/g) || []).length, 1);
});

// --- link policy ----------------------------------------------------------

test('shouldOverrideUrlLoading follows UrlPolicy: app stays, https opens outside, the rest is blocked', () => {
  const build = functionBody(MAIN_ACTIVITY, 'buildWebView');
  assert.match(build, /override fun shouldOverrideUrlLoading\(view: WebView, request: WebResourceRequest\): Boolean =\s*followLinkPolicy\(request\.url\.toString\(\)\)/);
  assert.equal((codeOnly(MAIN_ACTIVITY).match(/fun shouldOverrideUrlLoading\(/g) || []).length, 2,
    'the main WebView and the temporary window.open receiver each have one navigation hook');

  const follow = functionBody(MAIN_ACTIVITY, 'followLinkPolicy');
  assert.match(follow, /when \(UrlPolicy\.decide\(url\)\)/);
  assert.match(follow, /UrlPolicy\.Decision\.ALLOW_APP -> false/);
  assert.match(follow, /UrlPolicy\.Decision\.OPEN_EXTERNAL -> \{\s*openInBrowser\(url\)\s*true\s*\}/);
  assert.match(follow, /UrlPolicy\.Decision\.BLOCK -> \{[^}]*true\s*\}/);

  const browser = functionBody(MAIN_ACTIVITY, 'openInBrowser');
  assert.match(browser, /Intent\(Intent\.ACTION_VIEW, Uri\.parse\(url\)\)/);
  assert.match(browser, /addFlags\(Intent\.FLAG_ACTIVITY_NEW_TASK\)/);
  assert.match(browser, /startActivity\(intent\)/);
  assert.match(browser, /catch \(error: ActivityNotFoundException\)\s*\{\s*Toast\.makeText\(this, NO_LINK_APP_MESSAGE, Toast\.LENGTH_SHORT\)/);
  assert.match(MAIN_ACTIVITY, /NO_LINK_APP_MESSAGE = "No app can open this link\."/);
});

test('UrlPolicy.kt allows only the bundled page MainActivity loads, sends every other https: address out and blocks everything else', () => {
  const enumMatch = /enum class Decision \{([^}]*)\}/.exec(URL_POLICY);
  assert.ok(enumMatch, 'UrlPolicy has a Decision enum');
  assert.deepEqual(enumMatch[1].split(',').map((s) => s.trim()).filter(Boolean), ['ALLOW_APP', 'OPEN_EXTERNAL', 'BLOCK']);

  const loaded = new URL(webAppUrl());
  assert.equal(loaded.protocol, 'https:');
  assert.match(URL_POLICY, new RegExp('const val APP_HOST = "' + loaded.hostname.replace(/\./g, '\\.') + '"'));
  assert.match(URL_POLICY, new RegExp('const val APP_PAGE_PATH = "' + loaded.pathname.replace(/\./g, '\\.') + '"'),
    'APP_PAGE_PATH is the page MainActivity loads');
  const prefix = /const val APP_PATH_PREFIX = "([^"]+)"/.exec(URL_POLICY);
  assert.ok(prefix && loaded.pathname.startsWith(prefix[1]), 'the page MainActivity loads sits under APP_PATH_PREFIX');
  assert.equal(webAppUrl(), syncWeb.TARGETS.android.origin + 'index.html', 'the loaded page is the synced copy');

  const decide = functionBody(URL_POLICY, 'decide');
  const httpsCheck = decide.search(/if \(scheme != "https"\) \{\s*return Decision\.BLOCK\s*\}/);
  assert.notEqual(httpsCheck, -1, 'anything not https is blocked');
  const allow = decide.indexOf('return Decision.ALLOW_APP');
  const external = decide.indexOf('return Decision.OPEN_EXTERNAL');
  assert.ok(httpsCheck < allow && httpsCheck < external, 'both outcomes come after the https: scheme check');
  assert.equal((decide.match(/Decision\.ALLOW_APP/g) || []).length, 1, 'nothing but the bundled page is ALLOW_APP');
  assert.equal((decide.match(/Decision\.OPEN_EXTERNAL/g) || []).length, 1, 'one OPEN_EXTERNAL answer for every other https: address');
  assert.match(decide, /if \(isBundledApp\(uri\)\) return Decision\.ALLOW_APP/,
    'ALLOW_APP only for the bundled page');
  assert.match(decide, /return Decision\.OPEN_EXTERNAL\s*$/, 'OPEN_EXTERNAL is the last https: answer');
  assert.doesNotMatch(decide, /APP_HOST|BLOCK\s*\n?\s*\}\s*else/,
    'the app host is not given its own branch: other https: addresses are never blocked');
  // The old, too-strict rule must not come back: an app-host address that is
  // not the bundled page is OPEN_EXTERNAL, never BLOCK.
  assert.doesNotMatch(decide, /host == APP_HOST\)\s*\{[\s\S]*?Decision\.BLOCK/,
    'nothing on the app host is blocked once the scheme is https');

  const bundled = functionBody(URL_POLICY, 'isBundledApp');
  assert.match(bundled, /path == APP_PAGE_PATH/, 'only the bundled page itself is the app');
  assert.doesNotMatch(bundled, /path\.startsWith/, 'a sub-page of /assets/ is not the app page');
  assert.match(bundled, /rawQuery != null \|\| uri\.rawFragment != null/, 'a query or fragment asks for a different page');
  assert.match(bundled, /host != APP_HOST/, 'the bundled host is required');
  assert.match(bundled, /uri\.port != -1 && uri\.port != 443/, 'the default port is required');

  // The three outcomes, stated in the plan's own words.
  const cases = [
    ['"https://example.com"', 'OPEN_EXTERNAL'],
    ['"http://example.com"', 'BLOCK'],
    ['"mailto:a@b.c"', 'BLOCK'],
    ['"javascript:alert(1)"', 'BLOCK'],
    ['"file:///sdcard/x"', 'BLOCK'],
    ['"https://appassets.androidplatform.net/other/index.html"', 'OPEN_EXTERNAL']
  ];
  const kotlinTest = fs.readFileSync(URL_POLICY_TEST_PATH, 'utf8');
  for (const [url, decision] of cases) {
    assert.ok(kotlinTest.includes('Decision.' + decision + ', UrlPolicy.decide(' + url + ')'),
      url + ' is checked as ' + decision + ' in UrlPolicyTest.kt');
  }
});

// --- pop-up windows (the owner's rule) ------------------------------------

test('window.open requests are captured without creating a second visible app window', () => {
  const build = functionBody(MAIN_ACTIVITY, 'buildWebView');
  assert.match(build, /\.settings\.setSupportMultipleWindows\(true\)/,
    'new-window requests reach WebChromeClient');
  assert.match(build, /\.settings\.javaScriptCanOpenWindowsAutomatically\s*=\s*true/,
    'script window.open requests reach WebChromeClient');
  assert.match(build, /override fun onCreateWindow\([\s\S]*?resultMsg: Message[\s\S]*?\): Boolean = capturePopupNavigation\(resultMsg\)/);

  const capture = functionBody(MAIN_ACTIVITY, 'capturePopupNavigation');
  assert.match(capture, /resultMsg\.obj as\? WebView\.WebViewTransport/);
  assert.match(capture, /val popup = WebView\(this\)/);
  assert.match(capture, /pendingPopup = popup/);
  assert.match(capture, /shouldOverrideUrlLoading\([\s\S]*?handlePopupNavigation\(view, request\.url\.toString\(\)\)/,
    'the requested URL is handled before the temporary WebView loads it');
  assert.match(capture, /transport\.webView = popup/);
  assert.match(capture, /resultMsg\.sendToTarget\(\)/);

  const code = codeOnly(MAIN_ACTIVITY);
  assert.equal((code.match(/setContentView\(/g) || []).length, 1, 'only the main player WebView is displayed');
  assert.doesNotMatch(capture, /addView\(|setContentView\(/, 'the temporary WebView is never attached');
  assert.match(functionBody(MAIN_ACTIVITY, 'discardPendingPopup'), /popup\?\.destroy\(\)/,
    'the temporary WebView is destroyed after capture');
});

test('window.open applies UrlPolicy: HTTPS opens outside and blocked URLs load nowhere', () => {
  const popup = functionBody(MAIN_ACTIVITY, 'handlePopupNavigation');
  assert.match(popup, /when \(UrlPolicy\.decide\(url\)\)/);
  assert.match(popup, /UrlPolicy\.Decision\.ALLOW_APP -> webView\.loadUrl\(url\)/,
    'a bundled app URL stays in the one visible WebView');
  assert.match(popup, /UrlPolicy\.Decision\.OPEN_EXTERNAL -> openInBrowser\(url\)/,
    'an outside HTTPS URL uses the ACTION_VIEW path');
  assert.match(popup, /UrlPolicy\.Decision\.BLOCK -> Log\.i\(/,
    'blocked schemes do not load or launch anything');
  assert.match(popup, /discardPendingPopup\(\)[\s\S]*return true\s*$/,
    'every captured navigation is consumed and its receiver is removed');

  const browser = functionBody(MAIN_ACTIVITY, 'openInBrowser');
  assert.match(browser, /Intent\(Intent\.ACTION_VIEW, Uri\.parse\(url\)\)/);
  assert.match(browser, /catch \(error: ActivityNotFoundException\)/);

  // The real Kotlin policy tests exercise these outcomes wherever an SDK is
  // available; this machine-independent check ties popup handling to that
  // tested policy rather than duplicating a weaker URL check here.
  assert.match(URL_POLICY, /return Decision\.OPEN_EXTERNAL\s*$/m);
  assert.match(URL_POLICY, /scheme != "https"[\s\S]*?return Decision\.BLOCK/);
});

test('index.html and js/*.js contain no window.open( call and no target="_blank"', () => {
  // Read-only: this confirms the pop-up rule's premise. If it ever fails, the
  // web player must not be edited; report it to the owner instead.
  const files = ['index.html'].concat(
    fs.readdirSync(path.join(ROOT, 'js')).filter((f) => f.endsWith('.js')).map((f) => 'js/' + f));
  assert.ok(files.includes('js/app.js') && files.includes('js/player-core.js'));
  for (const rel of files) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(text, /\bwindow\.open\s*\(/, rel + ' never calls window.open');
    assert.doesNotMatch(text, /target\s*=\s*["']_blank/i, rel + ' has no target="_blank"');
  }
});

test('UrlPolicyTest.kt covers the plan\'s cases for the Kotlin run', () => {
  const kotlinTest = fs.readFileSync(URL_POLICY_TEST_PATH, 'utf8');
  assert.match(kotlinTest, /import org\.junit\.Test/);
  assert.ok(kotlinTest.includes('"' + webAppUrl() + '"'), 'it uses the address MainActivity loads');
  assert.match(kotlinTest, /Decision\.ALLOW_APP, UrlPolicy\.decide\(bundledIndex\)/);
  assert.match(kotlinTest, /Decision\.OPEN_EXTERNAL, UrlPolicy\.decide\("https:\/\/example\.com"\)/);
  assert.match(kotlinTest, /Decision\.OPEN_EXTERNAL, UrlPolicy\.decide\("HTTPS:\/\/EXAMPLE\.COM"\)/);
  for (const blocked of ['http://example.com', 'mailto:a@b.c', 'javascript:alert(1)', 'data:text/html,x', 'about:blank', 'file:///sdcard/x']) {
    assert.ok(kotlinTest.includes('Decision.BLOCK, UrlPolicy.decide("' + blocked + '")'), blocked + ' is checked as BLOCK');
  }
});

// --- synced web files -----------------------------------------------------

test('synced Android web files equal the repo\'s web files', () => {
  const out = path.join(tempDir(), 'assets');
  const result = syncWeb.syncTarget(out);
  const sources = syncWeb.listWebFiles();
  assert.ok(sources.some((f) => f.rel === 'index.html'));
  assert.ok(sources.some((f) => f.rel.startsWith('fonts/') && f.rel.endsWith('.woff2')), 'the fonts travel with the app');
  assert.equal(result.written.length, sources.length);
  for (const file of sources) {
    const copy = fs.readFileSync(path.join(out, file.rel));
    assert.ok(copy.equals(fs.readFileSync(file.abs)), file.rel + ' is byte-for-byte the repo copy');
  }
  assert.deepEqual(syncWeb.listDirFiles(out), sources.map((f) => f.rel), 'nothing extra is copied');
  assert.equal(syncWeb.checkTarget(out).ok, true);
});

// --- verify-android.js ----------------------------------------------------

test('with no Android SDK, verify-android.js prints the SKIP line and exits 0, and with --require-sdk it exits 1', () => {
  const androidDir = tempDir(); // empty: no local.properties, nothing to build
  const env = envWithoutSdk();
  assert.equal(verifyAndroid.NO_SDK_TEXT, NO_SDK_TEXT);

  const skip = childProcess.spawnSync(process.execPath, [VERIFY_SCRIPT, '--android-dir', androidDir], { env, encoding: 'utf8' });
  assert.equal(skip.status, 0, skip.stderr);
  assert.equal(skip.stdout.trim(), 'SKIP ' + NO_SDK_TEXT);

  const required = childProcess.spawnSync(process.execPath, [VERIFY_SCRIPT, '--require-sdk', '--android-dir', androidDir], { env, encoding: 'utf8' });
  assert.equal(required.status, 1);
  assert.equal(required.stderr.trim(), 'FAIL ' + NO_SDK_TEXT);

  assert.deepEqual(fs.readdirSync(androidDir), [], 'no file was touched');
});

test('verify-android.js finds the SDK through ANDROID_HOME, ANDROID_SDK_ROOT or sdk.dir in local.properties', () => {
  const androidDir = tempDir();
  assert.equal(verifyAndroid.findSdk({}, androidDir), null);
  assert.equal(verifyAndroid.findSdk({ ANDROID_HOME: '  ' }, androidDir), null, 'a blank variable is not an SDK');

  const home = verifyAndroid.findSdk({ ANDROID_HOME: path.join(androidDir, 'home'), ANDROID_SDK_ROOT: path.join(androidDir, 'root') }, androidDir);
  assert.deepEqual(home, { dir: path.join(androidDir, 'home'), source: 'ANDROID_HOME' });
  const root = verifyAndroid.findSdk({ ANDROID_SDK_ROOT: path.join(androidDir, 'root') }, androidDir);
  assert.deepEqual(root, { dir: path.join(androidDir, 'root'), source: 'ANDROID_SDK_ROOT' });

  fs.writeFileSync(path.join(androidDir, 'local.properties'), '# made by Android Studio\nsdk.dir=C\\:\\\\Android\\\\sdk\n');
  assert.equal(verifyAndroid.readSdkDirLine(fs.readFileSync(path.join(androidDir, 'local.properties'), 'utf8')), 'C:\\Android\\sdk');
  const fromFile = verifyAndroid.findSdk({}, androidDir);
  assert.ok(fromFile, 'sdk.dir is found');
  assert.match(fromFile.source, /^sdk\.dir in .*local\.properties$/);
  assert.doesNotMatch(fromFile.source, /\\/, 'printed paths use /');
  assert.equal(verifyAndroid.readSdkDirLine('sdk.dir=/opt/android-sdk\n'), '/opt/android-sdk');
  assert.equal(verifyAndroid.readSdkDirLine('#sdk.dir=/opt/x\n'), null);
});

test('verify-android.js stops with exit 1 on an unknown option', () => {
  const env = envWithoutSdk();
  const run = childProcess.spawnSync(process.execPath, [VERIFY_SCRIPT, '--nope'], { env, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^FAIL Unknown option: --nope\./);
});

test('verify-android.js builds the APK path from parts and npm run verify:android calls it', () => {
  assert.equal(verifyAndroid.APK_REL.split(path.sep).join('/'), 'app/build/outputs/apk/debug/app-debug.apk');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['verify:android'], 'node scripts/verify-android.js');
  const script = fs.readFileSync(VERIFY_SCRIPT, 'utf8');
  assert.match(script, /':app:testDebugUnitTest'/);
  assert.match(script, /':app:assembleDebug'/);
  assert.match(script, /gradlew\.bat/);
  assert.match(script, /'\.\/gradlew'/);
  assert.match(script, /require\('\.\/sync-web\.js'\)/);
});
