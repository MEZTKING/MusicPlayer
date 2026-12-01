'use strict';

/**
 * Unit tests for js/player-core.js — the pure helper layer.
 *
 * Runs on plain Node 20+ (`node --test test/player-core.test.js`) with no
 * dependencies. The same file is exercised in the browser as a classic script,
 * so the UMD wrapper is tested against a fake browser global too.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');

const core = require('../js/player-core.js');

/* -------------------------------------------------------------------------
 * Byte fixture builders (tiny fake ID3v2 / MP4 containers)
 * ---------------------------------------------------------------------- */

const JPEG_BYTES = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01];
const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d];

function u32(value) {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function synchsafe32(value) {
  return [(value >>> 21) & 0x7f, (value >>> 14) & 0x7f, (value >>> 7) & 0x7f, value & 0x7f];
}

function latin1Bytes(text) {
  return Array.from(text, (char) => char.charCodeAt(0) & 0xff);
}

function flatten(parts) {
  return [].concat(...parts);
}

function id3Frame(id, payload, major, flags = [0x00, 0x00]) {
  const size = major === 4 ? synchsafe32(payload.length) : u32(payload.length);
  return flatten([latin1Bytes(id), size, flags, payload]);
}

/** ID3 tag-level unsynchronisation: insert 0x00 after every 0xFF byte. */
function unsynchronise(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i += 1) {
    out.push(bytes[i]);
    if (bytes[i] === 0xff && i + 1 < bytes.length) {
      out.push(0x00);
    }
  }
  return out;
}

function apicPayload({ mime = 'image/jpeg', encoding = 0, description = [], image = JPEG_BYTES }) {
  // UTF-16 descriptions (encoding 1/2) end with two NUL bytes, others with one.
  const terminator = encoding === 1 || encoding === 2 ? [0x00, 0x00] : [0x00];
  return flatten([[encoding], latin1Bytes(mime), [0x00, 0x03], description, terminator, image]);
}

/** Build a complete ID3v2 tag: header + frames (v2.3 plain sizes, v2.4 synchsafe). */
function id3Tag({ major = 3, frames = [], flags = 0, padding = 0 }) {
  const body = flatten(frames).concat(new Array(padding).fill(0));
  return Uint8Array.from(flatten([
    latin1Bytes('ID3'), [major, 0x00, flags], synchsafe32(body.length), body
  ]));
}

function mp4Atom(type, payloadParts) {
  const payload = flatten(payloadParts);
  return flatten([u32(8 + payload.length), latin1Bytes(type), payload]);
}

/** Same atom with a 64-bit size field (header size 1 => 16-byte header). */
function mp4Atom64(type, payloadParts) {
  const payload = flatten(payloadParts);
  const total = 16 + payload.length;
  return flatten([u32(1), latin1Bytes(type), u32(0), u32(total), payload]);
}

/** 'data' atom: version(1) + type indicator(3) + locale(4) + payload. */
function mp4DataAtom(typeCode, image) {
  return mp4Atom('data', [[
    0x00,
    (typeCode >>> 16) & 0xff,
    (typeCode >>> 8) & 0xff,
    typeCode & 0xff,
    0x00, 0x00, 0x00, 0x00
  ], image]);
}

function mp4File({ image = JPEG_BYTES, typeCode = 13, extraAtoms = [] } = {}) {
  const covr = mp4Atom('covr', [mp4DataAtom(typeCode, image)]);
  const ilst = mp4Atom('ilst', [covr, ...extraAtoms]);
  const meta = mp4Atom('meta', [[0x00, 0x00, 0x00, 0x00], ilst]);
  const udta = mp4Atom('udta', [meta]);
  const moov = mp4Atom('moov', [udta]);
  const ftyp = mp4Atom('ftyp', [latin1Bytes('M4A '), u32(0)]);
  return Uint8Array.from(flatten([ftyp, moov]));
}

function bytesOf() {
  return Uint8Array.from(flatten(Array.from(arguments)));
}

async function blobBytes(blob) {
  return Array.from(new Uint8Array(await blob.arrayBuffer()));
}

/* -------------------------------------------------------------------------
 * UMD wrapper
 * ---------------------------------------------------------------------- */

test('UMD: module.exports works in Node and window.PlayerCore in a browser-like global', () => {
  assert.equal(typeof core, 'object');
  assert.equal(typeof core.formatTime, 'function');

  const REQUIRED_FUNCTIONS = [
    'formatTime', 'parseTrackName', 'isSupportedAudioFile', 'buildShuffledOrder',
    'resolveNext', 'resolvePrev', 'clampVolume', 'parseSettings', 'serializeSettings',
    'mapKeyToAction', 'filterTracks', 'sortTracks', 'moveTrack', 'parseM3U',
    'serializeM3U', 'makeTrackId', 'normalizeStoredTrack', 'extractCoverArtFromBytes',
    'enqueueTrack', 'dequeueTrack', 'recordHistory', 'popHistory'
  ];
  for (const name of REQUIRED_FUNCTIONS) {
    assert.equal(typeof core[name], 'function', `${name} should be exported`);
  }

  const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'player-core.js'), 'utf8');
  const sandbox = {};
  sandbox.window = sandbox; // globalThis === window in a browser
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'player-core.js' });

  assert.equal(typeof sandbox.PlayerCore, 'object');
  assert.equal(typeof sandbox.PlayerCore.formatTime, 'function');
  assert.equal(sandbox.PlayerCore.SETTINGS_KEY, 'music-player-settings.v1');
  // The browser build must not see a CommonJS module object.
  assert.equal(sandbox.module, undefined);
});

test('constants match the documented contract', () => {
  assert.equal(core.SETTINGS_KEY, 'music-player-settings.v1');
  assert.equal(core.DB_NAME, 'music-player-library');
  assert.equal(core.DB_VERSION, 1);
  assert.equal(core.DB_STORE, 'tracks');
  assert.equal(core.HISTORY_LIMIT, 50);
  assert.deepEqual(core.REPEAT_MODES, ['off', 'all', 'one']);
  assert.deepEqual(core.SORT_KEYS, ['title', 'artist', 'duration', 'order']);
  assert.deepEqual(core.SORT_DIRECTIONS, ['asc', 'desc', 'none']);
  assert.equal(core.CROSSFADE_SECONDS, 3);
});

/* -------------------------------------------------------------------------
 * formatTime
 * ---------------------------------------------------------------------- */

test('formatTime renders m:ss and h:mm:ss', () => {
  assert.equal(core.formatTime(0), '0:00');
  assert.equal(core.formatTime(5), '0:05');
  assert.equal(core.formatTime(59), '0:59');
  assert.equal(core.formatTime(60), '1:00');
  assert.equal(core.formatTime(61), '1:01');
  assert.equal(core.formatTime(90), '1:30');
  assert.equal(core.formatTime(600), '10:00');
  assert.equal(core.formatTime(3599), '59:59');
  assert.equal(core.formatTime(3600), '1:00:00');
  assert.equal(core.formatTime(3661), '1:01:01');
  assert.equal(core.formatTime(36000), '10:00:00');
});

