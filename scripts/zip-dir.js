#!/usr/bin/env node
'use strict';

/**
 * scripts/zip-dir.js — pack a directory tree into a .zip, with no dependencies.
 *
 *   node scripts/zip-dir.js <srcDir> <outZip> <rootFolder>
 *   node scripts/zip-dir.js dist/electron/win-unpacked dist/MusicPlayer-windows-x64.zip MusicPlayer-windows-x64
 *   node scripts/zip-dir.js --help
 *
 * Every entry is prefixed with `<rootFolder>/`, so unzipping the files the
 * electron-builder "dir" target produced gives MusicPlayer-windows-x64/… with
 * MusicPlayer.exe inside — the archive has one tidy top-level folder instead of
 * spraying the Electron runtime next to whatever the user unzipped it into.
 *
 * Why a hand-written writer: the project's build story is "just Node + npm",
 * so the packaging step must not need the `zip` binary, python, or any npm
 * package. This writes the parts of the format that matter here:
 *
 *   - local file headers + data, then the central directory, then the
 *     end-of-central-directory record (the classic single-disk layout);
 *   - STORE for empty files (deflating nothing but costs header bytes) and
 *     DEFLATE through zlib.deflateRawSync for everything else;
 *   - CRC-32 computed in JavaScript (nothing in node:zlib exposes it);
 *   - a FIXED DOS timestamp (1980-01-01 00:00) and entries sorted by path, so
 *     the same tree always zips to byte-identical files — a rebuild that
 *     changed nothing is visibly a no-op, and the archive is reproducible;
 *   - 32-bit sizes only: a tree over 4 GiB is refused with a clear message
 *     instead of silently writing a ZIP64 archive this code cannot produce.
 *
 * Entry names must be printable ASCII (electron-builder's win-unpacked tree is)
 * and must stay relative: anything else is refused rather than written, because
 * a name with backslashes or `..` in it means something different to every
 * extractor.
 *
 * Node 20+, CommonJS, zero dependencies — same rules as the rest of scripts/.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

/* -------------------------------------------------------------------------
 * The ZIP format, as much of it as this writer needs
 * ---------------------------------------------------------------------- */

const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;

/** 2.0: the version that introduced DEFLATE — all this writer uses. */
const VERSION_NEEDED = 20;
const VERSION_MADE_BY = 20;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const EOCD_BYTES = 22;

/**
 * The fixed DOS timestamp every entry gets: 1980-01-01 00:00:00, the earliest
 * date the DOS date field can express. Copying a file's mtime instead would
 * make the archive differ between two identical builds.
 */
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x0021; // (1980 - 1980) << 9 | 1 << 5 | 1

/** The largest value a ZIP32 field holds; anything above needs ZIP64. */
const ZIP32_LIMIT = 0xffffffff;
/** The largest number of entries a single-disk ZIP32 archive can hold. */
const ZIP32_ENTRY_LIMIT = 0xffff;

/** Printable ASCII only: the names this writer will ever put in the archive. */
const ASCII_NAME = /^[\x20-\x7e]+$/;

/* -------------------------------------------------------------------------
 * CRC-32
 * ---------------------------------------------------------------------- */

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

/** The ZIP CRC-32 of `buffer` (the same polynomial zlib calls crc32). */
function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/* -------------------------------------------------------------------------
 * Collecting the tree
 * ---------------------------------------------------------------------- */

/**
 * Refuse an entry name this writer cannot represent faithfully: it must be
 * printable ASCII, use forward slashes, and stay inside the archive.
 */
function assertEntryName(name, what) {
  const label = what || 'entry name';
  if (!ASCII_NAME.test(name)) {
    throw new Error('refusing non-ASCII ' + label + ': ' + JSON.stringify(name) +
      ' (only printable ASCII names are supported)');
  }
  if (name.indexOf('\\') !== -1) {
    throw new Error('refusing ' + label + ' with a backslash: ' + JSON.stringify(name));
  }
  if (name.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error('refusing unsafe ' + label + ': ' + JSON.stringify(name));
  }
}

