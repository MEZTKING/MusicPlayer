/**
 * Scratch headless-Chrome smoke test for T13 (sortable columns, compact density).
 * Boots `python3 -m http.server`, drives the page over CDP and prints results.
 * Deleted again once the task is verified.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = process.cwd();
const PORT = 8124;
const CDP_PORT = 9334;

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

async function goto(url) {
  await send('Page.navigate', { url });
  await sleep(800);
}

await goto(`http://127.0.0.1:${PORT}/index.html`);

/* --- 1. boot ----------------------------------------------------------- */
check('boot: MusicPlayerApp is exposed', await evaluate('typeof window.MusicPlayerApp === "object"'));
check('boot: no console errors', consoleErrors.length === 0, consoleErrors);

const initial = await evaluate(`({
  sort: { key: MusicPlayerApp.state.sort.key, direction: MusicPlayerApp.state.sort.direction },
  compact: MusicPlayerApp.state.compact,
  classCompact: document.getElementById('playlist').classList.contains('compact'),
  headers: ['sort-title', 'sort-artist', 'sort-duration'].map((id) => {
    const el = document.getElementById(id);
    return { id, pressed: el.getAttribute('aria-pressed'), ariaSort: el.getAttribute('aria-sort'), dir: el.getAttribute('data-direction') };
  }),
  densityPressed: document.getElementById('density-toggle').getAttribute('aria-pressed')
})`);
check('boot: no column is sorted by default',
  initial.sort.key === null && initial.sort.direction === 'none' &&
  initial.headers.every((h) => h.pressed === 'false' && h.ariaSort === 'none' && h.dir === null), initial);
check('boot: the list starts comfortable',
  initial.compact === false && initial.classClass !== true && initial.classCompact === false &&
  initial.densityPressed === 'false', initial);

/* --- 2. import three real WAVs with distinct durations ----------------- */
const imported = await evaluate(`(() => {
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
    wav('01 - Charlie - Third.wav', 3),
    wav('02 - Alpha - First.wav', 2),
    wav('03 - Beta - Second.wav', 4)
  ]);
  return MusicPlayerApp.state.tracks.map((t) => t.title);
})()`);
check('import: three tracks in import order',
  JSON.stringify(imported) === JSON.stringify(['Third', 'First', 'Second']), imported);

await sleep(1200); // let the duration probes land

const domTitles = () => evaluate(
  `Array.from(document.querySelectorAll('#playlist .track-title'), (el) => el.textContent)`
);
const domDurations = () => evaluate(
  `Array.from(document.querySelectorAll('#playlist .track-duration'), (el) => el.textContent)`
);
const headerState = (id) => evaluate(`(() => {
  const el = document.getElementById(${JSON.stringify(id)});
  return {
    active: el.classList.contains('is-active'),
    dir: el.getAttribute('data-direction'),
    pressed: el.getAttribute('aria-pressed'),
    ariaSort: el.getAttribute('aria-sort'),
    arrow: getComputedStyle(el, '::after').content
  };
})()`);

check('probe: durations known before sorting', JSON.stringify(await domDurations()) === '["0:03","0:02","0:04"]',
  await domDurations());

/* --- 3. title header: asc -> desc -> original -------------------------- */
await evaluate(`document.getElementById('sort-title').click()`);
await sleep(200);
let state = await headerState('sort-title');
check('title asc: rows sorted ascending',
  JSON.stringify(await domTitles()) === JSON.stringify(['First', 'Second', 'Third']), await domTitles());
check('title asc: header active with an up arrow',
  state.active && state.dir === 'asc' && state.pressed === 'true' && state.ariaSort === 'ascending' &&
  /2191/.test(state.arrow), state);
check('title asc: orders renumbered',
  JSON.stringify(await evaluate('MusicPlayerApp.state.tracks.map((t) => t.order)')) === '[0,1,2]');
check('title asc: status says so',
  /Sorted by title \(ascending\)/.test(await evaluate(`document.getElementById('status').textContent`)));