test('formatTime floors fractional seconds and survives bad input', () => {
  assert.equal(core.formatTime(59.99), '0:59');
  assert.equal(core.formatTime('90'), '1:30');
  assert.equal(core.formatTime('  42  '), '0:42');
  assert.equal(core.formatTime(NaN), '0:00');
  assert.equal(core.formatTime(Infinity), '0:00');
  assert.equal(core.formatTime(-10), '0:00');
  assert.equal(core.formatTime(undefined), '0:00');
  assert.equal(core.formatTime(null), '0:00');
  assert.equal(core.formatTime(''), '0:00');
  assert.equal(core.formatTime({}), '0:00');
});

/* -------------------------------------------------------------------------
 * parseTrackName
 * ---------------------------------------------------------------------- */

test('parseTrackName splits "Artist - Title" and drops the extension', () => {
  assert.deepEqual(core.parseTrackName('Daft Punk - Around the World.mp3'),
    { title: 'Around the World', artist: 'Daft Punk' });
  assert.deepEqual(core.parseTrackName('song.ogg'), { title: 'song', artist: '' });
  assert.deepEqual(core.parseTrackName('No Extension'), { title: 'No Extension', artist: '' });
});

test('parseTrackName strips leading track numbers', () => {
  assert.deepEqual(core.parseTrackName('01 - Artist - Title.mp3'),
    { title: 'Title', artist: 'Artist' });
  assert.deepEqual(core.parseTrackName('01. Artist - Title.flac'),
    { title: 'Title', artist: 'Artist' });
  assert.deepEqual(core.parseTrackName('7) Artist - Title.wav'),
    { title: 'Title', artist: 'Artist' });
  assert.deepEqual(core.parseTrackName('12 Artist - Title.m4a'),
    { title: 'Title', artist: 'Artist' });
  // A four digit year is not a track number.
  assert.deepEqual(core.parseTrackName('1979 - Smashing Pumpkins.mp3'),
    { title: 'Smashing Pumpkins', artist: '1979' });
});

test('parseTrackName handles underscores, paths, extra dashes and empty input', () => {
  assert.deepEqual(core.parseTrackName('Artist_-_Title.mp3'),
    { title: 'Title', artist: 'Artist' });
  assert.deepEqual(core.parseTrackName('music/album/01 - A - B.mp3'),
    { title: 'B', artist: 'A' });
  assert.deepEqual(core.parseTrackName('C:\\music\\01 - A - B.mp3'),
    { title: 'B', artist: 'A' });
  assert.deepEqual(core.parseTrackName('Artist - Title - Live Remix.mp3'),
    { title: 'Title - Live Remix', artist: 'Artist' });
  assert.deepEqual(core.parseTrackName('  spaced   out  .mp3'),
    { title: 'spaced out', artist: '' });
  assert.deepEqual(core.parseTrackName(''), { title: '', artist: '' });
  assert.deepEqual(core.parseTrackName(null), { title: '', artist: '' });
  assert.deepEqual(core.parseTrackName(undefined), { title: '', artist: '' });
  assert.deepEqual(core.parseTrackName(42), { title: '', artist: '' });
});

test('parseTrackName only strips recognised audio extensions', () => {
  assert.deepEqual(core.parseTrackName('released.2024'), { title: 'released.2024', artist: '' });
  assert.deepEqual(core.parseTrackName('notes.txt'), { title: 'notes.txt', artist: '' });
});

/* -------------------------------------------------------------------------
 * isSupportedAudioFile
 * ---------------------------------------------------------------------- */

test('isSupportedAudioFile accepts audio extensions and audio/* mime types', () => {
  for (const name of ['a.mp3', 'a.MP3', 'a.m4a', 'a.mp4', 'a.aac', 'a.wav', 'a.ogg',
    'a.oga', 'a.opus', 'a.flac', 'a.weba']) {
    assert.equal(core.isSupportedAudioFile(name), true, name);
  }
  assert.equal(core.isSupportedAudioFile({ name: 'track.MP3', type: '' }), true);
  assert.equal(core.isSupportedAudioFile({ name: 'clip', type: 'audio/mpeg' }), true);
  assert.equal(core.isSupportedAudioFile({ name: 'cover.jpg', type: 'image/jpeg' }), false);
  assert.equal(core.isSupportedAudioFile('notes.txt'), false);
  assert.equal(core.isSupportedAudioFile({ name: 'noext', type: 'video/mp4' }), false);
  assert.equal(core.isSupportedAudioFile(''), false);
  assert.equal(core.isSupportedAudioFile(null), false);
  assert.equal(core.isSupportedAudioFile(undefined), false);
  assert.equal(core.isSupportedAudioFile(7), false);
});

/* -------------------------------------------------------------------------
 * buildShuffledOrder
 * ---------------------------------------------------------------------- */

test('buildShuffledOrder returns a permutation of the track indices', () => {
  const order = core.buildShuffledOrder(5);
  assert.equal(order.length, 5);
  assert.deepEqual(order.slice().sort(), [0, 1, 2, 3, 4]);
});

test('buildShuffledOrder is deterministic with an injected random function', () => {
  const fixed = () => 0; // always swap with index 0 => reversed-ish but deterministic
  const order = core.buildShuffledOrder(4, fixed);
  assert.deepEqual(order, [1, 2, 3, 0]);
  assert.deepEqual(core.buildShuffledOrder(4, fixed), order);
});

test('buildShuffledOrder clamps odd random values and handles edge counts', () => {
  assert.deepEqual(core.buildShuffledOrder(0), []);
  assert.deepEqual(core.buildShuffledOrder(-3), []);
  assert.deepEqual(core.buildShuffledOrder('nope'), []);
  assert.deepEqual(core.buildShuffledOrder(1), [0]);
  const outOfRange = core.buildShuffledOrder(3, () => 42);
  assert.deepEqual(outOfRange.slice().sort(), [0, 1, 2]);
  const negative = core.buildShuffledOrder(3, () => -1);
  assert.deepEqual(negative.slice().sort(), [0, 1, 2]);
});

test('buildShuffledOrder also shuffles a copy when given an array', () => {
  const items = ['a', 'b', 'c'];
  const shuffled = core.buildShuffledOrder(items, () => 0);
  assert.deepEqual(items, ['a', 'b', 'c'], 'input must not be mutated');
  assert.deepEqual(shuffled.slice().sort(), ['a', 'b', 'c']);
});

/* -------------------------------------------------------------------------
 * resolveNext / resolvePrev
 * ---------------------------------------------------------------------- */

test('resolveNext walks forward and stops or wraps by repeat mode', () => {
  assert.equal(core.resolveNext({ index: 0, length: 3, repeatMode: 'off' }), 1);
  assert.equal(core.resolveNext({ index: 1, length: 3, repeatMode: 'off' }), 2);
  assert.equal(core.resolveNext({ index: 2, length: 3, repeatMode: 'off' }), -1);
  assert.equal(core.resolveNext({ index: 2, length: 3, repeatMode: 'all' }), 0);
  assert.equal(core.resolveNext({ index: 2, length: 3, repeatMode: 'one' }), 2);
});

