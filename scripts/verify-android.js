#!/usr/bin/env node
'use strict';

/**
 * scripts/verify-android.js — the Android build check.
 *
 *   npm run verify:android                  # SKIP (exit 0) when there is no SDK
 *   npm run verify:android -- --require-sdk # FAIL (exit 1) when there is no SDK
 *
 * It finds the Android SDK through ANDROID_HOME, ANDROID_SDK_ROOT or the
 * sdk.dir line in android/local.properties. With no SDK it says so and stops
 * before touching any file. With an SDK it copies the web player into the
 * Android assets (scripts/sync-web.js android), runs the Kotlin unit tests
 * (:app:testDebugUnitTest) and builds the debug APK (:app:assembleDebug) with
 * the Gradle wrapper, then checks the APK is there. Every result is one PASS,
 * FAIL or SKIP line; any FAIL makes the exit code 1.
 *
 * --android-dir DIR points the check at another Android project folder (the
 * tests use an empty temporary folder, so they never run Gradle).
 */

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_ANDROID_DIR = path.join(ROOT, 'android');
const APK_REL = path.join('app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');

const NO_SDK_TEXT =
  'Android SDK not found: the Android build and its unit tests were not run. ' +
  'Install Android Studio or set ANDROID_HOME, then run npm run verify:android again.';

const shownPath = (p) => p.split(path.sep).join('/');

function displayPath(target) {
  const relative = path.relative(ROOT, target);
  const inside = relative && relative.split(path.sep).indexOf('..') === -1 && !path.isAbsolute(relative);
  return shownPath(inside ? relative : target);
}

/** The sdk.dir value from a local.properties text, with its escapes undone. */
function readSdkDirLine(text) {
  const lines = String(text).split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('#') || line.startsWith('!')) continue;
    const match = /^sdk\.dir\s*[=:]\s*(.*)$/.exec(line);
    if (match) {
      const value = match[1].replace(/\\(.)/g, '$1').trim();
      return value || null;
    }
  }
  return null;
}

/**
 * findSdk(env, androidDir) -> { dir, source } | null
 * ANDROID_HOME first, then ANDROID_SDK_ROOT, then android/local.properties.
 */
function findSdk(env, androidDir) {
  const environment = env || {};
  for (const name of ['ANDROID_HOME', 'ANDROID_SDK_ROOT']) {
    const value = environment[name];
    if (typeof value === 'string' && value.trim() !== '') {
      return { dir: path.resolve(value.trim()), source: name };
    }
  }
  let text = null;
  try {
    text = fs.readFileSync(path.join(androidDir, 'local.properties'), 'utf8');
  } catch (error) {
    text = null;
  }
  const sdkDir = text === null ? null : readSdkDirLine(text);
  if (sdkDir) {
    return { dir: path.resolve(sdkDir), source: 'sdk.dir in ' + displayPath(path.join(androidDir, 'local.properties')) };
  }
  return null;
}

function parseArgs(argv) {
  const options = { requireSdk: false, androidDir: DEFAULT_ANDROID_DIR, help: false };
  const args = Array.isArray(argv) ? argv : [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (arg === '--require-sdk') {
      options.requireSdk = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--android-dir') {
      index += 1;
      const value = args[index];
      if (!value || String(value).startsWith('-')) {
        throw new Error('--android-dir needs a folder.');
      }
      options.androidDir = path.resolve(String(value));
    } else {
      throw new Error('Unknown option: ' + arg + '. Run node scripts/verify-android.js --help to see the options.');
    }
  }
  return options;
}

function usage() {
  return [
    'Usage: node scripts/verify-android.js [--require-sdk] [--android-dir DIR] [--help]',
    '',
    'Builds the Android app and runs its unit tests where the Android SDK is installed.',
    '  --require-sdk      fail instead of skipping when no Android SDK is found',
    '  --android-dir DIR  check another Android project folder (default: android)'
  ].join('\n');
}

