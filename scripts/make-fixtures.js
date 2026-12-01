#!/usr/bin/env node
'use strict';

/**
 * scripts/make-fixtures.js — write the tiny audio fixtures used by the browser
 * smoke checklist and the fixture tests.
 *
 *   node scripts/make-fixtures.js              # -> test/fixtures/*.wav
 *   node scripts/make-fixtures.js --out DIR    # -> DIR/*.wav
 *   node scripts/make-fixtures.js --help
 *
 * The files are short PCM WAV sine tones: the smallest thing a real browser
 * can decode and play, so they exercise import, duration probing, playback and
 * crossfading without shipping any copyrighted audio. There are deliberately no
 * dependencies, no network access, no `Math.random()` and no clock reads: the
 * generator is deterministic, so re-running it produces byte-identical files
 * (and leaves an up-to-date fixture untouched).
 *
 * The output directory is listed in .gitignore — generated audio is never
 * committed; every checkout regenerates it with one command.
 *
 * Node 20+, CommonJS, no build step (same rules as the app itself).
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_OUT_DIR = path.join(ROOT, 'test', 'fixtures');

/** 8 kHz mono 16-bit: a test tone needs no more, and it keeps files tiny. */
const SAMPLE_RATE = 8000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
/** Peak amplitude as a fraction of full scale — audible, never clipping. */
const PEAK = 0.3;
/** 10 ms fade in/out so the tone never starts or stops with a click. */
const EDGE_FADE_SECONDS = 0.01;
/** RIFF header (12) + fmt chunk (24) + data chunk header (8). */
const HEADER_BYTES = 44;

/**
 * The fixture set. Names carry a track number, an artist and a title on
 * purpose: PlayerCore.parseTrackName() turns them into "Test Tone" / "…", so
 * the fixtures also cover the file-name heuristics. Durations are distinct
 * (0.5 s, 1 s, 2 s, 3 s) so sorting by duration and a short track that ends
 * during the 3-second crossfade are both testable.
 */
const FIXTURES = [
  { file: '01 - Test Tone - Short Blip.wav', frequency: 880, duration: 0.5 },
  { file: '02 - Test Tone - One Second.wav', frequency: 440, duration: 1 },
  { file: '03 - Test Tone - Two Seconds.wav', frequency: 523.25, duration: 2 },
  { file: '04 - Test Tone - Three Seconds.wav', frequency: 659.25, duration: 3 }
].map(freezeSpec);

function freezeSpec(spec) {
  return Object.freeze({
    file: spec.file,
    frequency: spec.frequency,
    duration: spec.duration,
    sampleRate: spec.sampleRate || SAMPLE_RATE,
    channels: spec.channels || CHANNELS,
    bitsPerSample: spec.bitsPerSample || BITS_PER_SAMPLE
  });
}

/** Number of sample frames in `seconds` at `sampleRate` (always >= 1). */
function frameCount(seconds, sampleRate) {
  return Math.max(1, Math.round(seconds * sampleRate));
}

/**
 * The fade envelope for frame `index` of `frames`: a linear ramp up over the
 * first (and down over the last) EDGE_FADE_SECONDS, flat in between.
 */
function edgeEnvelope(index, frames, fadeFrames) {
  if (fadeFrames <= 0) {
    return 1;
  }
  if (index < fadeFrames) {
    return index / fadeFrames;
  }
  const remaining = frames - 1 - index;
  if (remaining < fadeFrames) {
    return Math.max(0, remaining) / fadeFrames;
  }
  return 1;
}

/**
 * buildWav(spec) -> Buffer
 *
 * A complete, valid, uncompressed PCM WAV file: RIFF/WAVE with a 16-byte fmt
 * chunk and a single data chunk. `spec` takes {duration, frequency, sampleRate,
 * channels, bitsPerSample}; only `duration` is required.
 */