test('resolveNext honours allowRepeatOne (manual next never replays)', () => {
  assert.equal(core.resolveNext({ index: 1, length: 3, repeatMode: 'one', allowRepeatOne: false }), 2);
  assert.equal(core.resolveNext({ index: 2, length: 3, repeatMode: 'one', allowRepeatOne: false }), 0);
  assert.equal(core.resolveNext({ index: 2, length: 3, repeatMode: 'off', allowRepeatOne: false }), -1);
});

test('resolveNext handles a single-track library', () => {
  assert.equal(core.resolveNext({ index: 0, length: 1, repeatMode: 'off' }), -1);
  assert.equal(core.resolveNext({ index: 0, length: 1, repeatMode: 'all' }), 0);
  assert.equal(core.resolveNext({ index: 0, length: 1, repeatMode: 'one' }), 0);
});

test('resolveNext starts from the top when nothing valid is playing', () => {
  assert.equal(core.resolveNext({ index: -1, length: 3, repeatMode: 'off' }), 0);
  assert.equal(core.resolveNext({ index: 9, length: 3, repeatMode: 'off' }), 0);
  assert.equal(core.resolveNext({ index: 1.5, length: 3, repeatMode: 'off' }), 0);
  assert.equal(core.resolveNext({ index: null, length: 3, repeatMode: 'off' }), 0);
  assert.equal(core.resolveNext({ index: 0, length: 0, repeatMode: 'all' }), -1);
  assert.equal(core.resolveNext({}), -1);
});

test('resolveNext follows shuffledOrder and wraps within it', () => {
  const shuffledOrder = [2, 0, 3, 1];
  assert.equal(core.resolveNext({ index: 2, length: 4, shuffle: true, shuffledOrder }), 0);
  assert.equal(core.resolveNext({ index: 0, length: 4, shuffle: true, shuffledOrder }), 3);
  assert.equal(core.resolveNext({ index: 1, length: 4, shuffle: true, shuffledOrder, repeatMode: 'off' }), -1);
  assert.equal(core.resolveNext({ index: 1, length: 4, shuffle: true, shuffledOrder, repeatMode: 'all' }), 2);
  assert.equal(core.resolveNext({ index: -1, length: 4, shuffle: true, shuffledOrder }), 2);
});

test('resolveNext discards invalid indices inside shuffledOrder', () => {
  const shuffledOrder = [5, 1, 7];
  assert.equal(core.resolveNext({ index: 1, length: 3, shuffle: true, shuffledOrder, repeatMode: 'off' }), -1);
  assert.equal(core.resolveNext({ index: 1, length: 3, shuffle: true, shuffledOrder, repeatMode: 'all' }), 1);
  assert.equal(core.resolveNext({ index: 9, length: 3, shuffle: true, shuffledOrder }), 1);
  // Stale order that no longer contains the current track: start at its head.
  assert.equal(core.resolveNext({ index: 0, length: 3, shuffle: true, shuffledOrder }), 1);
});

test('resolveNext ignores shuffle without a usable shuffledOrder', () => {
  assert.equal(core.resolveNext({ index: 0, length: 3, shuffle: true, shuffledOrder: [] }), 1);
  assert.equal(core.resolveNext({ index: 0, length: 3, shuffle: true }), 1);
  assert.equal(core.resolveNext({ index: 1, length: 3, shuffle: 'yes', shuffledOrder: [1, 0] }), 2);
});

test('resolvePrev walks backward and stops or wraps by repeat mode', () => {
  assert.equal(core.resolvePrev({ index: 2, length: 3, repeatMode: 'off' }), 1);
  assert.equal(core.resolvePrev({ index: 1, length: 3, repeatMode: 'off' }), 0);
  assert.equal(core.resolvePrev({ index: 0, length: 3, repeatMode: 'off' }), -1);
  assert.equal(core.resolvePrev({ index: 0, length: 3, repeatMode: 'all' }), 2);
  // Manual prev never replays the current track, even with repeat-one.
  assert.equal(core.resolvePrev({ index: 1, length: 3, repeatMode: 'one' }), 0);
  assert.equal(core.resolvePrev({ index: 0, length: 3, repeatMode: 'one' }), 2);
});

test('resolvePrev follows shuffledOrder backwards', () => {
  const shuffledOrder = [2, 0, 3, 1];
  assert.equal(core.resolvePrev({ index: 0, length: 4, shuffle: true, shuffledOrder }), 2);
  assert.equal(core.resolvePrev({ index: 1, length: 4, shuffle: true, shuffledOrder }), 3);
  assert.equal(core.resolvePrev({ index: 2, length: 4, shuffle: true, shuffledOrder, repeatMode: 'off' }), -1);
  assert.equal(core.resolvePrev({ index: 2, length: 4, shuffle: true, shuffledOrder, repeatMode: 'all' }), 1);
});

test('resolvePrev handles empty libraries and invalid indices', () => {
  assert.equal(core.resolvePrev({ index: 0, length: 0 }), -1);
  assert.equal(core.resolvePrev({ index: 9, length: 3, repeatMode: 'off' }), 2);
  assert.equal(core.resolvePrev({ index: -1, length: 3, repeatMode: 'all' }), 2);
  assert.equal(core.resolvePrev({}), -1);
  assert.equal(core.resolvePrev({ index: 1, length: 3, shuffle: true, shuffledOrder: [5, 9] }), -1);
  assert.equal(core.resolvePrev({ index: 9, length: 3, shuffle: true, shuffledOrder: [5, 1] }), 1);
});

test('resolveNext/resolvePrev treat unknown repeat modes as off', () => {
  assert.equal(core.resolveNext({ index: 2, length: 3, repeatMode: 'bogus' }), -1);
  assert.equal(core.resolvePrev({ index: 0, length: 3, repeatMode: 'bogus' }), -1);
  assert.equal(core.resolveNext({ index: 2, length: 3 }), -1);
});

test('resolveNext keeps repeat-one on the same track even when shuffling', () => {
  const shuffledOrder = [2, 0, 3, 1];
  assert.equal(core.resolveNext({
    index: 3, length: 4, repeatMode: 'one', shuffle: true, shuffledOrder
  }), 3);
  assert.equal(core.resolveNext({
    index: 3, length: 4, repeatMode: 'one', shuffle: true, shuffledOrder, allowRepeatOne: false
  }), 1);
});

/* -------------------------------------------------------------------------
 * clampVolume
 * ---------------------------------------------------------------------- */

test('clampVolume keeps values in 0..1 and rounds to hundredths', () => {
  assert.equal(core.clampVolume(0), 0);
  assert.equal(core.clampVolume(1), 1);
  assert.equal(core.clampVolume(0.5), 0.5);
  assert.equal(core.clampVolume(1.7), 1);
  assert.equal(core.clampVolume(-0.4), 0);
  assert.equal(core.clampVolume(0.1234), 0.12);
  assert.equal(core.clampVolume(0.5678), 0.57);
  assert.equal(core.clampVolume('0.35'), 0.35);
});

