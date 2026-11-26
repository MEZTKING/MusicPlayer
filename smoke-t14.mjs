/**
 * Scratch headless-Chrome smoke test for T14 (crossfade).
 * Boots `python3 -m http.server`, drives the page over CDP and prints results.
 * Deleted again once the task is verified.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = process.cwd();
const PORT = 8125;
const CDP_PORT = 9335;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const server = spawn('python3', ['-m', 'http.server', String(PORT)], { cwd: ROOT, stdio: 'ignore' });
const chrome = spawn('google-chrome', [
  '--headless=new',
  '--no-sandbox',
  '--disable-gpu',
  '--autoplay-policy=no-user-gesture-required',
  `--remote-debugging-port=${CDP_PORT}`,
  '--user-data-dir=' + fs.mkdtempSync(path.join(os.tmpdir(), 'mp-profile-')),
  'about:blank'
], { stdio: 'ignore' });

const results = [];
function check(name, ok, extra) {
  results.push({ name, ok: !!ok, extra });
  console.log((ok ? 'ok   ' : 'FAIL ') + name);
  if (!ok && extra !== undefined) {
    console.log('  detail:', JSON.stringify(extra));
  }
}

async function cdpTarget() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
      const list = await response.json();
      const page = list.find((entry) => entry.type === 'page');
      if (page) {
        return page.webSocketDebuggerUrl;
      }
    } catch (error) {
      /* not up yet */
    }
    await sleep(200);
  }
  throw new Error('CDP never came up');
}

const wsUrl = await cdpTarget();
const ws = new WebSocket(wsUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

let messageId = 0;
const pending = new Map();
const consoleErrors = [];
const pageErrors = [];

ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) {
      reject(new Error(JSON.stringify(message.error)));
    } else {
      resolve(message.result);
    }
    return;
  }
  if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
    consoleErrors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(' '));
  }
  if (message.method === 'Runtime.exceptionThrown') {
    pageErrors.push(message.params.exceptionDetails.text + ' ' +
      (message.params.exceptionDetails.exception?.description || ''));
  }
};

function send(method, params = {}) {
  messageId += 1;
  const id = messageId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  });
  if (result.exceptionDetails) {
    throw new Error('evaluate failed: ' + JSON.stringify(result.exceptionDetails));
  }
  return result.result.value;
}

await send('Runtime.enable');
await send('Page.enable');
// Track every Audio element the app creates so the fade can be measured.
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    (function () {
      var Original = window.Audio;
      window.__audios = [];
      window.__sources = 0;
      window.Audio = function () {
        var element = new Original();
        window.__audios.push(element);
        return element;
      };
      window.Audio.prototype = Original.prototype;
      var createSource = null;
      var wrap = function () {
        if (!window.AudioContext && !window.webkitAudioContext) return;
        var Ctor = window.AudioContext || window.webkitAudioContext;
        var originalCreate = Ctor.prototype.createMediaElementSource;
        if (originalCreate.__wrapped) return;
        Ctor.prototype.createMediaElementSource = function () {
          window.__sources += 1;
          return originalCreate.apply(this, arguments);
        };
        Ctor.prototype.createMediaElementSource.__wrapped = true;
      };
      wrap();
    })();
  `
});

async function goto(url) {
  await send('Page.navigate', { url });
  await sleep(900);
}

await goto(`http://127.0.0.1:${PORT}/index.html`);

/* --- 1. boot ----------------------------------------------------------- */
check('boot: MusicPlayerApp is exposed', await evaluate('typeof window.MusicPlayerApp === "object"'));
check('boot: no audio element on load', (await evaluate('window.__audios.length')) === 0);
check('boot: no AudioContext on load', (await evaluate('window.__sources')) === 0);
check('boot: no console errors', consoleErrors.length === 0, consoleErrors);

/* --- 2. import real WAVs and start playing ----------------------------- */
const titles = await evaluate(`(() => {
  function wav(name, seconds) {
    const rate = 8000, frames = rate * seconds;
    const buffer = new ArrayBuffer(44 + frames * 2);
    const view = new DataView(buffer);
    function text(offset, value) {
      for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
    }
    text(0, 'RIFF'); view.setUint32(4, 36 + frames * 2, true); text(8, 'WAVE');
    text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true);
    view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, frames * 2, true);
    for (let i = 0; i < frames; i += 1) view.setInt16(44 + i * 2, Math.sin(i / 12) * 8000, true);
    return new File([buffer], name, { type: 'audio/wav' });
  }
  MusicPlayerApp.importFiles([
    wav('01 - Charlie - Third.wav', 12),
    wav('02 - Alpha - First.wav', 12),
    wav('03 - Beta - Second.wav', 12)
  ]);
  return MusicPlayerApp.state.tracks.map((t) => t.title);
})()`);
check('import: three tracks', JSON.stringify(titles) === JSON.stringify(['Third', 'First', 'Second']), titles);
await sleep(1200);