function buildWav(spec) {
  const options = spec || {};
  const sampleRate = Math.round(Number(options.sampleRate) || SAMPLE_RATE);
  const channels = Math.max(1, Math.round(Number(options.channels) || CHANNELS));
  const bitsPerSample = Number(options.bitsPerSample) || BITS_PER_SAMPLE;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = channels * bytesPerSample;
  const frequency = Number(options.frequency) || 440;
  const duration = Number(options.duration);
  if (!(duration > 0)) {
    throw new Error('buildWav() needs a positive duration');
  }

  const frames = frameCount(duration, sampleRate);
  const fadeFrames = Math.min(
    Math.round(EDGE_FADE_SECONDS * sampleRate),
    Math.floor(frames / 2)
  );
  const dataBytes = frames * blockAlign;
  const buffer = Buffer.alloc(HEADER_BYTES + dataBytes);

  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(HEADER_BYTES - 8 + dataBytes, 4); // chunk size = file - 8
  buffer.write('WAVE', 8, 'ascii');

  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16); // PCM fmt chunk length
  buffer.writeUInt16LE(1, 20); // audio format 1 = uncompressed PCM
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * blockAlign, 28); // byte rate
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bitsPerSample, 34);

  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);

  const scale = PEAK * 32767;
  for (let frame = 0; frame < frames; frame += 1) {
    const envelope = edgeEnvelope(frame, frames, fadeFrames);
    const value = Math.sin((2 * Math.PI * frequency * frame) / sampleRate) * scale * envelope;
    let sample = Math.round(value);
    if (sample > 32767) {
      sample = 32767;
    } else if (sample < -32768) {
      sample = -32768;
    }
    // Every channel carries the same tone (mono fixtures, but the writer is
    // honest about blockAlign so a stereo spec stays valid).
    for (let channel = 0; channel < channels; channel += 1) {
      buffer.writeInt16LE(sample, HEADER_BYTES + frame * blockAlign + channel * bytesPerSample);
    }
  }

  return buffer;
}

/** Where writeFixtures() writes when no directory is given. */
function defaultOutDir() {
  return DEFAULT_OUT_DIR;
}

/**
 * writeFixtures(outDir?) -> [{file, path, bytes, changed, duration, frequency}]
 *
 * Writes every fixture, creating the directory if needed. An existing file is
 * only rewritten when its bytes differ, so the generator is idempotent and
 * safe to run repeatedly (the mtime of an up-to-date fixture stays put).
 */
function writeFixtures(outDir) {
  const dir = outDir ? path.resolve(outDir) : DEFAULT_OUT_DIR;
  fs.mkdirSync(dir, { recursive: true });

  return FIXTURES.map(function writeOne(spec) {
    const bytes = buildWav(spec);
    const target = path.join(dir, spec.file);
    let changed = true;
    if (fs.existsSync(target)) {
      changed = !fs.readFileSync(target).equals(bytes);
    }
    if (changed) {
      fs.writeFileSync(target, bytes);
    }
    return {
      file: spec.file,
      path: target,
      bytes: bytes,
      changed: changed,
      duration: spec.duration,
      frequency: spec.frequency
    };
  });
}

function usage() {
  return [
    'Usage: node scripts/make-fixtures.js [--out DIR] [--help]',
    '',
    'Writes deterministic short WAV fixtures for the music player test suite.',
    'Default output directory: test/fixtures (gitignored).',
    '',
    '  --out DIR   write the fixtures into DIR instead',
    '  --help, -h  show this help'
  ].join('\n');
}

/**
 * parseArgs(argv) -> {outDir, help}
 * Throws on anything unrecognised so a typo cannot silently write elsewhere.
 */
function parseArgs(argv) {
  const options = { outDir: DEFAULT_OUT_DIR, help: false };
  const args = Array.isArray(argv) ? argv : [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--out') {
      index += 1;
      const value = args[index];
      if (!value) {
        throw new Error('--out needs a directory');
      }
      options.outDir = path.resolve(String(value));
    } else if (arg.indexOf('--out=') === 0) {
      const value = arg.slice('--out='.length);
      if (!value) {
        throw new Error('--out needs a directory');
      }
      options.outDir = path.resolve(value);
    } else {
      throw new Error('unknown argument: ' + arg);
    }
  }
  return options;
}

const shownPath = (p) => p.split(path.sep).join('/');

function displayPath(target) {
  const relative = path.relative(ROOT, target);
  return shownPath(relative && relative.indexOf('..') !== 0 ? relative : target);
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

  let written;
  try {
    written = writeFixtures(options.outDir);
  } catch (error) {
    console.error('Could not write the fixtures: ' + (error && error.message));
    return 1;
  }

  for (const entry of written) {
    console.log(
      (entry.changed ? 'wrote     ' : 'unchanged ') +
        displayPath(entry.path) +
        '  (' +
        entry.duration +
        's, ' +
        entry.frequency +
        ' Hz, ' +
        entry.bytes.length +
        ' bytes)'
    );
  }
  console.log('');
  console.log(
    written.length + ' fixtures ready in ' + displayPath(options.outDir) + ' (gitignored)'
  );
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = {
  FIXTURES,
  DEFAULT_OUT_DIR,
  SAMPLE_RATE,
  CHANNELS,
  BITS_PER_SAMPLE,
  HEADER_BYTES,
  EDGE_FADE_SECONDS,
  buildWav,
  writeFixtures,
  defaultOutDir,
  parseArgs,
  main
};