test('clampVolume falls back for unusable input', () => {
  assert.equal(core.clampVolume(undefined), 1);
  assert.equal(core.clampVolume(null), 1);
  assert.equal(core.clampVolume(''), 1);
  assert.equal(core.clampVolume('loud'), 1);
  assert.equal(core.clampVolume(NaN), 1);
  assert.equal(core.clampVolume(Infinity), 1);
  assert.equal(core.clampVolume(undefined, 0.4), 0.4);
  assert.equal(core.clampVolume('nope', 0.4), 0.4);
  assert.equal(core.clampVolume('nope', 5), 1);
  assert.equal(core.clampVolume('nope', -5), 0);
});

/* -------------------------------------------------------------------------
 * parseSettings / serializeSettings
 * ---------------------------------------------------------------------- */

const DEFAULT_SETTINGS = { volume: 1, muted: false, shuffle: false, repeatMode: 'off' };

test('parseSettings returns defaults for missing or malformed data', () => {
  assert.deepEqual(core.parseSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(core.parseSettings(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(core.parseSettings(''), DEFAULT_SETTINGS);
  assert.deepEqual(core.parseSettings('   '), DEFAULT_SETTINGS);
  assert.deepEqual(core.parseSettings('not json'), DEFAULT_SETTINGS);
  assert.deepEqual(core.parseSettings('null'), DEFAULT_SETTINGS);
  assert.deepEqual(core.parseSettings('[1,2,3]'), DEFAULT_SETTINGS);
  assert.deepEqual(core.parseSettings('42'), DEFAULT_SETTINGS);
  assert.deepEqual(core.parseSettings({}), DEFAULT_SETTINGS);
});

test('parseSettings normalises every field', () => {
  const parsed = core.parseSettings(JSON.stringify({
    volume: 2, muted: 'yes', shuffle: 1, repeatMode: 'shuffle'
  }));
  assert.deepEqual(parsed, { volume: 1, muted: false, shuffle: false, repeatMode: 'off' });

  const good = core.parseSettings({ volume: '0.25', muted: true, shuffle: true, repeatMode: 'one' });
  assert.deepEqual(good, { volume: 0.25, muted: true, shuffle: true, repeatMode: 'one' });

  const clamped = core.parseSettings({ volume: -3, repeatMode: 'all' });
  assert.deepEqual(clamped, { volume: 0, muted: false, shuffle: false, repeatMode: 'all' });
});

test('serializeSettings round-trips through parseSettings', () => {
  const settings = { volume: 0.35, muted: true, shuffle: true, repeatMode: 'all' };
  const serialized = core.serializeSettings(settings);
  assert.equal(serialized, '{"volume":0.35,"muted":true,"shuffle":true,"repeatMode":"all"}');
  assert.deepEqual(core.parseSettings(serialized), settings);

  // Garbage in, valid JSON out.
  const messy = core.serializeSettings({ volume: 'loud', muted: 'yep', repeatMode: 'nope' });
  assert.deepEqual(core.parseSettings(messy), DEFAULT_SETTINGS);
  assert.deepEqual(core.parseSettings(core.serializeSettings(null)), DEFAULT_SETTINGS);
});

/* -------------------------------------------------------------------------
 * mapKeyToAction
 * ---------------------------------------------------------------------- */

test('mapKeyToAction maps transport and seek keys', () => {
  assert.equal(core.mapKeyToAction(' '), 'play-pause');
  assert.equal(core.mapKeyToAction('Space'), 'play-pause');
  assert.equal(core.mapKeyToAction('k'), 'play-pause');
  assert.equal(core.mapKeyToAction('ArrowRight'), 'seek-forward');
  assert.equal(core.mapKeyToAction('ArrowLeft'), 'seek-backward');
  assert.equal(core.mapKeyToAction('ArrowUp'), 'volume-up');
  assert.equal(core.mapKeyToAction('ArrowDown'), 'volume-down');
  assert.equal(core.mapKeyToAction('m'), 'mute');
  assert.equal(core.mapKeyToAction('M'), 'mute');
  assert.equal(core.mapKeyToAction('n'), 'next');
  assert.equal(core.mapKeyToAction('p'), 'prev');
  assert.equal(core.mapKeyToAction('s'), 'shuffle');
  assert.equal(core.mapKeyToAction('r'), 'repeat');
  assert.equal(core.mapKeyToAction('MediaPlayPause'), 'play-pause');
});

test('mapKeyToAction ignores unrelated keys, chords and form controls', () => {
  assert.equal(core.mapKeyToAction('q'), null);
  assert.equal(core.mapKeyToAction(''), null);
  assert.equal(core.mapKeyToAction(undefined), null);
  assert.equal(core.mapKeyToAction({ key: 'n', ctrlKey: true }), null);
  assert.equal(core.mapKeyToAction({ key: 'n', metaKey: true }), null);
  assert.equal(core.mapKeyToAction({ key: 'n', altKey: true }), null);
  assert.equal(core.mapKeyToAction('n', { ctrlKey: true }), null);
  assert.equal(core.mapKeyToAction({ key: 'n', target: { tagName: 'INPUT', type: 'text' } }), null);
  assert.equal(core.mapKeyToAction({ key: 'n', target: { tagName: 'TEXTAREA' } }), null);
  assert.equal(core.mapKeyToAction({ key: 'n', target: { tagName: 'BUTTON' } }), null);
  assert.equal(core.mapKeyToAction({ key: 'n', target: { isContentEditable: true } }), null);
  assert.equal(core.mapKeyToAction({ key: 'n', target: { tagName: 'BODY' } }), 'next');
  assert.equal(core.mapKeyToAction({ key: 'k', repeat: true }), null);
  assert.equal(core.mapKeyToAction({ key: 'ArrowUp', repeat: true }), 'volume-up');
});

/* -------------------------------------------------------------------------
 * filterTracks
 * ---------------------------------------------------------------------- */

const LIBRARY = [
  { id: 'a', name: '01 - Daft Punk - One More Time.mp3', title: 'One More Time', artist: 'Daft Punk' },
  { id: 'b', name: '02 - Air - La Femme.mp3', title: 'La Femme', artist: 'Air' },
  { id: 'c', name: 'clip.wav', title: '', artist: '' }
];

test('filterTracks matches title, artist and file name case-insensitively', () => {
  assert.deepEqual(core.filterTracks(LIBRARY, 'daft').map((t) => t.id), ['a']);
  assert.deepEqual(core.filterTracks(LIBRARY, 'FEMME').map((t) => t.id), ['b']);
  assert.deepEqual(core.filterTracks(LIBRARY, 'clip').map((t) => t.id), ['c']);
  assert.deepEqual(core.filterTracks(LIBRARY, 'air').map((t) => t.id), ['b']);
  assert.deepEqual(core.filterTracks(LIBRARY, 'zzz'), []);
});

test('filterTracks returns a copy for empty queries and tolerates junk', () => {
  const all = core.filterTracks(LIBRARY, '   ');
  assert.equal(all.length, 3);
  assert.notEqual(all, LIBRARY, 'must be a new array');
  assert.equal(core.filterTracks(LIBRARY, '').length, 3);
  assert.equal(core.filterTracks(LIBRARY, null).length, 3);
  assert.equal(core.filterTracks(LIBRARY, 42).length, 3);
  assert.deepEqual(core.filterTracks(null, 'x'), []);
  assert.deepEqual(core.filterTracks([null, { title: 'x' }], 'x').length, 1);
});

/* -------------------------------------------------------------------------
 * sortTracks
 * ---------------------------------------------------------------------- */

const SORTABLE = [
  { id: 'a', title: 'Beta', artist: 'Zed', duration: 300, order: 0, name: 'b.mp3' },
  { id: 'b', title: 'alpha', artist: 'Amy', duration: 100, order: 1, name: 'a.mp3' },
  { id: 'c', title: 'Gamma', artist: 'mia', duration: 200, order: 2, name: 'c.mp3' },
  { id: 'd', title: 'beta', artist: 'Amy', duration: 100, order: 3, name: 'd.mp3' }
];

function idsOf(tracks) {
  return tracks.map((track) => track.id);
}

test('sortTracks sorts by title in both directions', () => {
  assert.deepEqual(idsOf(core.sortTracks(SORTABLE, 'title', 'asc')), ['b', 'a', 'd', 'c']);
  assert.deepEqual(idsOf(core.sortTracks(SORTABLE, 'title', 'desc')), ['c', 'a', 'd', 'b']);
});

test('sortTracks sorts by artist, duration and order', () => {
  assert.deepEqual(idsOf(core.sortTracks(SORTABLE, 'artist', 'asc')), ['b', 'd', 'c', 'a']);
  assert.deepEqual(idsOf(core.sortTracks(SORTABLE, 'duration', 'asc')), ['b', 'd', 'c', 'a']);
  assert.deepEqual(idsOf(core.sortTracks(SORTABLE, 'duration', 'desc')), ['a', 'c', 'b', 'd']);
  assert.deepEqual(idsOf(core.sortTracks(SORTABLE, 'order', 'desc')), ['d', 'c', 'b', 'a']);
  assert.deepEqual(idsOf(core.sortTracks(SORTABLE, 'order', 'asc')), ['a', 'b', 'c', 'd']);
});

test('sortTracks is stable for ties in both directions', () => {
  const ties = [
    { id: '1', title: 'Same', duration: 10 },
    { id: '2', title: 'same', duration: 10 },
    { id: '3', title: 'SAME', duration: 10 }
  ];
  assert.deepEqual(idsOf(core.sortTracks(ties, 'title', 'asc')), ['1', '2', '3']);
  assert.deepEqual(idsOf(core.sortTracks(ties, 'title', 'desc')), ['1', '2', '3']);
  assert.deepEqual(idsOf(core.sortTracks(ties, 'duration', 'desc')), ['1', '2', '3']);
});

test('sortTracks returns a copy for "none" and unknown keys, without mutating input', () => {
  const before = idsOf(SORTABLE);
  assert.deepEqual(idsOf(core.sortTracks(SORTABLE, 'title', 'none')), before);
  assert.deepEqual(idsOf(core.sortTracks(SORTABLE, 'title', 'sideways')), before);
  assert.deepEqual(idsOf(core.sortTracks(SORTABLE, 'album', 'asc')), before);
  assert.deepEqual(idsOf(SORTABLE), before, 'input array must not be reordered');
  assert.notEqual(core.sortTracks(SORTABLE, 'title', 'none'), SORTABLE);
  assert.deepEqual(core.sortTracks(null, 'title', 'asc'), []);
  assert.deepEqual(core.sortTracks(undefined, 'title', 'asc'), []);
});

test('sortTracks falls back to the file name and treats unknown durations as 0', () => {
  const tracks = [
    { id: 'x', name: 'zz.mp3' },
    { id: 'y', title: 'aa' },
    { id: 'z', title: 'mm', duration: NaN }
  ];
  assert.deepEqual(idsOf(core.sortTracks(tracks, 'title', 'asc')), ['y', 'z', 'x']);
  assert.deepEqual(idsOf(core.sortTracks(tracks, 'duration', 'asc')), ['x', 'y', 'z']);
});

test('sortTracks compares titles with embedded numbers numerically', () => {
  const tracks = [
    { id: 'a', title: 'Track 10' },
    { id: 'b', title: 'Track 2' },
    { id: 'c', title: 'Track 1' },
    { id: 'd', title: 'track 3' }
  ];
  assert.deepEqual(idsOf(core.sortTracks(tracks, 'title', 'asc')), ['c', 'b', 'd', 'a']);
  assert.deepEqual(idsOf(core.sortTracks(tracks, 'title', 'desc')), ['a', 'd', 'b', 'c']);
});

/* -------------------------------------------------------------------------
 * moveTrack
 * ---------------------------------------------------------------------- */

test('moveTrack reorders without mutating the input', () => {
  const list = ['a', 'b', 'c', 'd'];
  assert.deepEqual(core.moveTrack(list, 0, 2), ['b', 'c', 'a', 'd']);
  assert.deepEqual(core.moveTrack(list, 3, 0), ['d', 'a', 'b', 'c']);
  assert.deepEqual(core.moveTrack(list, 1, 3), ['a', 'c', 'd', 'b']);
  assert.deepEqual(list, ['a', 'b', 'c', 'd']);
});

test('moveTrack clamps targets and ignores invalid sources', () => {
  const list = ['a', 'b', 'c', 'd'];
  assert.deepEqual(core.moveTrack(list, 0, 99), ['b', 'c', 'd', 'a']);
  assert.deepEqual(core.moveTrack(list, 0, -5), ['a', 'b', 'c', 'd']);
  assert.deepEqual(core.moveTrack(list, 2, 2), list);
  assert.deepEqual(core.moveTrack(list, 9, 0), list);
  assert.deepEqual(core.moveTrack(list, -1, 0), list);
  assert.deepEqual(core.moveTrack(list, 1.5, 0), list);
  assert.deepEqual(core.moveTrack(null, 0, 1), []);
  assert.deepEqual(core.moveTrack(list, 1, 'x'), list);
});

/* -------------------------------------------------------------------------
 * parseM3U / serializeM3U
 * ---------------------------------------------------------------------- */

test('parseM3U reads extended playlists with original paths', () => {
  const text = [
    '#EXTM3U',
    '#EXTINF:123,Artist - Title',
    '01 - Artist - Title.mp3',
    '',
    '# a comment',
    'music/Another Song.wav',
    ''
  ].join('\n');

  const entries = core.parseM3U(text);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], {
    path: '01 - Artist - Title.mp3',
    name: '01 - Artist - Title.mp3',
    duration: 123,
    title: 'Title',
    artist: 'Artist'
  });
  assert.equal(entries[1].name, 'Another Song.wav');
  assert.equal(entries[1].duration, null);
});

test('parseM3U handles CRLF, BOM, unknown lengths and empty input', () => {
  const text = '\uFEFF#EXTM3U\r\n#EXTINF:-1,no artist\r\ntrack.mp3\r\n';
  const entries = core.parseM3U(text);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'track.mp3');
  assert.equal(entries[0].duration, null);
  assert.equal(entries[0].title, 'no artist');
  assert.equal(entries[0].artist, '');

  assert.deepEqual(core.parseM3U(''), []);
  assert.deepEqual(core.parseM3U('   '), []);
  assert.deepEqual(core.parseM3U(null), []);
  assert.deepEqual(core.parseM3U(42), []);
  assert.deepEqual(core.parseM3U('#EXTM3U\n#EXTINF:10,Only meta'), []);
});

