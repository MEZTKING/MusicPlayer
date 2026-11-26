/**
 * Scratch headless-Chrome smoke test for T11 (reorder, remove, search, .m3u).
 * Boots `python3 -m http.server`, drives the page over CDP and prints results.
 * Deleted again once the task is verified.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = process.cwd();
const PORT = 8123;
const CDP_PORT = 9333;
const DOWNLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-dl-'));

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
await send('Browser.setDownloadBehavior', {
  behavior: 'allow',
  downloadPath: DOWNLOAD_DIR,
  eventsEnabled: true
});

async function goto(url) {
  await send('Page.navigate', { url });
  await sleep(700);
}

await goto(`http://127.0.0.1:${PORT}/index.html`);

/* --- 1. boot ----------------------------------------------------------- */
check('boot: MusicPlayerApp is exposed', await evaluate('typeof window.MusicPlayerApp === "object"'));
check('boot: no console errors', consoleErrors.length === 0, consoleErrors);

/* --- 2. import three real WAVs ----------------------------------------- */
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
  window.__wav = wav;
  MusicPlayerApp.importFiles([
    wav('01 - Alpha - First.wav', 2),
    wav('02 - Beta - Second.wav', 2),
    wav('03 - Gamma - Third.wav', 2)
  ]);
  return MusicPlayerApp.state.tracks.map((t) => t.title);
})()`);
check('import: three tracks render in order',
  JSON.stringify(imported) === JSON.stringify(['First', 'Second', 'Third']), imported);

const rowInfo = await evaluate(`(() => {
  const rows = Array.from(document.querySelectorAll('#playlist .track-row'));
  return rows.map((row) => ({
    draggable: row.getAttribute('draggable'),
    remove: !!row.querySelector('.remove-track'),
    index: row.querySelector('.track-index').textContent
  }));
})()`);
check('rows: draggable + remove action',
  rowInfo.length === 3 && rowInfo.every((row) => row.draggable === 'true' && row.remove), rowInfo);

/* --- 3. drag row 0 below row 2 (real DragEvents) ----------------------- */
const dragResult = await evaluate(`(() => {
  const rows = Array.from(document.querySelectorAll('#playlist .track-row'));
  const source = rows[0];
  const target = rows[2];
  const data = new DataTransfer();
  const rect = target.getBoundingClientRect();
  const y = rect.top + rect.height * 0.75;
  source.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: data }));
  target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data, clientY: y }));
  const highlighted = !!document.querySelector('.track-row.is-drop-target');
  target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data, clientY: y }));
  source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: data }));
  return {
    highlighted,
    titles: Array.from(document.querySelectorAll('#playlist .track-title'), (el) => el.textContent),
    stateTitles: MusicPlayerApp.state.tracks.map((t) => t.title),
    orders: MusicPlayerApp.state.tracks.map((t) => t.order),
    indexes: Array.from(document.querySelectorAll('#playlist .track-index'), (el) => el.textContent),
    status: document.getElementById('status').textContent,
    dragging: document.querySelectorAll('.is-dragging, .is-drop-target').length
  };
})()`);
check('drag: the drop target is highlighted during the drag', dragResult.highlighted === true, dragResult);
check('drag: dropping below the last row moves the track to the end',
  JSON.stringify(dragResult.stateTitles) === JSON.stringify(['Second', 'Third', 'First']), dragResult);
check('drag: orders and row indices are renumbered',
  JSON.stringify(dragResult.orders) === '[0,1,2]' && JSON.stringify(dragResult.indexes) === '["1","2","3"]',
  dragResult);
check('drag: the status reports the move', /Moved "First" to position 3/.test(dragResult.status), dragResult.status);
check('drag: no drag classes are left behind', dragResult.dragging === 0);

/* --- 4. search is a visual filter -------------------------------------- */
const search = await evaluate(`(() => {
  const input = document.getElementById('search');
  input.value = 'BETA';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const visible = Array.from(document.querySelectorAll('#playlist .track-row'))
    .filter((row) => getComputedStyle(row).display !== 'none')
    .map((row) => row.querySelector('.track-title').textContent);
  const all = document.querySelectorAll('#playlist .track-row').length;
  const stateLength = MusicPlayerApp.state.tracks.length;
  input.value = 'zzzz';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const noMatch = {
    shown: Array.from(document.querySelectorAll('#playlist .track-row'))
      .filter((row) => getComputedStyle(row).display !== 'none').length,
    status: document.getElementById('status').textContent
  };
  input.value = '';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const restored = Array.from(document.querySelectorAll('#playlist .track-row'))
    .filter((row) => getComputedStyle(row).display !== 'none').length;
  return { visible, all, stateLength, noMatch, restored };
})()`);
check('search: only matching rows are displayed',
  JSON.stringify(search.visible) === JSON.stringify(['Second']), search);
check('search: the library is untouched', search.all === 3 && search.stateLength === 3, search);
check('search: a query without matches hides all rows and says so',
  search.noMatch.shown === 0 && /No tracks match "zzzz"/.test(search.noMatch.status), search.noMatch);
check('search: clearing the box shows every row again', search.restored === 3, search);

/* --- 5. remove the current track -------------------------------------- */
const removal = await evaluate(`(async () => {
  const rows = () => Array.from(document.querySelectorAll('#playlist .track-row'));
  rows()[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 500));
  const audioState = () => {
    const audio = MusicPlayerApp.getCurrentAudio();
    return { paused: audio ? audio.paused : null };
  };
  const playing = audioState();
  const nowTitle = document.getElementById('now-title').textContent;
  rows()[0].querySelector('.remove-track').dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 250));
  return {
    playing,
    nowTitle,
    after: audioState(),
    titles: MusicPlayerApp.state.tracks.map((t) => t.title),
    domTitles: Array.from(document.querySelectorAll('#playlist .track-title'), (el) => el.textContent),
    nowAfter: document.getElementById('now-title').textContent,
    playPressed: document.getElementById('play-pause').getAttribute('aria-pressed'),
    currentIndex: MusicPlayerApp.state.currentIndex,
    status: document.getElementById('status').textContent
  };
})()`);
check('remove: the track was playing before removal',
  removal.playing.paused === false && removal.nowTitle === 'Second', removal);
check('remove: the current track stops and the bar clears',
  removal.after.paused === true && removal.nowAfter === 'Nothing playing' && removal.playPressed === 'false',
  removal);
check('remove: the row is gone and the rest renumbered',
  JSON.stringify(removal.titles) === JSON.stringify(['Third', 'First']) &&
  JSON.stringify(removal.domTitles) === JSON.stringify(['Third', 'First']), removal);
check('remove: the status reports it', /Removed "Second"/.test(removal.status), removal.status);

/* --- 6. .m3u import (mixed case, one missing name) --------------------- */
const m3u = await evaluate(`(() => {
  const result = MusicPlayerApp.importM3U('#EXTM3U\\n#EXTINF:2,Gamma - Third\\n03 - GAMMA - Third.wav\\n#EXTINF:2,Alpha - First\\n01 - alpha - first.WAV\\nmissing.wav\\n');
  return {
    matched: result.matched.map((t) => t.title),
    unmatched: Array.from(result.unmatched),
    titles: MusicPlayerApp.state.tracks.map((t) => t.title),
    domTitles: Array.from(document.querySelectorAll('#playlist .track-title'), (el) => el.textContent),
    status: document.getElementById('status').textContent
  };
})()`);
check('m3u: names match case-insensitively and the playlist is replaced',
  JSON.stringify(m3u.titles) === JSON.stringify(['Third', 'First']), m3u);
check('m3u: unmatched names are reported',
  /not in your library: missing\.wav/.test(m3u.status) && m3u.unmatched.length === 1, m3u);
check('m3u: the row order follows the file order',
  JSON.stringify(m3u.domTitles) === JSON.stringify(['Third', 'First']), m3u);

/* --- 7. .m3u import and export through the real UI -------------------- */
await evaluate(`(() => {
  const text = '#EXTM3U\\n#EXTINF:2,Alpha - First\\n01 - alpha - first.WAV\\n03 - GAMMA - Third.wav\\n';
  const input = document.getElementById('m3u-input');
  const data = new DataTransfer();
  data.items.add(new File([text], 'chosen.m3u', { type: 'audio/x-mpegurl' }));
  input.files = data.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
await sleep(400);
const viaPicker = await evaluate(`({
  titles: MusicPlayerApp.state.tracks.map((t) => t.title),
  status: document.getElementById('status').textContent
})`);
check('m3u: the hidden picker path imports too',
  JSON.stringify(viaPicker.titles) === JSON.stringify(['First', 'Third']), viaPicker);

await evaluate(`document.getElementById('export-m3u').click()`);
await sleep(900);
const downloads = fs.readdirSync(DOWNLOAD_DIR);
const downloaded = downloads.find((name) => name.endsWith('.m3u'));
const downloadText = downloaded ? fs.readFileSync(path.join(DOWNLOAD_DIR, downloaded), 'utf8') : '';
const exportStatus = await evaluate(`document.getElementById('status').textContent`);
check('export: a .m3u file is downloaded', !!downloaded, downloads);
check('export: it is an extended playlist with the original file names',
  !!downloaded && downloadText.startsWith('#EXTM3U') &&
  downloadText.includes('01 - Alpha - First.wav') &&
  downloadText.includes('03 - Gamma - Third.wav'), downloadText);
check('export: the status confirms it', /Exported 2 tracks/.test(exportStatus), exportStatus);

/* --- 8. the order and the edits survive a reload ---------------------- */
await evaluate(`(() => {
  const input = document.getElementById('search');
  input.value = 'fir';
  input.dispatchEvent(new Event('input', { bubbles: true }));
})()`);
await goto(`http://127.0.0.1:${PORT}/index.html`);
await sleep(1000);
const reloaded = await evaluate(`({
  titles: MusicPlayerApp.state.tracks.map((t) => t.title),
  orders: MusicPlayerApp.state.tracks.map((t) => t.order),
  searchValue: document.getElementById('search').value,
  visible: Array.from(document.querySelectorAll('#playlist .track-row'))
    .filter((row) => getComputedStyle(row).display !== 'none').length,
  emptyHidden: document.getElementById('empty-state').hidden
})`);
check('reload: the edited order is restored',
  JSON.stringify(reloaded.titles) === JSON.stringify(['First', 'Third']), reloaded);
check('reload: the order values are renumbered', JSON.stringify(reloaded.orders) === '[0,1]', reloaded);
check('reload: the search box starts empty and unfiltered',
  reloaded.searchValue === '' && reloaded.visible === 2, reloaded);

/* --- 9. no errors anywhere -------------------------------------------- */
check('no page exceptions', pageErrors.length === 0, pageErrors);
check('no console errors', consoleErrors.length === 0, consoleErrors);

// mobile: no horizontal overflow with the extra row action
await send('Emulation.setDeviceMetricsOverride', {
  width: 375, height: 720, deviceScaleFactor: 2, mobile: true
});
await sleep(300);
const mobile = await evaluate(`({
  overflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
  actionVisible: (() => {
    const button = document.querySelector('#playlist .remove-track');
    const rect = button.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  })()
})`);
check('mobile: no horizontal overflow and the remove action is tappable',
  mobile.overflow && mobile.actionVisible, mobile);

const failed = results.filter((result) => !result.ok);
for (const result of results) {
  console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name}`);
}
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);

ws.close();
chrome.kill('SIGKILL');
server.kill('SIGKILL');
process.exit(failed.length === 0 ? 0 : 1);