/** The folder every entry sits under, e.g. "MusicPlayer-windows-x64". */
function normalizeRootFolder(rootFolder) {
  const raw = String(rootFolder === undefined || rootFolder === null ? '' : rootFolder).trim();
  if (!raw) {
    throw new Error('a root folder name is required, e.g. MusicPlayer-windows-x64');
  }
  const trimmed = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  assertEntryName(trimmed, 'root folder');
  return trimmed;
}

/**
 * Every regular file under `srcDir`, as `{abs, rel}` with a posix `rel`,
 * sorted by path. Symlinks are refused rather than followed: the tree being
 * zipped is a build output, and a link in it means something unexpected.
 */
function collectFiles(srcDir) {
  const root = path.resolve(String(srcDir || ''));
  const stats = fs.existsSync(root) ? fs.lstatSync(root) : null;
  if (!stats || !stats.isDirectory()) {
    throw new Error('no source directory to zip: ' + srcDir);
  }
  const files = [];
  const visit = (absDir, relDir) => {
    for (const name of fs.readdirSync(absDir).sort()) {
      const abs = path.join(absDir, name);
      const rel = relDir ? relDir + '/' + name : name;
      const entry = fs.lstatSync(abs);
      if (entry.isSymbolicLink()) {
        throw new Error('refusing to zip a symlink: ' + rel);
      }
      if (entry.isDirectory()) {
        visit(abs, rel);
      } else if (entry.isFile()) {
        files.push({ abs, rel });
      }
    }
  };
  visit(root, '');
  if (files.length === 0) {
    throw new Error('refusing to zip an empty directory: ' + srcDir);
  }
  return files;
}

/* -------------------------------------------------------------------------
 * Entries
 * ---------------------------------------------------------------------- */

/**
 * Turn one file into a ZIP entry: the bytes as they will be stored (deflated,
 * or empty for an empty file), plus the metadata both headers repeat.
 */
function makeEntry(file, rootFolder) {
  const name = rootFolder + '/' + file.rel;
  assertEntryName(name);

  const data = fs.readFileSync(file.abs);
  const uncompressedSize = data.length;
  const method = uncompressedSize === 0 ? METHOD_STORE : METHOD_DEFLATE;
  // Level 6: the Electron runtime is most of the tree and is already large, so
  // level 9 would spend minutes for a few percent — the level is fixed, so the
  // output stays reproducible either way.
  const body = method === METHOD_DEFLATE ? zlib.deflateRawSync(data, { level: 6 }) : Buffer.alloc(0);

  if (uncompressedSize >= ZIP32_LIMIT || body.length >= ZIP32_LIMIT) {
    throw new Error('refusing to zip ' + name + ': it needs ZIP64 (over 4 GiB), which this writer does not produce');
  }

  return {
    name: name,
    method: method,
    crc: crc32(data),
    uncompressedSize: uncompressedSize,
    compressedSize: body.length,
    offset: 0,
    body: body
  };
}

/** The 30-byte local file header plus the entry name. */
function localHeader(entry) {
  const nameBytes = Buffer.from(entry.name, 'ascii');
  const header = Buffer.alloc(LOCAL_HEADER_BYTES);
  header.writeUInt32LE(LOCAL_HEADER_SIGNATURE, 0);
  header.writeUInt16LE(VERSION_NEEDED, 4);
  header.writeUInt16LE(0, 6); // general purpose flags: no descriptor, no UTF-8
  header.writeUInt16LE(entry.method, 8);
  header.writeUInt16LE(FIXED_DOS_TIME, 10);
  header.writeUInt16LE(FIXED_DOS_DATE, 12);
  header.writeUInt32LE(entry.crc, 14);
  header.writeUInt32LE(entry.compressedSize, 18);
  header.writeUInt32LE(entry.uncompressedSize, 22);
  header.writeUInt16LE(nameBytes.length, 26);
  header.writeUInt16LE(0, 28); // no extra field
  return Buffer.concat([header, nameBytes]);
}

