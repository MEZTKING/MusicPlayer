/**
 * Scratch headless-Chrome verification for T14c (crossfade error/lifecycle
 * edge cases). Uses the playwright install in this image; not a project gate.
 *
 *   node smoke-t14c.mjs          (from the project root, server port 8181)
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = process.cwd();
const PORT = 8181;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
function check(name, ok, extra) {
  results.push({ name, ok: !!ok });
  console.log((ok ? 'ok   ' : 'FAIL ') + name);
  if (!ok && extra !== undefined) {
    console.log('  detail:', JSON.stringify(extra));
  }
}

/* Runs before any page script: instrument Audio() so a test can make the next
 * play() refuse, and record every element the app creates. */
const INSTRUMENT = () => {
  window.__audios = [];
  window.__refuseNextPlay = false;
  window.__blockedPlays = 0;
  const Original = window.Audio;
  window.Audio = function AudioStub() {
    const element = new Original();
    const play = element.play.bind(element);
    element.play = function instrumentedPlay() {
      if (window.__refuseNextPlay) {
        window.__refuseNextPlay = false;
        window.__blockedPlays += 1;
        const error = new Error('autoplay blocked by policy');
        error.name = 'NotAllowedError';
        return Promise.reject(error);
      }
      return play();
    };
    window.__audios.push(element);
    return element;
  };
  window.Audio.prototype = Original.prototype;

  window.__wav = function wav(name, seconds) {
    const rate = 8000;
    const frames = Math.max(1, Math.round(rate * seconds));
    const buffer = new ArrayBuffer(44 + frames * 2);
    const view = new DataView(buffer);
    const text = (offset, value) => {
      for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
    };
    text(0, 'RIFF'); view.setUint32(4, 36 + frames * 2, true); text(8, 'WAVE');
    text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, 1, true); view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data');
    view.setUint32(40, frames * 2, true);
    for (let i = 0; i < frames; i += 1) {
      view.setInt16(44 + i * 2, Math.sin(i / 12) * 8000, true);
    }
    return new File([buffer], name, { type: 'audio/wav' });
  };

  /* A blob that is not decodable audio: the element fires 'error' on load. */
  window.__brokenFile = function brokenFile(name) {
    const bytes = new Uint8Array(2048);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = (i * 37) & 0xff;
    }
    return new File([bytes], name, { type: 'audio/mpeg' });
  };
};

const server = spawn('python3', ['-m', 'http.server', String(PORT)], { cwd: ROOT, stdio: 'ignore' });
let browser = null;

const stateOf = (page) => page.evaluate(() => ({
  fade: !!MusicPlayerApp.getCrossfadeState(),
  tracks: MusicPlayerApp.state.tracks.length,
  currentIndex: MusicPlayerApp.state.currentIndex,
  isPlaying: MusicPlayerApp.state.isPlaying,
  history: Array.from(MusicPlayerApp.state.history),
  status: document.getElementById('status').textContent,
  statusIsError: document.getElementById('status').classList.contains('is-error'),
  // Chrome can leave `paused === false` after a media error, so an element with
  // a MediaError is never counted as audible.
  playing: window.__audios.filter(
    (element) => element.preload === 'auto' && !element.paused && !element.error
  ).length,
  primary: window.__audios.filter((element) => element.preload === 'auto').length,
  ids: MusicPlayerApp.state.tracks.map((track) => track.id)
}));

const importTracks = (page, names) => page.evaluate((list) => {
  MusicPlayerApp.importFiles(list.map(([name, seconds]) => window.__wav(name, seconds)));
  return MusicPlayerApp.state.tracks.length;
}, names);

const reset = async (page) => {
  await page.evaluate(() => MusicPlayerApp.clearSiteData());
  await sleep(400);
};