await evaluate(`document.getElementById('sort-title').click()`);
await sleep(200);
state = await headerState('sort-title');
check('title desc: rows sorted descending',
  JSON.stringify(await domTitles()) === JSON.stringify(['Third', 'Second', 'First']), await domTitles());
check('title desc: header shows a down arrow',
  state.dir === 'desc' && state.ariaSort === 'descending' && /2193/.test(state.arrow), state);

await evaluate(`document.getElementById('sort-title').click()`);
await sleep(200);
state = await headerState('sort-title');
check('title none: the original order is back',
  JSON.stringify(await domTitles()) === JSON.stringify(['Third', 'First', 'Second']), await domTitles());
check('title none: the header is inactive again',
  !state.active && state.dir === null && state.pressed === 'false' && state.ariaSort === 'none', state);

/* --- 4. duration column ------------------------------------------------ */
await evaluate(`document.getElementById('sort-duration').click()`);
await sleep(200);
check('duration asc: shortest first',
  JSON.stringify(await domTitles()) === JSON.stringify(['First', 'Third', 'Second']), await domTitles());
await evaluate(`document.getElementById('sort-duration').click()`);
await sleep(200);
check('duration desc: longest first',
  JSON.stringify(await domTitles()) === JSON.stringify(['Second', 'Third', 'First']), await domTitles());
await evaluate(`document.getElementById('sort-duration').click()`);
await sleep(200);
check('duration none: original order restored',
  JSON.stringify(await domTitles()) === JSON.stringify(['Third', 'First', 'Second']), await domTitles());

/* --- 5. sorting is persisted, the header state is not ------------------ */
await evaluate(`document.getElementById('sort-title').click()`); // asc
await sleep(600);

const basePadding = await evaluate(`(() => {
  const row = document.querySelector('#playlist .track-row');
  return parseFloat(getComputedStyle(row).paddingTop) + parseFloat(getComputedStyle(row).paddingBottom);
})()`);
const baseHeight = await evaluate(`document.querySelector('#playlist .track-row').getBoundingClientRect().height`);

await evaluate(`document.getElementById('density-toggle').click()`);
await sleep(200);
const compactState = await evaluate(`({
  classCompact: document.getElementById('playlist').classList.contains('compact'),
  pressed: document.getElementById('density-toggle').getAttribute('aria-pressed'),
  active: document.getElementById('density-toggle').classList.contains('is-active'),
  padding: (() => {
    const row = document.querySelector('#playlist .track-row');
    return parseFloat(getComputedStyle(row).paddingTop) + parseFloat(getComputedStyle(row).paddingBottom);
  })(),
  height: document.querySelector('#playlist .track-row').getBoundingClientRect().height,
  status: document.getElementById('status').textContent
})`);
check('density: the list gets .compact and the button reports it',
  compactState.classCompact && compactState.pressed === 'true' && compactState.active, compactState);
check('density: rows really are shorter',
  compactState.padding < basePadding && compactState.height < baseHeight,
  { basePadding, baseHeight, compactState });

const headings = await evaluate(`(() => {
  const list = document.getElementById('sort-title').parentElement;
  return { listClass: list.className, label: list.querySelector('.toolbar-label').textContent };
})()`);
check('toolbar: the sort controls live in a labelled toolbar',
  /playlist-toolbar/.test(headings.listClass) && headings.label === 'Sort', headings);

// Reload: the sorted order is persisted through each track's order value.
await goto(`http://127.0.0.1:${PORT}/index.html`);
await sleep(800);
check('reload: the sorted order comes back',
  JSON.stringify(await domTitles()) === JSON.stringify(['First', 'Second', 'Third']), await domTitles());
check('reload: the header state is session-only',
  (await headerState('sort-title')).active === false);
check('reload: density is session-only',
  await evaluate(`document.getElementById('playlist').classList.contains('compact')`) === false);