test('parseM3U keeps duplicate entries and plain paths in order', () => {
  const entries = core.parseM3U('b.mp3\na.mp3\nb.mp3');
  assert.deepEqual(entries.map((entry) => entry.name), ['b.mp3', 'a.mp3', 'b.mp3']);
  const windows = core.parseM3U('C:\\Music\\01 - A - B.mp3');
  assert.equal(windows[0].name, '01 - A - B.mp3');
});

test('serializeM3U writes #EXTM3U/#EXTINF plus the original file name', () => {
  const tracks = [
    { name: '01 - Daft Punk - One More Time.mp3', title: 'One More Time', artist: 'Daft Punk', duration: 320.4 },
    { name: 'clip.wav', title: 'Clip', artist: '', duration: 0 }
  ];
  const text = core.serializeM3U(tracks);
  assert.equal(text,
    '#EXTM3U\n' +
    '#EXTINF:320,Daft Punk - One More Time\n' +
    '01 - Daft Punk - One More Time.mp3\n' +
    '#EXTINF:-1,Clip\n' +
    'clip.wav\n');

  const roundTripped = core.parseM3U(text);
  assert.deepEqual(roundTripped.map((entry) => entry.name),
    ['01 - Daft Punk - One More Time.mp3', 'clip.wav']);
  assert.equal(roundTripped[0].duration, 320);
});