await evaluate(`document.querySelectorAll('#playlist .track-row')[0].click()`);
await sleep(900);

const started = await evaluate(`(() => {
  const playing = window.__audios.filter((a) => !!a.src);
  return {
    playing: playing.length,
    paused: playing.map((a) => a.paused),
    index: MusicPlayerApp.state.currentIndex,
    isPlaying: MusicPlayerApp.state.isPlaying,
    time: playing[0] ? playing[0].currentTime : null
  };
})()`);
check('play: one element playing the first track',
  started.playing === 1 && started.paused[0] === false && started.index === 0 && started.isPlaying === true &&
  started.time > 0, started);

/* --- 3. crossfade on next ---------------------------------------------- */
const samples = await evaluate(`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const snapshot = () => window.__audios
    .filter((a) => !!a.src)
    .map((a) => ({ volume: Math.round(a.volume * 100) / 100, paused: a.paused }));
  const out = [];
  document.getElementById('next').click();
  out.push({ at: 0, elements: snapshot(), fade: !!MusicPlayerApp.getCrossfadeState() });
  for (let i = 0; i < 14; i += 1) {
    await sleep(250);
    out.push({ at: (i + 1) * 250, elements: snapshot(), fade: !!MusicPlayerApp.getCrossfadeState() });
  }
  return out;
})()`);

const at0 = samples[0];
const mid = samples.find((sample) => sample.at === 1500);
const end = samples[samples.length - 1];
check('crossfade: next starts a fade with two audible elements',
  at0.fade === true && at0.elements.length === 2 &&
  at0.elements.some((e) => e.volume === 0) && at0.elements.some((e) => e.volume === 1), at0);
check('crossfade: half way through both volumes sit near 0.5',
  mid && mid.elements.length === 2 &&
  mid.elements.every((e) => e.volume > 0.15 && e.volume < 0.85) &&
  Math.abs(mid.elements[0].volume + mid.elements[1].volume - 1) < 0.25, mid);
check('crossfade: the fade lasts about 3 s',
  samples.find((s) => s.at === 2500).fade === true && samples.find((s) => s.at === 3250).fade === false,
  samples.map((s) => [s.at, s.fade]));
check('crossfade: after the fade one element plays at full volume',
  end.elements.length === 1 && end.elements[0].volume === 1 && end.elements[0].paused === false &&
  end.fade === false, end);

const afterFade = await evaluate(`(() => {
  const playing = window.__audios.filter((a) => !!a.src);
  return {
    playing: playing.length,
    index: MusicPlayerApp.state.currentIndex,
    isPlaying: MusicPlayerApp.state.isPlaying,
    nowTitle: document.getElementById('now-title').textContent,
    rowCurrent: document.querySelectorAll('#playlist .track-row.is-current').length,
    seekValue: Number(document.getElementById('seek').value),
    sources: window.__sources,
    contexts: (window.__countContexts || 0)
  };
})()`);
check('crossfade: the new track is current and playing',
  afterFade.playing === 1 && afterFade.index === 1 && afterFade.isPlaying === true &&
  afterFade.nowTitle === 'First' && afterFade.rowCurrent === 1, afterFade);
check('crossfade: one MediaElementSource per element, no duplicates',
  afterFade.sources === 2, afterFade);

/* --- 4. rapid skipping replaces the fade ------------------------------- */
const rapid = await evaluate(`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  document.getElementById('next').click();
  await sleep(200);
  document.getElementById('prev').click();
  await sleep(200);
  document.getElementById('next').click();
  await sleep(3400);
  const playing = window.__audios.filter((a) => !!a.src);
  return {
    playing: playing.length,
    volumes: playing.map((a) => a.volume),
    paused: playing.map((a) => a.paused),
    fade: !!MusicPlayerApp.getCrossfadeState(),
    index: MusicPlayerApp.state.currentIndex
  };
})()`);
check('rapid: skipping mid-fade leaves exactly one element playing at full volume',
  rapid.playing === 1 && rapid.fade === false && rapid.volumes[0] === 1 && rapid.paused[0] === false, rapid);

/* --- 5. repeat-one restarts immediately -------------------------------- */
const repeatOne = await evaluate(`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  MusicPlayerApp.setRepeatMode('one', { silent: true });
  const before = window.__audios.filter((a) => !!a.src).length;
  const element = window.__audios.filter((a) => !!a.src)[0];
  const startedAt = element.currentTime;
  element.dispatchEvent(new Event('ended'));
  await sleep(400);
  const after = window.__audios.filter((a) => !!a.src);
  MusicPlayerApp.setRepeatMode('off', { silent: true });
  return {
    before,
    after: after.length,
    same: after[0] === element,
    fade: !!MusicPlayerApp.getCrossfadeState(),
    volume: after[0] ? after[0].volume : null,
    restarted: after[0] ? after[0].currentTime < startedAt : null,
    index: MusicPlayerApp.state.currentIndex
  };
})()`);
check('repeat-one: the same element restarts without a fade',
  repeatOne.before === 1 && repeatOne.after === 1 && repeatOne.same === true &&
  repeatOne.fade === false && repeatOne.volume === 1 && repeatOne.index === 2, repeatOne);

