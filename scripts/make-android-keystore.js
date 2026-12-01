#!/usr/bin/env node
'use strict';

/**
 * scripts/make-android-keystore.js — create the signing key for the release
 * APK, once, on the machine that builds it.
 *
 *   node scripts/make-android-keystore.js            # -> android/keystore/*
 *   node scripts/make-android-keystore.js --force    # new key + new password
 *   node scripts/make-android-keystore.js --dir DIR  # write into DIR instead
 *   node scripts/make-android-keystore.js --help
 *
 * The debug APK is signed with the throwaway debug key Android gives every
 * build machine; a release APK needs a real key. This script generates one with
 * `keytool` (which ships with the JDK the Android build already needs) and
 * writes the two files the Gradle build reads:
 *
 *   android/keystore/musicplayer-release.jks    the key itself
 *   android/keystore.properties                 storeFile/storePassword/alias
 *
 * Both are in .gitignore. A signing key is a secret, so neither file is ever
 * committed, printed or copied anywhere: the password is generated here with
 * `crypto.randomBytes` and is only ever read back by Gradle. Keep a backup of
 * the two files if the release APK will be updated in place later — a new key
 * cannot install over one signed by the old key.
 *
 * Running it again is a no-op when both files are present (the existing key is
 * reused). If the key file has gone missing but its properties survive, the key
 * is regenerated with the same password and alias, so the build keeps working.
 *
 * Node 20+, CommonJS, no npm dependencies (Node built-ins only).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_ANDROID_DIR = path.join(ROOT, 'android');

/** Where the Gradle build looks for the key and its credentials. */
const KEYSTORE_FILE_NAME = path.join('keystore', 'musicplayer-release.jks');
const PROPERTIES_FILE_NAME = 'keystore.properties';
/** The one key in the store. Gradle's defaultConfig has no other alias. */
const KEY_ALIAS = 'musicplayer';
/** PKCS12 is what modern JDKs write by default; being explicit avoids prompts. */
const STORE_TYPE = 'PKCS12';
const KEY_ALGORITHM = 'RSA';
const KEY_SIZE = '2048';
/** 10000 days ≈ 27 years: the APK must stay installable without re-keying. */
const VALIDITY_DAYS = '10000';
/** Non-empty, ASCII-only, keytool-safe distinguished name. */
const DISTINGUISHED_NAME = 'CN=Music Player, OU=Music Player, O=Music Player, C=US';

function usage() {
  return [
    'Usage: node scripts/make-android-keystore.js [--dir DIR] [--force] [--help]',
    '',
    'Generates the release signing key for the Android APK (keytool + a random',
    'password) into DIR/keystore and DIR/keystore.properties (default DIR: android).',
    'Both files are gitignored; re-running reuses an existing key.',
    '',
    '  --dir DIR    write into DIR instead of android/',
    '  --force      replace an existing key with a new one (new password too)',
    '  --help, -h   show this help'
  ].join('\n');
}

/**
 * parseArgs(argv) -> {androidDir, force, help}
 * Throws on anything unrecognised, so a typo cannot write a key somewhere odd.
 */
function parseArgs(argv) {
  const options = { androidDir: DEFAULT_ANDROID_DIR, force: false, help: false };
  const args = Array.isArray(argv) ? argv : [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--dir') {
      index += 1;
      const value = args[index];
      if (!value) {
        throw new Error('--dir needs a directory');
      }
      if (String(value).charAt(0) === '-') {
        throw new Error('--dir needs a directory: "' + value + '" looks like an option');
      }
      options.androidDir = path.resolve(String(value));
    } else if (arg.indexOf('--dir=') === 0) {
      const value = arg.slice('--dir='.length);
      if (!value) {
        throw new Error('--dir needs a directory');
      }
      if (value.charAt(0) === '-') {
        throw new Error('--dir needs a directory: "' + value + '" looks like an option');
      }
      options.androidDir = path.resolve(value);
    } else {
      throw new Error('unknown argument: ' + arg);
    }
  }
  return options;
}

