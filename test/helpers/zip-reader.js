'use strict';

/** A small central-directory ZIP reader used by the Windows package tests. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const zlib = require('node:zlib');

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;

function findEocd(buffer) {
  const earliest = Math.max(0, buffer.length - (22 + 0xffff));
  for (let offset = buffer.length - 22; offset >= earliest; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  throw new Error('no end-of-central-directory record in the archive');
}

function readArchive(buffer) {
  const eocd = findEocd(buffer);
  assert.equal(buffer.readUInt16LE(eocd + 4), 0, 'the archive is a single disk');
  assert.equal(buffer.readUInt16LE(eocd + 6), 0, 'the directory lives on that disk');
  const entryCount = buffer.readUInt16LE(eocd + 10);
  assert.equal(buffer.readUInt16LE(eocd + 8), entryCount, 'both entry counts agree');
  assert.equal(buffer.readUInt16LE(eocd + 20), 0, 'no archive comment');
  const directorySize = buffer.readUInt32LE(eocd + 12);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  assert.equal(directoryOffset + directorySize, eocd, 'the central directory ends at the EOCD');

  const entries = [];
  let cursor = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    assert.equal(buffer.readUInt32LE(cursor), CENTRAL_SIGNATURE, 'central header at ' + cursor);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    assert.equal(buffer.readUInt32LE(localOffset), LOCAL_SIGNATURE, 'local header for ' + name);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    assert.equal(buffer.toString('utf8', localOffset + 30, localOffset + 30 + localNameLength), name);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const stored = buffer.subarray(dataStart, dataStart + compressedSize);
    // A zeroed "data descriptor" flag keeps a streamed archive readable; without
    // it, empty files and stored entries would need special cases here.
    const content = compressedSize === 0 ? Buffer.alloc(0) : method === 0 ? Buffer.from(stored) : zlib.inflateRawSync(stored);
    assert.equal(content.length, uncompressedSize, 'the sizes agree for ' + name);
    entries.push({ name, method, crc, compressedSize, uncompressedSize, content });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  assert.equal(cursor, eocd, 'every central-directory byte was read');
  return entries;
}

function readZipFile(zipPath) {
  return readArchive(fs.readFileSync(zipPath));
}

module.exports = { findEocd, readArchive, readZipFile };