/* --- 6. seek / volume / status after fades ----------------------------- */
const controls = await evaluate(`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  document.getElementById('next').click();
  await sleep(3400);
  const audio = window.__audios.filter((a) => !!a.src)[0];
  const seek = document.getElementById('seek');
  seek.value = '50';
  seek.dispatchEvent(new Event('input', { bubbles: true }));
  const seeked = audio.currentTime;
  seek.dispatchEvent(new Event('change', { bubbles: true }));
  const volume = document.getElementById('volume');
  volume.value = '0.3';
  volume.dispatchEvent(new Event('input', { bubbles: true }));
  await sleep(100);
  return {
    seeked,
    duration: audio.duration,
    volume: audio.volume,
    status: document.getElementById('status').textContent,
    playing: !audio.paused
  };
})()`);
check('after a fade: seek and volume still drive the active element',
  controls.seeked > 3 && Math.abs(controls.volume - 0.3) < 0.001 && controls.playing === true, controls);

/* --- 7. clearing the library mid-fade stops both elements ------------- */
const clearMidFade = await evaluate(`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  document.querySelectorAll('#playlist .track-row')[0].click();
  await sleep(700);
  document.getElementById('next').click();
  await sleep(500);
  const fadeBefore = !!MusicPlayerApp.getCrossfadeState();
  document.getElementById('clear').click();
  await sleep(600);
  const live = window.__audios.filter((a) => !!a.src && !a.paused);
  return {
    fadeBefore,
    fadeAfter: !!MusicPlayerApp.getCrossfadeState(),
    live: live.length,
    rows: document.querySelectorAll('#playlist .track-row').length,
    empty: !document.getElementById('empty-state').hidden,
    isPlaying: MusicPlayerApp.state.isPlaying
  };
})()`);
check('clear mid-fade: the fade is torn down and nothing keeps playing',
  clearMidFade.fadeBefore === true && clearMidFade.fadeAfter === false && clearMidFade.live === 0 &&
  clearMidFade.rows === 0 && clearMidFade.empty === true && clearMidFade.isPlaying === false,
  clearMidFade);

/* --- 8. no leaks, no errors ------------------------------------------- */
const graph = await evaluate(`({
  sources: window.__sources,
  elements: window.__audios.filter((a) => a.preload !== 'metadata').length,
  active: window.__audios.filter((a) => !!a.src && !a.paused).length,
  fade: !!MusicPlayerApp.getCrossfadeState()
})`);
// Elements are recycled after every fade, so many skips cost two sources total.
check('graph: repeated fades reuse two elements and two sources', graph.sources === 2 && graph.elements === 2, graph);

// A recycled element must still be routed through the analyser: its clock keeps
// running and the visualizer receives spectrum data (not the flat idle baseline).
const recycled = await evaluate(`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const audio = window.__audios.filter((a) => a.preload === 'auto' && !!a.src)[0];
  const before = audio.currentTime;
  await sleep(700);
  const after = audio.currentTime;
  const analyser = MusicPlayerApp.getAudioGraph().analyser;
  const data = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(data);
  return { before, after, peak: Math.max.apply(null, Array.from(data)), paused: audio.paused };
})()`);
check('recycled element: audio keeps playing and still feeds the analyser',
  recycled.paused === false && recycled.after > recycled.before && recycled.peak > 0, recycled);
check('no page exceptions', pageErrors.length === 0, pageErrors);
check('no console errors', consoleErrors.length === 0, consoleErrors);

/* --- 8. mobile + dark -------------------------------------------------- */
await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 720, deviceScaleFactor: 2, mobile: true });
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
await sleep(300);
const mobile = await evaluate(`({
  overflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
  barFixed: getComputedStyle(document.querySelector('.player-bar')).position === 'fixed',
  dark: getComputedStyle(document.body).backgroundColor
})`);
check('mobile: no horizontal overflow, fixed bar, dark palette',
  mobile.overflow === true && mobile.barFixed === true && /rgb\((1[0-9]|2[0-9]), (1[0-9]|2[0-9]), (1[0-9]|2[0-9])\)/.test(mobile.dark),
  mobile);

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
ws.close();
chrome.kill();
server.kill();
process.exit(failed.length ? 1 : 0);