/** keystorePaths(androidDir) -> the two file paths the Gradle build reads. */
function keystorePaths(androidDir) {
  const dir = path.resolve(androidDir);
  return {
    androidDir: dir,
    keystore: path.join(dir, KEYSTORE_FILE_NAME),
    properties: path.join(dir, PROPERTIES_FILE_NAME)
  };
}

/**
 * generatePassword() -> string
 * 32 hex characters from the CSPRNG: plenty for a local signing key and free of
 * characters a properties file, a shell or keytool would treat specially.
 */
function generatePassword() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * findKeytool() -> {command, source}
 * Prefers the JDK Gradle is already using (JAVA_HOME), then PATH. Throws with a
 * readable message when neither has one, instead of failing inside keytool.
 */
function findKeytool(env) {
  const environment = env || process.env;
  if (environment.JAVA_HOME) {
    const candidate = path.join(environment.JAVA_HOME, 'bin', 'keytool');
    if (fs.existsSync(candidate)) {
      return { command: candidate, source: 'JAVA_HOME' };
    }
  }
  const onPath = spawnSync('keytool', ['-help'], { stdio: 'ignore' });
  if (!onPath.error && onPath.status === 0) {
    return { command: 'keytool', source: 'PATH' };
  }
  throw new Error(
    'keytool not found: set JAVA_HOME to a JDK or put keytool on PATH ' +
      '(it ships with the JDK the Android build needs)'
  );
}

/** The exact keytool arguments for a new key; exported so tests can inspect them. */
function keytoolArgs(keystore, alias, password) {
  return [
    '-genkeypair',
    '-keystore', keystore,
    '-storetype', STORE_TYPE,
    '-alias', alias,
    '-keyalg', KEY_ALGORITHM,
    '-keysize', KEY_SIZE,
    '-validity', VALIDITY_DAYS,
    '-dname', DISTINGUISHED_NAME,
    '-storepass', password,
    '-keypass', password,
    '-noprompt'
  ];
}

/**
 * createKeystore(keystore, alias, password) -> void
 * Runs keytool; throws with keytool's own message on failure.
 */