/** The 46-byte central directory header plus the entry name. */
function centralHeader(entry) {
  const nameBytes = Buffer.from(entry.name, 'ascii');
  const header = Buffer.alloc(CENTRAL_HEADER_BYTES);
  header.writeUInt32LE(CENTRAL_HEADER_SIGNATURE, 0);
  header.writeUInt16LE(VERSION_MADE_BY, 4);
  header.writeUInt16LE(VERSION_NEEDED, 6);
  header.writeUInt16LE(0, 8); // flags
  header.writeUInt16LE(entry.method, 10);
  header.writeUInt16LE(FIXED_DOS_TIME, 12);
  header.writeUInt16LE(FIXED_DOS_DATE, 14);
  header.writeUInt32LE(entry.crc, 16);
  header.writeUInt32LE(entry.compressedSize, 20);
  header.writeUInt32LE(entry.uncompressedSize, 24);
  header.writeUInt16LE(nameBytes.length, 28);
  header.writeUInt16LE(0, 30); // extra field length
  header.writeUInt16LE(0, 32); // comment length
  header.writeUInt16LE(0, 34); // disk number start
  header.writeUInt16LE(0, 36); // internal attributes
  header.writeUInt32LE(0, 38); // external attributes (plain file)
  header.writeUInt32LE(entry.offset, 42);
  return Buffer.concat([header, nameBytes]);
}

/** The end-of-central-directory record: where the directory is and how big. */
function endOfCentralDirectory(entryCount, directorySize, directoryOffset) {
  const eocd = Buffer.alloc(EOCD_BYTES);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4); // this disk
  eocd.writeUInt16LE(0, 6); // disk with the directory
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(directorySize, 12);
  eocd.writeUInt32LE(directoryOffset, 16);
  eocd.writeUInt16LE(0, 20); // no archive comment
  return eocd;
}

/** The whole archive in memory — what the tests inflate and compare. */
function buildZipBuffer(srcDir, rootFolder) {
  const root = normalizeRootFolder(rootFolder);
  const entries = collectFiles(srcDir).map((file) => makeEntry(file, root));
  if (entries.length > ZIP32_ENTRY_LIMIT) {
    throw new Error('refusing to zip ' + entries.length + ' entries: a ZIP32 archive holds at most ' + ZIP32_ENTRY_LIMIT);
  }

  const chunks = [];
  let offset = 0;
  for (const entry of entries) {
    entry.offset = offset;
    const header = localHeader(entry);
    chunks.push(header, entry.body);
    offset += header.length + entry.body.length;
    if (offset >= ZIP32_LIMIT) {
      throw new Error('refusing to zip: the archive needs ZIP64 (over 4 GiB)');
    }
  }

  const directoryOffset = offset;
  let directorySize = 0;
  for (const entry of entries) {
    const header = centralHeader(entry);
    chunks.push(header);
    directorySize += header.length;
  }
  chunks.push(endOfCentralDirectory(entries.length, directorySize, directoryOffset));

  return {
    buffer: Buffer.concat(chunks),
    entryCount: entries.length,
    directoryOffset: directoryOffset,
    directorySize: directorySize
  };
}

/**
 * Write the archive to `outZip`, creating its directory. Streams entry by entry
 * so a ~200 MB Electron tree never sits in memory twice.
 */