test('serializeM3U handles empty and partial data', () => {
  assert.equal(core.serializeM3U([]), '#EXTM3U\n');
  assert.equal(core.serializeM3U(null), '#EXTM3U\n');
  assert.equal(core.serializeM3U([null, { title: 'Solo' }]),
    '#EXTM3U\n#EXTINF:-1,Solo\nSolo\n');
});

/* -------------------------------------------------------------------------
 * makeTrackId / normalizeStoredTrack
 * ---------------------------------------------------------------------- */

test('makeTrackId returns unique string ids', () => {
  const ids = new Set();
  for (let i = 0; i < 500; i += 1) {
    const id = core.makeTrackId();
    assert.equal(typeof id, 'string');
    assert.ok(id.length > 3);
    ids.add(id);
  }
  assert.equal(ids.size, 500);
  // An explicit timestamp keeps ids readable and still distinct.
  const fixed = core.makeTrackId(1700000000000);
  assert.match(fixed, /^t[0-9a-z]+-/);
  assert.notEqual(core.makeTrackId(1700000000000), fixed);
});

test('normalizeStoredTrack rebuilds a usable track from an IndexedDB record', () => {
  const blob = new Blob([Uint8Array.from(JPEG_BYTES)], { type: 'audio/mpeg' });
  const coverBlob = new Blob([Uint8Array.from(PNG_BYTES)], { type: 'image/png' });

  const track = core.normalizeStoredTrack({
    id: 'abc',
    name: '01 - Air - La Femme.mp3',
    title: '',
    artist: '',
    duration: 205.5,
    type: 'audio/mpeg',
    blob,
    coverBlob,
    order: 4
  }, 9);

  assert.deepEqual(track, {
    id: 'abc',
    file: null,
    name: '01 - Air - La Femme.mp3',
    title: 'La Femme',
    artist: 'Air',
    duration: 205.5,
    type: 'audio/mpeg',
    blob,
    coverBlob,
    order: 4,
    url: null,
    coverUrl: null
  });
});

test('normalizeStoredTrack rejects broken records and falls back gracefully', () => {
  const blob = new Blob([Uint8Array.from(JPEG_BYTES)], { type: 'audio/mpeg' });
  assert.equal(core.normalizeStoredTrack(null), null);
  assert.equal(core.normalizeStoredTrack({}), null);
  assert.equal(core.normalizeStoredTrack({ id: 'x' }), null);
  assert.equal(core.normalizeStoredTrack({ id: 'x', blob: 'not a blob' }), null);
  assert.equal(core.normalizeStoredTrack({ blob }), null);

  const minimal = core.normalizeStoredTrack({ id: 'x', name: 'Song.mp3', blob }, 7);
  assert.equal(minimal.title, 'Song');
  assert.equal(minimal.artist, '');
  assert.equal(minimal.duration, 0);
  assert.equal(minimal.type, 'audio/mpeg', 'type falls back to the blob mime');
  assert.equal(minimal.coverBlob, null);
  assert.equal(minimal.order, 7);

  const weird = core.normalizeStoredTrack({
    id: '  y  ', name: 'a.mp3', blob, duration: 'nope', order: -2, coverBlob: 'nope'
  });
  assert.equal(weird.id, 'y');
  assert.equal(weird.duration, 0);
  assert.equal(weird.order, 0);
  assert.equal(weird.coverBlob, null);
});

/* -------------------------------------------------------------------------
 * extractCoverArtFromBytes
 * ---------------------------------------------------------------------- */

test('extractCoverArtFromBytes reads an ID3v2.3 APIC frame', async () => {
  const tag = id3Tag({
    major: 3,
    frames: [
      id3Frame('TIT2', [0x00, ...latin1Bytes('Title')], 3),
      id3Frame('APIC', apicPayload({ mime: 'image/jpeg', description: latin1Bytes('front') }), 3)
    ]
  });

  const result = core.extractCoverArtFromBytes(tag);
  assert.ok(result, 'cover should be found');
  assert.equal(result.mime, 'image/jpeg');
  assert.ok(result.blob instanceof Blob);
  assert.equal(result.blob.type, 'image/jpeg');
  assert.equal(result.blob.size, JPEG_BYTES.length);
  assert.deepEqual(await blobBytes(result.blob), JPEG_BYTES);
});

test('extractCoverArtFromBytes reads ID3v2.4 synchsafe frames and PNG art', async () => {
  const tag = id3Tag({
    major: 4,
    frames: [id3Frame('APIC', apicPayload({ mime: 'image/png', image: PNG_BYTES }), 4)],
    padding: 32
  });

  const result = core.extractCoverArtFromBytes(tag);
  assert.ok(result);
  assert.equal(result.mime, 'image/png');
  assert.deepEqual(await blobBytes(result.blob), PNG_BYTES);
});