function createKeystore(keystore, alias, password) {
  fs.mkdirSync(path.dirname(keystore), { recursive: true });
  // A failed keytool run must not leave a half-written store behind.
  fs.rmSync(keystore, { force: true });
  const keytool = findKeytool();
  const result = spawnSync(keytool.command, keytoolArgs(keystore, alias, password), {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.error) {
    throw new Error('could not run keytool: ' + result.error.message);
  }
  if (result.status !== 0) {
    throw new Error(
      'keytool failed (exit ' + result.status + '): ' + String(result.stderr || '').trim()
    );
  }
  if (!fs.existsSync(keystore)) {
    throw new Error('keytool reported success but ' + keystore + ' does not exist');
  }
}

/** parseProperties(text) -> {key: value} (the subset Gradle writes and reads). */
function parseProperties(text) {
  const parsed = {};
  String(text)
    .split(/\r?\n/)
    .forEach((line) => {
      if (!line || line.charAt(0) === '#' || line.charAt(0) === '!') {
        return;
      }
      const equals = line.indexOf('=');
      if (equals > 0) {
        parsed[line.slice(0, equals).trim()] = line.slice(equals + 1).trim();
      }
    });
  return parsed;
}

/** serializeProperties(settings) -> text, with a comment saying what it is. */
function serializeProperties(settings) {
  return [
    '# Generated by scripts/make-android-keystore.js — do not commit, do not share.',
    '# This file and the key it points at are the release signing identity of the',
    '# Android app. Back both up; they are gitignored on purpose.',
    'storeFile=' + settings.storeFile,
    'storePassword=' + settings.storePassword,
    'keyAlias=' + settings.keyAlias,
    'keyPassword=' + settings.keyPassword,
    ''
  ].join('\n');
}

/** writeProperties(file, settings) -> void (owner-only permissions where possible). */
function writeProperties(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, serializeProperties(settings), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch (error) {
    // A filesystem without POSIX permissions: harmless, the file is gitignored.
  }
}

/**
 * ensureKeystore(androidDir, options) -> {status, keystore, properties, alias}
 *
 * status is one of:
 *   'present'      both files existed already (nothing generated, nothing written)
 *   'created'      a brand-new key and properties file were written
 *   'rekeyed'      --force replaced the key and its password
 *   'repaired'     the properties survived but the key file had gone
 * The key is never printed; only the file paths are reported.
 */
function ensureKeystore(androidDir, options) {
  const flags = options || {};
  const paths = keystorePaths(androidDir);
  const force = flags.force === true;
  const keyFileExists = fs.existsSync(paths.keystore);
  const propertiesExist = fs.existsSync(paths.properties);

  if (keyFileExists && propertiesExist && !force) {
    const existing = parseProperties(fs.readFileSync(paths.properties, 'utf8'));
    return {
      status: 'present',
      keystore: paths.keystore,
      properties: paths.properties,
      alias: existing.keyAlias || KEY_ALIAS
    };
  }

  if (propertiesExist && !force) {
    // The key file is gone but its credentials survive: move it back to a state
    // Gradle can use by generating a fresh key for the same alias/password.
    const existing = parseProperties(fs.readFileSync(paths.properties, 'utf8'));
    const password = existing.storePassword || generatePassword();
    const alias = existing.keyAlias || KEY_ALIAS;
    createKeystore(paths.keystore, alias, password);
    writeProperties(paths.properties, {
      storeFile: KEYSTORE_FILE_NAME.split(path.sep).join('/'),
      storePassword: password,
      keyAlias: alias,
      keyPassword: existing.keyPassword || password
    });
    return { status: 'repaired', keystore: paths.keystore, properties: paths.properties, alias: alias };
  }

  if (keyFileExists && !propertiesExist && !force) {
    throw new Error(
      paths.keystore +
        ' exists but ' +
        paths.properties +
        ' is missing, so its password is unknown. Delete the key file or pass --force ' +
        'to generate a new key.'
    );
  }

  const password = generatePassword();
  createKeystore(paths.keystore, KEY_ALIAS, password);
  writeProperties(paths.properties, {
    storeFile: KEYSTORE_FILE_NAME.split(path.sep).join('/'),
    storePassword: password,
    keyAlias: KEY_ALIAS,
    keyPassword: password
  });
  return {
    status: force && keyFileExists ? 'rekeyed' : 'created',
    keystore: paths.keystore,
    properties: paths.properties,
    alias: KEY_ALIAS
  };
}

function displayPath(target) {
  const relative = path.relative(ROOT, target);
  return relative && relative.indexOf('..') !== 0 ? relative : target;
}

/** main(argv) -> exit code (0 ok, 1 usage/IO error). */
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

  let result;
  try {
    result = ensureKeystore(options.androidDir, { force: options.force });
  } catch (error) {
    console.error('Could not prepare the release signing key: ' + (error && error.message));
    return 1;
  }

  const messages = {
    present: 'already present — reusing it',
    created: 'generated',
    rekeyed: 'replaced',
    repaired: 'key regenerated (credentials reused)'
  };
  console.log('release key  ' + displayPath(result.keystore) + '  ' + messages[result.status]);
  console.log('credentials  ' + displayPath(result.properties) + '  (gitignored, keep a backup)');
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  DEFAULT_ANDROID_DIR,
  KEYSTORE_FILE_NAME,
  PROPERTIES_FILE_NAME,
  KEY_ALIAS,
  DISTINGUISHED_NAME,
  VALIDITY_DAYS,
  keystorePaths,
  generatePassword,
  findKeytool,
  keytoolArgs,
  createKeystore,
  parseProperties,
  serializeProperties,
  writeProperties,
  ensureKeystore,
  parseArgs,
  usage,
  main
};