try {
  await sleep(600);
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox'] });
  const context = await browser.newContext();
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text());
    }
  });
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  await page.addInitScript(INSTRUMENT);
  await page.goto(`http://127.0.0.1:${PORT}/index.html`);
  await sleep(400);

  /* === 1. a refused play() on the incoming element ====================== */
  await importTracks(page, [['01 - Alpha - One.wav', 20], ['02 - Beta - Two.wav', 20]]);
  await sleep(300);
  await page.click('#playlist li:nth-child(1)');
  await sleep(500);
  check('refused: the first track plays', (await stateOf(page)).isPlaying);

  await page.evaluate(() => { window.__refuseNextPlay = true; });
  await page.click('#next');
  await sleep(300);
  let state = await stateOf(page);
  check('refused: the fade is settled, nothing stuck', state.fade === false, state);
  check('refused: exactly one primary element', state.primary === 1, state);
  check('refused: nothing is audible', state.playing === 0, state);
  check('refused: the paused fallback reports the block',
    /Playback blocked/.test(state.status) && state.statusIsError === true, state.status);
  check('refused: the switch still landed on track 2', state.currentIndex === 1, state);
  check('refused: one blocked play()', (await page.evaluate(() => window.__blockedPlays)) === 1);

  // The fallback state is usable: pressing play resumes the selected track.
  await page.click('#play-pause');
  await sleep(500);
  state = await stateOf(page);
  check('refused: pressing play resumes the selected track', state.isPlaying === true, state);

  /* === 2. an error on the incoming element ============================== */
  await reset(page);
  await importTracks(page, [['01 - Alpha - One.wav', 20]]);
  await page.evaluate(() => MusicPlayerApp.importFiles([window.__brokenFile('02 - Broken - Bad.mp3')]));
  await sleep(400);
  await page.click('#playlist li:nth-child(1)');
  await sleep(500);
  check('error: the good track plays', (await stateOf(page)).isPlaying);

  await page.click('#playlist li:nth-child(2)');
  await sleep(1200);
  state = await stateOf(page);
  const failedRow = await page.evaluate(() => {
    const row = document.getElementById('playlist').children[1];
    return row.classList.contains('is-failed');
  });
  check('error: the fade is closed out', state.fade === false, state);
  check('error: the selected row is marked failed', failedRow === true);
  check('error: the status explains the failure',
    /Cannot play/.test(state.status) && state.statusIsError === true, state.status);
  check('error: nothing is audible', state.playing === 0, state);
  check('error: no auto-advance', state.currentIndex === 1 && state.tracks === 2, state);
  check('error: no history entry', state.history.length === 0, state.history);
  await sleep(1500);
  check('error: still no auto-advance a moment later', (await stateOf(page)).currentIndex === 1);

  /* === 3. an incoming track that ends mid-fade ========================== */
  await reset(page);
  await importTracks(page, [
    ['01 - Alpha - One.wav', 20],
    ['02 - Short - Stub.wav', 0.4],
    ['03 - Gamma - Three.wav', 20]
  ]);
  await sleep(300);
  await page.click('#playlist li:nth-child(1)');
  await sleep(500);
  const shortId = (await stateOf(page)).ids[1];
  await page.click('#playlist li:nth-child(2)');
  await sleep(1600);
  state = await stateOf(page);
  check('ended: the transport advanced from the short track', state.currentIndex === 2, state);
  check('ended: the short track is in history', state.history[0] === shortId, state.history);
  check('ended: the next track is playing', state.isPlaying === true, state);
  await sleep(3000);
  state = await stateOf(page);
  check('ended: the fade into the next track settles',
    state.fade === false && state.primary === 1 && state.playing === 1, state);

  /* === 4. clearing the library mid-fade ================================= */
  await reset(page);
  await importTracks(page, [['01 - Alpha - One.wav', 20], ['02 - Beta - Two.wav', 20]]);
  await sleep(300);
  await page.click('#playlist li:nth-child(1)');
  await sleep(500);
  await page.click('#playlist li:nth-child(2)');
  await sleep(150);
  check('clear: the fade is in flight', (await page.evaluate(() => !!MusicPlayerApp.getCrossfadeState())));
  await page.click('#clear');
  await sleep(200);
  state = await stateOf(page);
  const cleared = await page.evaluate(() => window.__audios.map((element) => ({
    preload: element.preload,
    paused: element.paused,
    src: element.getAttribute('src')
  })));
  check('clear: the fade is torn down', state.fade === false, state);
  check('clear: the library is empty', state.tracks === 0, state);
  check('clear: nothing is audible', state.playing === 0, state);
  check('clear: no element still holds a source',
    cleared.every((entry) => !entry.src), cleared);
  await sleep(3500);
  state = await stateOf(page);
  check('clear: no ramp or element restarts afterwards',
    state.fade === false && state.playing === 0 && state.tracks === 0, state);

  /* === 5. removing the current track mid-fade =========================== */
  await reset(page);
  await importTracks(page, [
    ['01 - Alpha - One.wav', 20], ['02 - Beta - Two.wav', 20], ['03 - Gamma - Three.wav', 20]
  ]);
  await sleep(300);
  await page.click('#playlist li:nth-child(1)');
  await sleep(500);
  await page.click('#playlist li:nth-child(2)');
  await sleep(150);
  check('remove: the fade is in flight', (await page.evaluate(() => !!MusicPlayerApp.getCrossfadeState())));
  await page.evaluate(() => {
    document.getElementById('playlist').children[1].querySelector('.remove-track').click();
  });
  await sleep(300);
  state = await stateOf(page);
  const removeAudios = await page.evaluate(() => window.__audios.map((element) => ({
    preload: element.preload, paused: element.paused, src: element.getAttribute('src')
  })));
  check('remove: the fade is cancelled', state.fade === false, state);
  check('remove: the track is gone', state.tracks === 2, state);
  check('remove: nothing is audible', state.playing === 0, state);
  check('remove: no element still holds a source',
    removeAudios.every((entry) => !entry.src), removeAudios);
  await sleep(3500);
  state = await stateOf(page);
  check('remove: nothing restarts afterwards', state.fade === false && state.playing === 0, state);

  /* === 6. clear-site-data mid-fade ====================================== */
  await reset(page);
  await importTracks(page, [['01 - Alpha - One.wav', 20], ['02 - Beta - Two.wav', 20]]);
  await sleep(300);
  await page.click('#playlist li:nth-child(1)');
  await sleep(500);
  await page.click('#playlist li:nth-child(2)');
  await sleep(150);
  check('clear-site-data: the fade is in flight',
    (await page.evaluate(() => !!MusicPlayerApp.getCrossfadeState())));
  await page.click('#clear-site-data');
  await sleep(900);
  state = await stateOf(page);
  const siteAudios = await page.evaluate(() => window.__audios.map((element) => ({
    preload: element.preload, paused: element.paused, src: element.getAttribute('src')
  })));
  const databases = await page.evaluate(() => (indexedDB.databases
    ? indexedDB.databases().then((list) => list.map((entry) => entry.name))
    : Promise.resolve([])));
  check('clear-site-data: the fade is aborted', state.fade === false, state);
  check('clear-site-data: the library is empty', state.tracks === 0, state);
  check('clear-site-data: nothing is audible', state.playing === 0, state);
  check('clear-site-data: no element still holds a source',
    siteAudios.every((entry) => !entry.src), siteAudios);
  check('clear-site-data: the database is gone',
    databases.filter((name) => name === 'music-player-library').length === 0, databases);
  check('clear-site-data: the status reports it', /Cleared 2 tracks/.test(state.status), state.status);

  /* === 7. abortCrossfade restores the fallback volume =================== */
  await reset(page);
  await importTracks(page, [['01 - Alpha - One.wav', 20], ['02 - Beta - Two.wav', 20]]);
  await sleep(300);
  await page.click('#playlist li:nth-child(1)');
  await sleep(500);
  await page.click('#playlist li:nth-child(2)');
  await sleep(1500);
  const midFade = await page.evaluate(() => {
    const fade = MusicPlayerApp.getCrossfadeState();
    return { outgoing: fade.outgoing.volume, incoming: fade.incoming.volume };
  });
  const aborted = await page.evaluate(() => {
    const fade = MusicPlayerApp.getCrossfadeState();
    const done = MusicPlayerApp.abortCrossfade();
    const current = MusicPlayerApp.getCurrentAudio();
    return {
      done,
      again: MusicPlayerApp.abortCrossfade(),
      state: !!MusicPlayerApp.getCrossfadeState(),
      outgoingVolume: current.volume,
      incomingPaused: fade.incoming.paused,
      incomingVolume: fade.incoming.volume,
      isCurrent: current === fade.outgoing
    };
  });
  check('abort: the ramp had turned the fallback down',
    midFade.outgoing < 0.6 && midFade.incoming > 0.4, midFade);
  check('abort: it reports true once', aborted.done === true && aborted.again === false, aborted);
  check('abort: the fade is gone', aborted.state === false, aborted);
  check('abort: the fallback element is primary again', aborted.isCurrent === true, aborted);
  check('abort: the fallback volume is restored', aborted.outgoingVolume === 1, aborted);
  check('abort: the abandoned element is stopped and silent',
    aborted.incomingPaused === true && aborted.incomingVolume === 0, aborted);
  await sleep(2500);
  const afterAbort = await page.evaluate(() => MusicPlayerApp.getCurrentAudio().volume);
  check('abort: no ramp frame turns it down afterwards', afterAbort === 1, afterAbort);

  /* === 8. no console or page errors anywhere ============================ */
  check('no page exceptions', pageErrors.length === 0, pageErrors);
  check('no console errors', consoleErrors.length === 0, consoleErrors);

  await browser.close();
  browser = null;
} catch (error) {
  console.log('CRASH', error);
  process.exitCode = 1;
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
  server.kill();
}

const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  process.exitCode = 1;
}
