'use strict';

const ICON_ERROR = 'The icon must be a 256 × 256 PNG. Replace desktop/assets/icon.png and run npm run package:win again.';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Wrap one 256 × 256 PNG in the smallest valid one-image Windows ICO file. */
function makeIco(pngBuffer) {
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length < 24 ||
      !pngBuffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE) ||
      pngBuffer.toString('ascii', 12, 16) !== 'IHDR' ||
      pngBuffer.readUInt32BE(16) !== 256 || pngBuffer.readUInt32BE(20) !== 256) {
    throw new Error(ICON_ERROR);
  }

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);

  const entry = Buffer.alloc(16);
  entry.writeUInt8(0, 0); // 0 means 256 pixels in an ICO directory.
  entry.writeUInt8(0, 1);
  entry.writeUInt8(0, 2);
  entry.writeUInt8(0, 3);
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuffer.length, 8);
  entry.writeUInt32LE(22, 12);

  return Buffer.concat([header, entry, pngBuffer]);
}

module.exports = { ICON_ERROR, makeIco };
