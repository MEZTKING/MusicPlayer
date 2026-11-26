/**
 * Scratch headless-Chrome verification for T7 (generated WAV fixtures).
 * Uses the playwright install in this image; not a project gate.
 *
 *   node scripts/make-fixtures.js && node smoke-t7.mjs
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = process.cwd();
const PORT = 8191;
const FIXTURES = fs
  .readdirSync(path.join(ROOT, 'test', 'fixtures'))
  .filter((name) => name.endsWith('.wav'))
  .sort();

const results = [];
function check(name, ok, extra) {
  results.push({ name, ok: !!ok });
  console.log((ok ? 'ok   ' : 'FAIL ') + name);
  if (!ok && extra !== undefined) console.log('  detail:', JSON.stringify(extra));
}

const server = spawn('python3', ['-m', 'http.server', String(PORT)], { cwd: ROOT, stdio: 'ignore' });
await new Promise((resolve) => setTimeout(resolve, 700));

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
const errors = [];
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text());
});
page.on('pageerror', (error) => errors.push(String(error)));

try {
  await page.goto(`http://127.0.0.1:${PORT}/index.html`);
  await page.setInputFiles('#file-input', FIXTURES.map((name) => path.join(ROOT, 'test', 'fixtures', name)));
  await page.waitForFunction(() => document.querySelectorAll('#playlist .track-row').length === 4);

  const rows = await page.evaluate(() =>
    Array.from(document.querySelectorAll('#playlist .track-row'), (row) => ({
      title: row.querySelector('.track-title').textContent,
      artist: row.querySelector('.track-artist').textContent,
      duration: row.querySelector('.track-duration').textContent
    }))
  );
  check('all four fixtures imported', rows.length === 4, rows);
  check(
    'names parsed as artist/title',
    rows.every((row) => row.artist === 'Test Tone') &&
      rows.map((row) => row.title).join('|') === 'Short Blip|One Second|Two Seconds|Three Seconds',
    rows
  );

  // Wait for the (real) metadata probe to fill in every duration.
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('#playlist .track-duration')).every(
        (cell) => cell.textContent !== '--:--'
      ),
    null,
    { timeout: 8000 }
  );
  const durations = await page.evaluate(() =>
    Array.from(document.querySelectorAll('#playlist .track-duration'), (cell) => cell.textContent)
  );
  check('browsers read the fixture durations from the WAV header', durations.join('|') === '0:00|0:01|0:02|0:03', durations);

  const probed = await page.evaluate(() =>
    MusicPlayerApp.state.tracks.map((track) => track.duration)
  );
  check('probed durations are 0.5 / 1 / 2 / 3 s', probed.join('|') === '0.5|1|2|3', probed);

  // The fixtures really play: audio time advances.
  await page.click('#playlist .track-row:nth-child(4)');
  await page.waitForTimeout(700);
  const playback = await page.evaluate(() => ({
    playing: MusicPlayerApp.state.isPlaying,
    time: MusicPlayerApp.getUiAudio().currentTime,
    title: document.querySelector('#now-title').textContent,
    failed: document.querySelectorAll('#playlist .track-row.is-failed').length
  }));
  check('a fixture plays and its position advances', playback.playing && playback.time > 0.2, playback);
  check('no fixture fails to decode', playback.failed === 0, playback);

  // Sorting by duration uses the probed lengths.
  await page.click('#sort-duration');
  const sorted = await page.evaluate(() =>
    Array.from(document.querySelectorAll('#playlist .track-title'), (cell) => cell.textContent)
  );
  check('sort by duration orders the fixtures', sorted.join('|') === 'Short Blip|One Second|Two Seconds|Three Seconds', sorted);

  check('zero console/page errors', errors.length === 0, errors);
} finally {
  await browser.close();
  server.kill();
}

const failed = results.filter((result) => !result.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exitCode = failed ? 1 : 0;
