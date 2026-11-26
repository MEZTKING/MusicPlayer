/**
 * Scratch headless-Chrome verification for T14b (crossfade transport/controls).
 * Uses the playwright install in this image. Not part of the project.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = process.cwd();
const PORT = 8177;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
function check(name, ok, extra) {
  results.push({ name, ok: !!ok });
  console.log((ok ? 'ok   ' : 'FAIL ') + name);
  if (!ok && extra !== undefined) {
    console.log('  detail:', JSON.stringify(extra));
  }
}

const server = spawn('python3', ['-m', 'http.server', String(PORT)], { cwd: ROOT, stdio: 'ignore' });
let browser = null;

const INSTRUMENT = () => {
  window.__audios = [];
  const Original = window.Audio;
  window.Audio = function AudioStub() {
    const element = new Original();
    window.__audios.push(element);
    return element;
  };
  window.Audio.prototype = Original.prototype;

  window.__sources = [];
  window.__contexts = 0;
  const Base = window.AudioContext || window.webkitAudioContext;
  if (Base) {
    const OrigCtor = Base;
    const Wrapped = function AudioContextStub() {
      window.__contexts += 1;
      return new OrigCtor();
    };
    Wrapped.prototype = OrigCtor.prototype;
    window.AudioContext = Wrapped;
    if (window.webkitAudioContext) {
      window.webkitAudioContext = Wrapped;
    }
    const originalCreate = OrigCtor.prototype.createMediaElementSource;
    OrigCtor.prototype.createMediaElementSource = function createMediaElementSource(el) {
      const node = originalCreate.call(this, el);
      const record = { element: el, connected: false };
      window.__sources.push(record);
      const connect = node.connect.bind(node);
      const disconnect = node.disconnect.bind(node);
      node.connect = function wrapped(dest) {
        record.connected = true;
        return connect(dest);
      };
      node.disconnect = function wrappedDisconnect() {
        record.connected = false;
        return disconnect();
      };
      return node;
    };
  }
};

try {
  await sleep(700);
  browser = await chromium.launch({
    args: ['--autoplay-policy=no-user-gesture-required', '--no-sandbox']
  });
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
  await sleep(500);

  check('boot: nothing created on load',
    (await page.evaluate(() => window.__audios.length)) === 0 &&
    (await page.evaluate(() => window.__contexts)) === 0);

  /* --- import three real WAVs and start playing ------------------------ */
  const titles = await page.evaluate(() => {
    function wav(name, seconds) {
      const rate = 8000;
      const frames = rate * seconds;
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
      for (let i = 0; i < frames; i += 1) view.setInt16(44 + i * 2, Math.sin(i / 12) * 8000, true);
      return new File([buffer], name, { type: 'audio/wav' });
    }
    MusicPlayerApp.importFiles([
      wav('01 - Alpha - One.wav', 20),
      wav('02 - Beta - Two.wav', 20),
      wav('03 - Gamma - Three.wav', 20)
    ]);
    return MusicPlayerApp.state.tracks.map((track) => track.title);
  });
  check('import: three tracks', titles.length === 3, titles);
  await sleep(1500);
  // Repeat-all keeps every transition a real transition (the playlist wraps) so
  // the individual checks do not run into "End of playlist."
  await page.evaluate(() => MusicPlayerApp.setRepeatMode('all', { silent: true }));

  await page.click('#playlist .track-row');
  await sleep(700);
  check('play: first row starts playback',
    await page.evaluate(() => MusicPlayerApp.state.isPlaying === true &&
      MusicPlayerApp.state.currentIndex === 0));

  /* --- 1. #next crossfades --------------------------------------------- */
  const nextFade = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.getElementById('next').click();
    await sleep(250);
    const fade = MusicPlayerApp.getCrossfadeState();
    const live = window.__audios.filter((audio) => !!audio.src);
    const snapshot = {
      fade: !!fade,
      live: live.length,
      volumes: live.map((audio) => Math.round(audio.volume * 100) / 100),
      uiIsIncoming: fade ? MusicPlayerApp.getUiAudio() === fade.incoming : null,
      connected: window.__sources.filter((source) => source.connected).length,
      sources: window.__sources.length,
      contexts: window.__contexts,
      index: MusicPlayerApp.state.currentIndex
    };
    await sleep(1200);
    const mid = window.__audios.filter((audio) => !!audio.src)
      .map((audio) => Math.round(audio.volume * 100) / 100);
    snapshot.midVolumes = mid;
    snapshot.stillFading = !!MusicPlayerApp.getCrossfadeState();
    return snapshot;
  });
  check('next: a fade is in flight with two audible elements',
    nextFade.fade === true && nextFade.live === 2 &&
    nextFade.volumes.some((volume) => volume > 0.5) &&
    nextFade.volumes.some((volume) => volume < 0.4), nextFade);
  check('next: the incoming element owns the UI', nextFade.uiIsIncoming === true, nextFade);
  check('next: both sources feed the analyser during the fade',
    nextFade.connected === 2 && nextFade.sources === 2, nextFade);
  check('next: volumes cross over half way',
    nextFade.stillFading === true && nextFade.midVolumes.length === 2 &&
    nextFade.midVolumes.every((volume) => volume > 0.1 && volume < 0.9), nextFade);

  /* --- 2. keyboard seek mid-fade hits the incoming element ------------- */
  const keyboardSeek = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.getElementById('next').click(); // a fresh fade to measure inside
    await sleep(300);
    const fade = MusicPlayerApp.getCrossfadeState();
    if (!fade) {
      return { fade: false };
    }
    fade.incoming.currentTime = 2;
    fade.outgoing.currentTime = 9;
    const before = { incoming: fade.incoming.currentTime, outgoing: fade.outgoing.currentTime };
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await sleep(80);
    const after = { incoming: fade.incoming.currentTime, outgoing: fade.outgoing.currentTime };
    const seekValue = Number(document.getElementById('seek').value);
    const stillFading = !!MusicPlayerApp.getCrossfadeState();
    await sleep(3200);
    return {
      fade: true, before, after, seekValue, stillFading,
      finished: !MusicPlayerApp.getCrossfadeState(),
      live: window.__audios.filter((audio) => !!audio.src).length
    };
  });
  check('seek: the arrow keys scrub the incoming element, not the outgoing one',
    keyboardSeek.fade === true && keyboardSeek.after.incoming > 6.5 &&
    keyboardSeek.after.incoming < 7.6 &&
    Math.abs(keyboardSeek.after.outgoing - keyboardSeek.before.outgoing) < 0.5, keyboardSeek);
  check('seek: the slider and the fade survive it',
    keyboardSeek.seekValue > 30 && keyboardSeek.stillFading === true &&
    keyboardSeek.finished === true && keyboardSeek.live === 1, keyboardSeek);

  /* --- 3. volume + mute during a fade ---------------------------------- */
  const volumeFade = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.getElementById('next').click();
    await sleep(200);
    const fade = MusicPlayerApp.getCrossfadeState();
    if (!fade) {
      return { fade: false };
    }
    const slider = document.getElementById('volume');
    slider.value = '0.4';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    const target = fade.targetVolume;
    document.getElementById('mute').click();
    const muted = { incoming: fade.incoming.muted, outgoing: fade.outgoing.muted };
    await sleep(3200);
    const live = window.__audios.filter((audio) => !!audio.src);
    return {
      fade: true, target, muted,
      final: live.map((audio) => Math.round(audio.volume * 100) / 100),
      liveMuted: live.map((audio) => audio.muted),
      stateVolume: MusicPlayerApp.state.volume,
      stateMuted: MusicPlayerApp.state.muted,
      connected: window.__sources.filter((source) => source.connected).length,
      finished: !MusicPlayerApp.getCrossfadeState(),
      live: live.length
    };
  });
  check('volume: the ramp target follows the slider mid-fade', volumeFade.target === 0.4, volumeFade);
  check('mute: both elements are muted during the fade',
    volumeFade.muted.incoming === true && volumeFade.muted.outgoing === true, volumeFade);
  check('volume: the fade lands on the new volume and one connected source',
    volumeFade.finished === true && volumeFade.live === 1 &&
    volumeFade.final[0] === 0.4 && volumeFade.connected === 1, volumeFade);

  /* --- 4. pause mid-fade settles the fade ------------------------------ */
  const pauseMidFade = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    document.getElementById('mute').click(); // back to unmuted
    const slider = document.getElementById('volume');
    slider.value = '1';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('next').click();
    await sleep(600);
    const fadeBefore = !!MusicPlayerApp.getCrossfadeState();
    document.getElementById('play-pause').click();
    await sleep(150);
    const live = window.__audios.filter((audio) => !!audio.src);
    const stateAfter = {
      fadeAfter: !!MusicPlayerApp.getCrossfadeState(),
      live: live.length,
      playing: live.filter((audio) => !audio.paused).length,
      isPlaying: MusicPlayerApp.state.isPlaying,
      buttonPlaying: document.getElementById('play-pause').classList.contains('is-playing')
    };
    const volumes = live.map((audio) => audio.volume);
    await sleep(900);
    stateAfter.volumesStable = live.map((audio) => audio.volume)
      .every((volume, index) => volume === volumes[index]);
    document.getElementById('play-pause').click();
    await sleep(500);
    const resumed = window.__audios.filter((audio) => !!audio.src && !audio.paused);
    return {
      fadeBefore, ...stateAfter,
      resumed: resumed.length,
      resumedTime: resumed[0] ? resumed[0].currentTime : null,
      fadeAfterResume: !!MusicPlayerApp.getCrossfadeState(),
      connected: window.__sources.filter((source) => source.connected).length
    };
  });
  check('pause: a mid-fade pause settles the fade and stops the audio',
    pauseMidFade.fadeBefore === true && pauseMidFade.fadeAfter === false &&
    pauseMidFade.live === 1 && pauseMidFade.playing === 0 && pauseMidFade.isPlaying === false &&
    pauseMidFade.buttonPlaying === false && pauseMidFade.volumesStable === true, pauseMidFade);
  check('pause: resume plays the settled element only',
    pauseMidFade.resumed === 1 && pauseMidFade.resumedTime > 0 &&
    pauseMidFade.fadeAfterResume === false && pauseMidFade.connected === 1, pauseMidFade);

  /* --- 5. many rapid transitions keep two elements and two sources ----- */
  const rapid = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    for (let step = 0; step < 8; step += 1) {
      document.getElementById('next').click();
      await sleep(180);
      document.getElementById('prev').click();
      await sleep(160);
    }
    await sleep(3600);
    const playback = window.__audios.filter((audio) => audio.preload !== 'metadata');
    const live = playback.filter((audio) => !!audio.src);
    const graph = MusicPlayerApp.getAudioGraph();
    const data = new Uint8Array(graph.analyser.frequencyBinCount);
    graph.analyser.getByteFrequencyData(data);
    return {
      elements: playback.length,
      sources: window.__sources.length,
      contexts: window.__contexts,
      live: live.length,
      playing: live.filter((audio) => !audio.paused).length,
      fade: !!MusicPlayerApp.getCrossfadeState(),
      connected: window.__sources.filter((source) => source.connected).length,
      volume: live[0] ? Math.round(live[0].volume * 100) / 100 : null,
      analyser: Math.max.apply(null, Array.from(data))
    };
  });
  check('rapid: exactly two elements, two sources and one context',
    rapid.elements === 2 && rapid.sources === 2 && rapid.contexts === 1, rapid);
  check('rapid: one element plays, at full volume, on one connected source',
    rapid.live === 1 && rapid.playing === 1 && rapid.fade === false &&
    rapid.volume === 1 && rapid.connected === 1, rapid);
  check('rapid: the recycled element still feeds the analyser', rapid.analyser > 0, rapid);

  /* --- 6. a natural end crossfades too --------------------------------- */
  const endedFade = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const element = window.__audios.filter((audio) => audio.preload === 'auto' && !!audio.src)[0];
    const index = MusicPlayerApp.state.currentIndex;
    element.dispatchEvent(new Event('ended'));
    await sleep(250);
    const fade = MusicPlayerApp.getCrossfadeState();
    const snapshot = {
      index,
      fade: !!fade,
      outgoing: fade ? fade.outgoing === element : null,
      live: window.__audios.filter((audio) => !!audio.src).length,
      connected: window.__sources.filter((source) => source.connected).length,
      history: Array.from(MusicPlayerApp.state.history)
    };
    await sleep(3300);
    snapshot.finished = !MusicPlayerApp.getCrossfadeState();
    snapshot.liveAfter = window.__audios.filter((audio) => !!audio.src).length;
    snapshot.connectedAfter = window.__sources.filter((source) => source.connected).length;
    return snapshot;
  });
  check('ended: the natural end fades into the next track',
    endedFade.fade === true && endedFade.outgoing === true && endedFade.live === 2 &&
    endedFade.connected === 2, endedFade);
  check('ended: the fade finishes on one element and one source',
    endedFade.finished === true && endedFade.liveAfter === 1 && endedFade.connectedAfter === 1,
    endedFade);

  check('no console errors', consoleErrors.length === 0, consoleErrors);
  check('no page exceptions', pageErrors.length === 0, pageErrors);

  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exitCode = failed.length ? 1 : 0;
} finally {
  if (browser) {
    await browser.close();
  }
  server.kill();
}