test('extractCoverArtFromBytes handles UTF-16 descriptions and sniffing', async () => {
  const utf16Description = [0xff, 0xfe, 0x41, 0x00]; // BOM + 'A'; the payload adds the 00 00 terminator
  const tag = id3Tag({
    major: 3,
    frames: [id3Frame('APIC', apicPayload({
      mime: 'image/jpeg',
      encoding: 1,
      description: utf16Description,
      image: PNG_BYTES // declared jpeg, actually png: magic bytes win
    }), 3)]
  });

  const result = core.extractCoverArtFromBytes(tag);
  assert.ok(result);
  assert.equal(result.mime, 'image/png');
  assert.deepEqual(await blobBytes(result.blob), PNG_BYTES);
});

test('extractCoverArtFromBytes reads an MP4 covr atom', async () => {
  const jpeg = core.extractCoverArtFromBytes(mp4File({ image: JPEG_BYTES, typeCode: 13 }));
  assert.ok(jpeg);
  assert.equal(jpeg.mime, 'image/jpeg');
  assert.deepEqual(await blobBytes(jpeg.blob), JPEG_BYTES);

  const png = core.extractCoverArtFromBytes(mp4File({ image: PNG_BYTES, typeCode: 14 }));
  assert.ok(png);
  assert.equal(png.mime, 'image/png');
  assert.deepEqual(await blobBytes(png.blob), PNG_BYTES);
});

test('extractCoverArtFromBytes returns null for unsupported or broken input', () => {
  assert.equal(core.extractCoverArtFromBytes(null), null);
  assert.equal(core.extractCoverArtFromBytes(undefined), null);
  assert.equal(core.extractCoverArtFromBytes('not bytes'), null);
  assert.equal(core.extractCoverArtFromBytes(new Uint8Array(0)), null);
  assert.equal(core.extractCoverArtFromBytes(bytesOf(new Array(40).fill(7))), null);

  // ID3v2.2 (PIC frames) is out of scope for v1.
  const v22 = id3Tag({ major: 2, frames: [] });
  assert.equal(core.extractCoverArtFromBytes(v22), null);

  // Tag without any APIC frame.
  const noArt = id3Tag({ major: 3, frames: [id3Frame('TIT2', [0x00, 0x41], 3)] });
  assert.equal(core.extractCoverArtFromBytes(noArt), null);

  // APIC with a truncated payload.
  const truncated = id3Tag({ major: 3, frames: [id3Frame('APIC', [0x00, 0x69], 3)] });
  assert.equal(core.extractCoverArtFromBytes(truncated), null);

  // MP4 file without a covr atom.
  const emptyMp4 = Uint8Array.from(flatten([
    mp4Atom('ftyp', [latin1Bytes('M4A '), u32(0)]),
    mp4Atom('moov', [mp4Atom('udta', [mp4Atom('meta', [[0, 0, 0, 0], mp4Atom('ilst', [
      mp4Atom('\u00a9nam', [mp4DataAtom(1, [0x41, 0x42, 0x43])])
    ])])])])
  ]));
  assert.equal(core.extractCoverArtFromBytes(emptyMp4), null);
});

test('extractCoverArtFromBytes accepts ArrayBuffer and DataView input', async () => {
  const tag = id3Tag({ major: 3, frames: [id3Frame('APIC', apicPayload({}), 3)] });
  const buffer = tag.buffer.slice(tag.byteOffset, tag.byteOffset + tag.byteLength);

  const fromBuffer = core.extractCoverArtFromBytes(buffer);
  assert.ok(fromBuffer);
  assert.deepEqual(await blobBytes(fromBuffer.blob), JPEG_BYTES);

  const fromView = core.extractCoverArtFromBytes(new DataView(buffer));
  assert.ok(fromView);
  assert.deepEqual(await blobBytes(fromView.blob), JPEG_BYTES);
});

test('extractCoverArtFromBytes undoes tag-level unsynchronisation', async () => {
  const body = unsynchronise(flatten([id3Frame('APIC', apicPayload({}), 3)]));
  const tag = id3Tag({ major: 3, flags: 0x80, frames: [body] });

  const result = core.extractCoverArtFromBytes(tag);
  assert.ok(result, 'unsynchronised tags must still yield the picture');
  assert.equal(result.mime, 'image/jpeg');
  assert.deepEqual(await blobBytes(result.blob), JPEG_BYTES);
});

test('extractCoverArtFromBytes skips ID3v2.3 and v2.4 extended headers', async () => {
  // v2.3: plain 32-bit size that excludes the size field itself (+ 2 flags + 4 padding bytes).
  const extended3 = flatten([u32(6), [0x00, 0x00], u32(0)]);
  const v3 = id3Tag({
    major: 3,
    flags: 0x40,
    frames: [extended3, id3Frame('APIC', apicPayload({}), 3)]
  });
  const fromV3 = core.extractCoverArtFromBytes(v3);
  assert.ok(fromV3, 'v2.3 extended header must be skipped');
  assert.deepEqual(await blobBytes(fromV3.blob), JPEG_BYTES);

  // v2.4: synchsafe size that includes itself (1 flag byte + 1 flags byte).
  const extended4 = flatten([synchsafe32(6), [0x01, 0x00]]);
  const v4 = id3Tag({
    major: 4,
    flags: 0x40,
    frames: [extended4, id3Frame('APIC', apicPayload({ mime: 'image/png', image: PNG_BYTES }), 4)]
  });
  const fromV4 = core.extractCoverArtFromBytes(v4);
  assert.ok(fromV4, 'v2.4 extended header must be skipped');
  assert.equal(fromV4.mime, 'image/png');
  assert.deepEqual(await blobBytes(fromV4.blob), PNG_BYTES);
});

test('extractCoverArtFromBytes honours v2.4 frame format flags', async () => {
  const payload = apicPayload({});

  // 0x01 data length indicator: 4 synchsafe bytes before the frame body.
  const withLength = id3Tag({
    major: 4,
    frames: [id3Frame('APIC', flatten([synchsafe32(payload.length), payload]), 4, [0x00, 0x01])]
  });
  const fromLength = core.extractCoverArtFromBytes(withLength);
  assert.ok(fromLength, 'data length indicator must be skipped');
  assert.deepEqual(await blobBytes(fromLength.blob), JPEG_BYTES);

  // 0x40 grouping identity: 1 byte group id before the frame body.
  const withGroup = id3Tag({
    major: 4,
    frames: [id3Frame('APIC', flatten([[0x07], payload]), 4, [0x00, 0x40])]
  });
  const fromGroup = core.extractCoverArtFromBytes(withGroup);
  assert.ok(fromGroup, 'group id must be skipped');
  assert.deepEqual(await blobBytes(fromGroup.blob), JPEG_BYTES);

  // 0x02 frame-level unsynchronisation.
  const withUnsync = id3Tag({
    major: 4,
    frames: [id3Frame('APIC', unsynchronise(payload), 4, [0x00, 0x02])]
  });
  const fromUnsync = core.extractCoverArtFromBytes(withUnsync);
  assert.ok(fromUnsync, 'frame-level unsynchronisation must be undone');
  assert.deepEqual(await blobBytes(fromUnsync.blob), JPEG_BYTES);
});