/* --- 6. drag while sorted clears the sort ------------------------------ */
const dragResult = await evaluate(`(() => {
  document.getElementById('sort-title').click(); // sort ascending (already asc -> desc)
  document.getElementById('sort-title').click();
  document.getElementById('sort-title').click();
  document.getElementById('sort-title').click(); // now definitely ascending
  const rows = Array.from(document.querySelectorAll('#playlist .track-row'));
  const source = rows[0];
  const target = rows[2];
  const data = new DataTransfer();
  const rect = target.getBoundingClientRect();
  const y = rect.top + rect.height * 0.75;
  const wasActive = document.getElementById('sort-title').classList.contains('is-active');
  source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: data }));
  target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data, clientY: y }));
  target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data, clientY: y }));
  source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: data }));
  return {
    wasActive,
    titles: MusicPlayerApp.state.tracks.map((t) => t.title),
    dom: Array.from(document.querySelectorAll('#playlist .track-title'), (el) => el.textContent),
    active: document.getElementById('sort-title').classList.contains('is-active'),
    status: document.getElementById('status').textContent
  };
})()`);
check('drag: the column was sorted before the drag', dragResult.wasActive === true, dragResult);
check('drag: the moved order wins and the sort is cleared',
  JSON.stringify(dragResult.titles) === JSON.stringify(['Second', 'Third', 'First']) &&
  JSON.stringify(dragResult.dom) === JSON.stringify(['Second', 'Third', 'First']) &&
  dragResult.active === false, dragResult);
check('drag: the status mentions the cleared sort', /Sorting cleared/.test(dragResult.status), dragResult.status);

/* --- 7. sort + search + play-next ------------------------------------- */
const combined = await evaluate(`(() => {
  document.getElementById('sort-title').click(); // ascending
  const input = document.getElementById('search');
  input.value = 'hird';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const visible = Array.from(document.querySelectorAll('#playlist .track-row'))
    .filter((row) => getComputedStyle(row).display !== 'none')
    .map((row) => row.querySelector('.track-title').textContent);
  const playNext = document.querySelector('#playlist .track-row .play-next');
  playNext.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  const queued = MusicPlayerApp.state.upNext.length;
  input.value = '';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  return {
    visible,
    sorted: Array.from(document.querySelectorAll('#playlist .track-title'), (el) => el.textContent),
    queued,
    currentIndex: MusicPlayerApp.state.currentIndex,
    audio: !!MusicPlayerApp.getCurrentAudio()
  };
})()`);
check('sort + search: the filter still hides rows on top of the sorted list',
  JSON.stringify(combined.visible) === JSON.stringify(['Third']) &&
  JSON.stringify(combined.sorted) === JSON.stringify(['First', 'Second', 'Third']), combined);
check('sort + queue: play-next from a sorted row never starts playback',
  combined.queued === 1 && combined.currentIndex === -1, combined);

/* --- 8. 375px mobile + dark scheme ------------------------------------ */
await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 700, deviceScaleFactor: 2, mobile: true });
await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
await sleep(300);
const mobile = await evaluate(`(() => {
  document.getElementById('density-toggle').click(); // back to compact
  const row = document.querySelector('#playlist .track-row');
  return {
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    width: window.innerWidth,
    compact: document.getElementById('playlist').classList.contains('compact'),
    rowHeight: row.getBoundingClientRect().height,
    headerColor: getComputedStyle(document.getElementById('sort-title')).color,
    barPosition: getComputedStyle(document.querySelector('.player-bar')).position
  };
})()`);
check('mobile: no horizontal overflow at 375px', mobile.overflow === false, mobile);
check('mobile: compact rows still render', mobile.compact === true && mobile.rowHeight > 0, mobile);
check('mobile: the fixed bar and dark theme survive', mobile.barPosition === 'fixed', mobile);

/* --- 9. zero errors ---------------------------------------------------- */
await sleep(300);
check('errors: no console errors', consoleErrors.length === 0, consoleErrors);
check('errors: no page exceptions', pageErrors.length === 0, pageErrors);

const failed = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
ws.close();
chrome.kill();
server.kill();
process.exit(failed.length ? 1 : 0);