function writeZip(srcDir, rootFolder, outZip) {
  const root = normalizeRootFolder(rootFolder);
  const output = String(outZip || '');
  if (!output) {
    throw new Error('an output zip path is required');
  }

  const files = collectFiles(srcDir);
  const entries = files.map((file) => makeEntry(file, root));
  if (entries.length > ZIP32_ENTRY_LIMIT) {
    throw new Error('refusing to zip ' + entries.length + ' entries: a ZIP32 archive holds at most ' + ZIP32_ENTRY_LIMIT);
  }

  fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
  const fd = fs.openSync(output, 'w');
  /** write(2) is allowed to write less than asked; a regular file still needs no partial state. */
  const writeAll = (buffer) => {
    let written = 0;
    while (written < buffer.length) {
      written += fs.writeSync(fd, buffer, written, buffer.length - written);
    }
  };
  try {
    let offset = 0;
    for (const entry of entries) {
      entry.offset = offset;
      const header = localHeader(entry);
      writeAll(header);
      if (entry.body.length > 0) {
        writeAll(entry.body);
      }
      offset += header.length + entry.body.length;
      if (offset >= ZIP32_LIMIT) {
        throw new Error('refusing to zip: the archive needs ZIP64 (over 4 GiB)');
      }
    }

    const directoryOffset = offset;
    let directorySize = 0;
    for (const entry of entries) {
      const header = centralHeader(entry);
      writeAll(header);
      directorySize += header.length;
    }
    writeAll(endOfCentralDirectory(entries.length, directorySize, directoryOffset));
  } finally {
    fs.closeSync(fd);
  }

  return { output: output, entryCount: entries.length, bytes: fs.statSync(output).size };
}

/* -------------------------------------------------------------------------
 * CLI
 * ---------------------------------------------------------------------- */

function usage() {
  return [
    'Usage: node scripts/zip-dir.js <srcDir> <outZip> <rootFolder>',
    '',
    'Zips a directory tree with no dependencies (no `zip` binary, no npm package).',
    'Entries are named <rootFolder>/<path inside srcDir>, so unzipping gives one',
    'folder instead of scattering files, e.g.:',
    '',
    '  node scripts/zip-dir.js dist/electron/win-unpacked \\',
    '      dist/MusicPlayer-windows-x64.zip MusicPlayer-windows-x64',
    '',
    '  -> MusicPlayer-windows-x64/MusicPlayer.exe, MusicPlayer-windows-x64/resources/…',
    '',
    'The same tree always produces byte-identical bytes (fixed timestamps,',
    'sorted entries). Entry names must be printable ASCII; archives over 4 GiB',
    'are refused because this writer does not produce ZIP64.',
    '',
    '  --help, -h  show this help'
  ].join('\n');
}

/** parseArgs(argv) -> {srcDir, outZip, rootFolder, help}; throws on anything else. */
function parseArgs(argv) {
  const options = { srcDir: null, outZip: null, rootFolder: null, help: false };
  const positional = [];
  for (const arg of Array.isArray(argv) ? argv : []) {
    const value = String(arg);
    if (value === '--help' || value === '-h') {
      options.help = true;
    } else if (value.charAt(0) === '-' && value !== '-') {
      throw new Error('unknown argument: ' + value);
    } else {
      positional.push(value);
    }
  }
  if (options.help) {
    return options;
  }
  if (positional.length !== 3) {
    throw new Error('give exactly three arguments: <srcDir> <outZip> <rootFolder> (got ' + positional.length + ')');
  }
  options.srcDir = path.resolve(positional[0]);
  options.outZip = path.resolve(positional[1]);
  options.rootFolder = positional[2];
  return options;
}

function displayPath(target) {
  const root = path.resolve(__dirname, '..');
  const relative = path.relative(root, target);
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
    result = writeZip(options.srcDir, options.rootFolder, options.outZip);
  } catch (error) {
    console.error('Could not write the zip: ' + (error && error.message));
    return 1;
  }

  console.log(
    'wrote ' + displayPath(result.output) + ' (' + result.entryCount + ' entries, ' +
      result.bytes + ' bytes), all under ' + options.rootFolder + '/'
  );
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  ZIP32_LIMIT,
  ZIP32_ENTRY_LIMIT,
  FIXED_DOS_TIME,
  FIXED_DOS_DATE,
  VERSION_NEEDED,
  crc32,
  assertEntryName,
  normalizeRootFolder,
  collectFiles,
  makeEntry,
  localHeader,
  centralHeader,
  endOfCentralDirectory,
  buildZipBuffer,
  writeZip,
  parseArgs,
  usage,
  main
};