/** Run the Gradle wrapper in androidDir with the given tasks; returns the exit status. */
function runGradle(androidDir, tasks, sdkDir) {
  const env = Object.assign({}, process.env, { ANDROID_HOME: sdkDir });
  const args = tasks.concat(['--console=plain']);
  let result;
  if (process.platform === 'win32') {
    // .bat files need cmd.exe; every argument here is a fixed task name.
    result = childProcess.spawnSync('gradlew.bat ' + args.join(' '), { cwd: androidDir, env, stdio: 'inherit', shell: true });
  } else {
    result = childProcess.spawnSync('./gradlew', args, { cwd: androidDir, env, stdio: 'inherit' });
    if (result.error && result.error.code === 'EACCES') {
      result = childProcess.spawnSync('sh', ['./gradlew'].concat(args), { cwd: androidDir, env, stdio: 'inherit' });
    }
  }
  if (result.error) {
    return { status: 1, message: result.error.message };
  }
  return { status: result.status === null ? 1 : result.status, message: '' };
}

/** Copy the web player into the Android assets through sync-web.js (Part 1's script). */
function syncAndroidAssets(androidDir) {
  const syncWeb = require('./sync-web.js');
  const args = ['android'];
  if (path.resolve(androidDir) !== DEFAULT_ANDROID_DIR) {
    args.push('--out', path.join(androidDir, 'app', 'src', 'main', 'assets'));
  }
  return syncWeb.main(args);
}

/** main(argv, env) -> exit code. */
function main(argv, env) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error('FAIL ' + error.message);
    console.error(usage());
    return 1;
  }
  if (options.help) {
    console.log(usage());
    return 0;
  }

  const sdk = findSdk(env || process.env, options.androidDir);
  if (!sdk) {
    if (options.requireSdk) {
      console.error('FAIL ' + NO_SDK_TEXT);
      return 1;
    }
    console.log('SKIP ' + NO_SDK_TEXT);
    return 0;
  }

  let failed = false;
  if (!fs.existsSync(sdk.dir) || !fs.statSync(sdk.dir).isDirectory()) {
    console.error('FAIL Android SDK folder ' + shownPath(sdk.dir) + ' (from ' + sdk.source +
      ') does not exist. Fix the path or install Android Studio, then run npm run verify:android again.');
    return 1;
  }
  console.log('PASS Android SDK found: ' + shownPath(sdk.dir) + ' (from ' + sdk.source + ')');

  if (syncAndroidAssets(options.androidDir) !== 0) {
    console.error('FAIL Could not copy the web player into the Android assets. Read the message above, then run npm run verify:android again.');
    return 1;
  }
  console.log('PASS Web player copied into ' + displayPath(path.join(options.androidDir, 'app', 'src', 'main', 'assets')));

  const unitTests = runGradle(options.androidDir, [':app:testDebugUnitTest'], sdk.dir);
  if (unitTests.status === 0) {
    console.log('PASS Android unit tests (:app:testDebugUnitTest)');
  } else {
    failed = true;
    console.error('FAIL Android unit tests (:app:testDebugUnitTest) did not pass' +
      (unitTests.message ? ': ' + unitTests.message : '') +
      '. Read the Gradle output above, fix the problem, then run npm run verify:android again.');
  }

  const apkPath = path.join(options.androidDir, APK_REL);
  if (!failed) {
    try {
      fs.rmSync(apkPath, { force: true });
    } catch (error) {
      // An old APK that cannot be removed is caught by the build below.
    }
    const build = runGradle(options.androidDir, [':app:assembleDebug'], sdk.dir);
    if (build.status !== 0) {
      failed = true;
      console.error('FAIL Debug build (:app:assembleDebug) did not finish' +
        (build.message ? ': ' + build.message : '') +
        '. Read the Gradle output above, fix the problem, then run npm run verify:android again.');
    } else if (fs.existsSync(apkPath)) {
      console.log('PASS Debug APK built: ' + displayPath(apkPath));
    } else {
      failed = true;
      console.error('FAIL The debug build finished but ' + displayPath(apkPath) + ' is missing. Run npm run verify:android again.');
    }
  }

  return failed ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2), process.env);
}

module.exports = { NO_SDK_TEXT, APK_REL, findSdk, readSdkDirLine, parseArgs, main };