test('extractCoverArtFromBytes skips compressed or encrypted APIC frames', () => {
  const v3Compressed = id3Tag({
    major: 3,
    frames: [id3Frame('APIC', apicPayload({}), 3, [0x00, 0x80])]
  });
  assert.equal(core.extractCoverArtFromBytes(v3Compressed), null);

  const v3Encrypted = id3Tag({
    major: 3,
    frames: [id3Frame('APIC', apicPayload({}), 3, [0x00, 0x40])]
  });
  assert.equal(core.extractCoverArtFromBytes(v3Encrypted), null);

  const v4Compressed = id3Tag({
    major: 4,
    frames: [id3Frame('APIC', apicPayload({}), 4, [0x00, 0x08])]
  });
  assert.equal(core.extractCoverArtFromBytes(v4Compressed), null);

  // A readable APIC after the unreadable one is still found.
  const recovered = id3Tag({
    major: 3,
    frames: [
      id3Frame('APIC', apicPayload({}), 3, [0x00, 0x80]),
      id3Frame('APIC', apicPayload({}), 3)
    ]
  });
  assert.ok(core.extractCoverArtFromBytes(recovered));
});

test('extractCoverArtFromBytes rejects payloads that are not images', () => {
  // No usable MIME type and no image magic bytes: a junk blob would only break
  // the cover art, so the parser reports "no cover" instead.
  const noMime = id3Tag({
    major: 3,
    frames: [id3Frame('APIC', apicPayload({ mime: '', image: [0xde, 0xad, 0xbe, 0xef, 0x01] }), 3)]
  });
  assert.equal(core.extractCoverArtFromBytes(noMime), null);

  // A declared image MIME with a similarly opaque payload is still accepted
  // (some encoders write non-standard headers we cannot sniff).
  const declaredOnly = core.extractCoverArtFromBytes(id3Tag({
    major: 3,
    frames: [id3Frame('APIC', apicPayload({ mime: 'image/webp', image: [0x01, 0x02, 0x03, 0x04] }), 3)]
  }));
  assert.ok(declaredOnly);
  assert.equal(declaredOnly.mime, 'image/webp');
});

test('extractCoverArtFromBytes reads MP4 atoms with 64-bit sizes', async () => {
  const covr = mp4Atom('covr', [mp4DataAtom(13, JPEG_BYTES)]);
  const ilst = mp4Atom('ilst', [covr]);
  const meta = mp4Atom('meta', [[0x00, 0x00, 0x00, 0x00], ilst]);
  const udta = mp4Atom('udta', [meta]);
  const file = Uint8Array.from(flatten([
    mp4Atom('ftyp', [latin1Bytes('M4A '), u32(0)]),
    mp4Atom64('moov', [udta])
  ]));

  const result = core.extractCoverArtFromBytes(file);
  assert.ok(result);
  assert.equal(result.mime, 'image/jpeg');
  assert.deepEqual(await blobBytes(result.blob), JPEG_BYTES);
});

/* -------------------------------------------------------------------------
 * Play queue and history
 * ---------------------------------------------------------------------- */

test('enqueueTrack appends by default and never mutates the input', () => {
  const queue = ['a'];
  assert.deepEqual(core.enqueueTrack(queue, 'b'), ['a', 'b']);
  assert.deepEqual(queue, ['a']);
  assert.deepEqual(core.enqueueTrack([], 'a'), ['a']);
  assert.deepEqual(core.enqueueTrack(null, 'a'), ['a']);
});

test('enqueueTrack can put a track up next and ignores duplicates', () => {
  assert.deepEqual(core.enqueueTrack(['a', 'b'], 'z', 'next'), ['z', 'a', 'b']);
  assert.deepEqual(core.enqueueTrack(['a', 'b'], 'z', 'front'), ['z', 'a', 'b']);
  assert.deepEqual(core.enqueueTrack(['a', 'b'], 'z', 1), ['a', 'z', 'b']);
  assert.deepEqual(core.enqueueTrack(['a', 'b'], 'z', 99), ['a', 'b', 'z']);
  assert.deepEqual(core.enqueueTrack(['a', 'b'], 'a', 'next'), ['a', 'b'], 'no duplicates');
  assert.deepEqual(core.enqueueTrack(['a'], ''), ['a']);
  assert.deepEqual(core.enqueueTrack(['a'], null), ['a']);
});

test('dequeueTrack pops the head of the queue', () => {
  assert.deepEqual(core.dequeueTrack(['a', 'b']), { trackId: 'a', upNext: ['b'] });
  assert.deepEqual(core.dequeueTrack(['a']), { trackId: 'a', upNext: [] });
  assert.deepEqual(core.dequeueTrack([]), { trackId: null, upNext: [] });
  assert.deepEqual(core.dequeueTrack(null), { trackId: null, upNext: [] });
});

test('recordHistory prepends, caps at the limit and ignores empty ids', () => {
  assert.deepEqual(core.recordHistory([], 'a'), ['a']);
  assert.deepEqual(core.recordHistory(['a'], 'b'), ['b', 'a']);
  assert.deepEqual(core.recordHistory(['a', 'b'], 'c', 2), ['c', 'a']);
  assert.deepEqual(core.recordHistory(['a'], 'b', 0), ['b', 'a'], 'invalid limit uses the default');
  assert.deepEqual(core.recordHistory(['a'], ''), ['a']);
  assert.deepEqual(core.recordHistory(['a'], null), ['a']);
  assert.deepEqual(core.recordHistory(null, 'a'), ['a']);

  let history = [];
  for (let i = 0; i < 60; i += 1) {
    history = core.recordHistory(history, `t${i}`);
  }
  assert.equal(history.length, core.HISTORY_LIMIT);
  assert.equal(history[0], 't59');
  assert.equal(history[history.length - 1], 't10');
});

test('popHistory takes the most recent entry without mutating', () => {
  const history = ['a', 'b'];
  assert.deepEqual(core.popHistory(history), { trackId: 'a', history: ['b'] });
  assert.deepEqual(history, ['a', 'b']);
  assert.deepEqual(core.popHistory([]), { trackId: null, history: [] });
  assert.deepEqual(core.popHistory(null), { trackId: null, history: [] });
});

test('queue and history helpers compose into a play-next flow', () => {
  let upNext = [];
  let history = [];
  upNext = core.enqueueTrack(upNext, 'b', 'next');
  upNext = core.enqueueTrack(upNext, 'c', 'next');
  history = core.recordHistory(history, 'a');

  assert.deepEqual(upNext, ['c', 'b']);
  const drained = core.dequeueTrack(upNext);
  assert.equal(drained.trackId, 'c');
  assert.deepEqual(drained.upNext, ['b']);
  history = core.recordHistory(history, drained.trackId);
  assert.deepEqual(history, ['c', 'a']);

  const back = core.popHistory(history);
  assert.equal(back.trackId, 'c');
  assert.deepEqual(back.history, ['a']);
});
