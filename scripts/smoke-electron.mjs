#!/usr/bin/env node
/**
 * scripts/smoke-electron.mjs — run the Windows app's own code here and check it.
 *
 *   node scripts/smoke-electron.mjs
 *   node scripts/smoke-electron.mjs --keep      (leave the temp profile behind)
 *   node scripts/smoke-electron.mjs --help
 *
 * The Windows build (dist/MusicPlayer-windows-x64.zip → MusicPlayer.exe) cannot
 * be started on this Linux machine: it is a real Windows executable. What *can*
 * run here is everything inside it — desktop/main.js and the copied web app in
 * desktop/www/ — on the Linux Electron binary from desktop/node_modules. This
 * script launches exactly that pair, the same files electron-builder packs into
 * the exe, and drives it over the Chrome DevTools Protocol the way a user would:
 *
 *   1. it boots: the page is at musicplayer://local/index.html, no console
 *      errors, no exceptions, and every request goes to that one origin (the
 *      .woff2 fonts included, so the custom scheme's content types work);
 *   2. four WAV fixtures are handed to #file-input through DOM.setFileInputFiles
 *      (the same path a file picker takes): four rows with resolved durations;
 *   3. a row is clicked with a real, trusted mouse event (not element.click(),
 *      so this also proves playback survives Chromium's autoplay policy): the
 *      audio element is not paused and its currentTime advances;
 *   4. a volume change writes the settings to localStorage and the imported
 *      tracks are written to IndexedDB;
 *   5. Electron is quit cleanly, then relaunched on the SAME profile directory:
 *      the library and the settings are back, and nothing starts playing.
 *
 * It is deliberately dependency-free (Node 22's built-in fetch and WebSocket)
 * so the Windows app can be proven with no test framework and no npm install
 * beyond desktop/ itself. It is a smoke script, not a node:test suite: it lives
 * outside test/ on purpose and exits 0/1 with a readable report.
 *
 * What this script does NOT prove (recorded honestly in the README): that
 * MusicPlayer.exe starts on Windows, that the window looks right on a Windows
 * desktop, or anything about the Android APK.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DESKTOP_DIR = path.join(ROOT, 'desktop');
const WWW_DIR = path.join(DESKTOP_DIR, 'www');
const FIXTURES_DIR = path.join(ROOT, 'test', 'fixtures');

/** The page the shipped main.js loads; nothing else may be requested. */
const APP_URL = 'musicplayer://local/index.html';

/**
 * Every URL the page is allowed to ask for. The web app is served from the
 * custom scheme, its audio and cover art are blob: URLs created on that origin,
 * and index.html carries an inline data: favicon. An http(s) request — i.e. the
 * app secretly reaching the network — is a failure, not noise.
 */
const ALLOWED_URL_PREFIXES = ['musicplayer://local/', 'blob:musicplayer://local/', 'blob:null/', 'data:'];

/** The four generated WAV tones, in import order (0.5 s, 1 s, 2 s, 3 s). */
const FIXTURES = [
  '01 - Test Tone - Short Blip.wav',
  '02 - Test Tone - One Second.wav',
  '03 - Test Tone - Two Seconds.wav',
  '04 - Test Tone - Three Seconds.wav'
];

/** What the app should render for those four files, per the web README. */
const EXPECTED_DURATIONS = ['0:00', '0:01', '0:02', '0:03'];

const IMPORT_TIMEOUT_MS = 30000;
const PLAYBACK_TIMEOUT_MS = 20000;
const STORE_TIMEOUT_MS = 20000;
const QUIT_TIMEOUT_MS = 20000;

/* -------------------------------------------------------------------------
 * Reporting
 * ---------------------------------------------------------------------- */

const results = [];
let failures = 0;
let logError = false;

function log(message) {
  process.stdout.write(message + '\n');
}

/** One check: `ok`/`FAIL` plus the value that was observed. */
function check(label, passed, detail) {
  results.push({ label, passed: Boolean(passed) });
  if (!passed) {
    failures += 1;
  }
  const suffix = detail === undefined || detail === null || detail === '' ? '' : ' — ' + detail;
  log((passed ? 'ok   ' : 'FAIL ') + label + suffix);
  return Boolean(passed);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* -------------------------------------------------------------------------
 * A minimal CDP client (built-in WebSocket, no packages)
 * ---------------------------------------------------------------------- */

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = [];
    socket.addEventListener('message', (event) => this.onMessage(event.data));
    socket.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) {
        reject(new Error('the DevTools connection closed'));
      }
      this.pending.clear();
    });
  }

  static async connect(url) {
    if (typeof WebSocket !== 'function') {
      throw new Error('this script needs Node 22 (built-in WebSocket); run it with Node 22');
    }
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('could not open ' + url)), { once: true });
    });
    return new Cdp(socket);
  }

  onMessage(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch (error) {
      return;
    }
    if (message.id) {
      const entry = this.pending.get(message.id);
      if (!entry) {
        return;
      }
      this.pending.delete(message.id);
      if (message.error) {
        entry.reject(new Error('CDP ' + entry.method + ' failed: ' + message.error.message));
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    for (const handler of this.handlers) {
      handler(message);
    }
  }

  onEvent(handler) {
    this.handlers.push(handler);
  }

  send(method, params) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.socket.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  close() {
    try {
      this.socket.close();
    } catch (error) {
      /* already closed */
    }
  }
}

/* -------------------------------------------------------------------------
 * Launching Electron
 * ---------------------------------------------------------------------- */

/**
 * The Linux Electron binary installed into desktop/node_modules.
 *
 * Electron 45 ships no install script: `npm ci` only unpacks the JavaScript and
 * the binary arrives the first time anything requires the package (that is what
 * `npm start` does). The smoke runs the binary directly, so it triggers the same
 * lazy download through the package's own install.js when it has to.
 */
function electronBinary() {
  const packageDir = path.join(DESKTOP_DIR, 'node_modules', 'electron');
  if (!fs.existsSync(packageDir)) {
    throw new Error('desktop/node_modules/electron is missing — run `cd desktop && npm ci` first');
  }
  const read = () => {
    const location = path.join(packageDir, 'path.txt');
    if (!fs.existsSync(location)) {
      return null;
    }
    const relative = fs.readFileSync(location, 'utf8').trim();
    const binary = path.join(packageDir, 'dist', relative);
    return relative && fs.existsSync(binary) ? binary : null;
  };
  let binary = read();
  if (binary) {
    return binary;
  }
  log('      (Electron 45 fetches its binary on first use — running its install.js once)');
  const installer = spawnSync(process.execPath, [path.join(packageDir, 'install.js')], { stdio: 'inherit' });
  binary = read();
  if (installer.status !== 0 || !binary) {
    throw new Error('could not install the Electron binary — run `cd desktop && npm start` once, then retry');
  }
  return binary;
}

/** `xvfb-run -a` when Xvfb exists, else Electron's own headless Ozone platform. */
function headlessLauncher() {
  const resolved = findExecutable('xvfb-run');
  if (resolved) {
    return { command: resolved, prefix: ['-a'], mode: 'xvfb-run -a' };
  }
  return { command: electronBinary(), prefix: [], mode: '--ozone-platform=headless', headlessFlag: true };
}

function findExecutable(name) {
  const fromPath = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of fromPath) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (error) {
      /* keep looking */
    }
  }
  return null;
}

/**
 * Start the app on `userDataDir` and resolve once the DevTools endpoint is up.
 * A random debugging port (0) keeps two runs from colliding; Electron prints
 * the real one on stderr.
 */
async function launch({ userDataDir, launcher, binary }) {
  const args = [];
  if (launcher.headlessFlag) {
    args.push('--ozone-platform=headless');
  }
  args.push(
    '--user-data-dir=' + userDataDir,
    '--remote-debugging-port=0',
    '--disable-gpu',
    // This machine runs as root, where Chromium's sandbox refuses to start.
    // Nothing about the app changes: this is how any headless CI box runs it.
    '--no-sandbox',
    DESKTOP_DIR
  );
  const env = { ...process.env };
  // Electron rejects a few Node flags Chromium hands to it; NODE_OPTIONS set by
  // the surrounding shell would otherwise print an error on every launch.
  delete env.NODE_OPTIONS;
  const child = spawn(launcher.command, [...launcher.prefix, binary, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
    // Its own process group, so quitting takes xvfb-run, Xvfb and Electron down
    // together and the next run really is the only instance on this profile.
    detached: true
  });

  let stderr = '';
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });

  const endpoint = await waitForPort(() => {
    const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr + stdout);
    return match ? match[1] : null;
  }, 30000);

  return { child, exited, endpoint, stderr: () => stderr, stdout: () => stdout };
}

async function waitForPort(read, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = read();
    if (value) {
      return value;
    }
    await delay(100);
  }
  throw new Error('Electron did not open a DevTools port within ' + timeout + ' ms');
}

/** Quit through SIGTERM (a clean close, so IndexedDB and window state flush). */
async function quit(run) {
  if (run.child.exitCode !== null) {
    return { code: run.child.exitCode, signal: null };
  }
  try {
    process.kill(-run.child.pid, 'SIGTERM');
  } catch (error) {
    try {
      run.child.kill('SIGTERM');
    } catch (inner) {
      /* already gone */
    }
  }
  const outcome = await Promise.race([run.exited, delay(QUIT_TIMEOUT_MS).then(() => null)]);
  if (outcome === null) {
    try {
      process.kill(-run.child.pid, 'SIGKILL');
    } catch (error) {
      /* already gone */
    }
    await run.exited;
    throw new Error('Electron did not quit within ' + QUIT_TIMEOUT_MS + ' ms');
  }
  // The browser process is gone; give the profile a moment to finish flushing.
  await delay(300);
  return outcome;
}

/* -------------------------------------------------------------------------
 * Attaching to the page
 * ---------------------------------------------------------------------- */

async function pageTarget(browserEndpoint, timeout) {
  const base = browserEndpoint.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '');
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(base + '/json/list');
      const targets = await response.json();
      const page = targets.find((target) => target.type === 'page' && String(target.url).startsWith('musicplayer://local/'));
      if (page && page.webSocketDebuggerUrl) {
        return page;
      }
      lastError = new Error('no musicplayer:// page yet (targets: ' +
        targets.map((target) => target.type + ' ' + target.url).join(', ') + ')');
    } catch (error) {
      lastError = error;
    }
    await delay(150);
  }
  throw new Error('could not find the app page: ' + (lastError && lastError.message));
}

/** Attach, enable the domains the checks need and collect console/network noise. */
async function attach(target) {
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  const state = {
    cdp,
    consoleErrors: [],
    exceptions: [],
    requests: [],
    responses: []
  };
  cdp.onEvent((message) => {
    if (message.method === 'Runtime.consoleAPICalled') {
      if (message.params.type === 'error') {
        state.consoleErrors.push(describeConsole(message.params));
      }
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails || {};
      state.exceptions.push((details.exception && details.exception.description) || details.text || 'exception');
      return;
    }
    if (message.method === 'Log.entryAdded') {
      const entry = message.params.entry || {};
      if (entry.level === 'error') {
        logError = true;
        state.consoleErrors.push(entry.text + (entry.url ? ' (' + entry.url + ')' : ''));
      }
      return;
    }
    if (message.method === 'Network.requestWillBeSent') {
      state.requests.push({ url: message.params.request.url, type: message.params.type });
      return;
    }
    if (message.method === 'Network.responseReceived') {
      state.responses.push({ url: message.params.response.url, status: message.params.response.status, mime: message.params.response.mimeType });
    }
  });
  await Promise.all([
    cdp.send('Runtime.enable'),
    cdp.send('Log.enable'),
    cdp.send('Network.enable'),
    cdp.send('Page.enable'),
    cdp.send('DOM.enable')
  ]);
  state.evaluate = (expression) => evaluate(cdp, expression);
  state.reload = () => reloadPage(cdp);
  state.close = () => cdp.close();
  return state;
}

function describeConsole(params) {
  return (params.args || [])
    .map((arg) => {
      if (arg && typeof arg.value === 'string') {
        return arg.value;
      }
      if (arg && arg.description) {
        return arg.description;
      }
      return arg && arg.type ? arg.type : 'argument';
    })
    .join(' ');
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  if (result.exceptionDetails) {
    const details = result.exceptionDetails;
    throw new Error('page exception: ' + ((details.exception && details.exception.description) || details.text));
  }
  return result.result.value;
}

async function reloadPage(cdp) {
  const loaded = new Promise((resolve) => {
    const handler = (message) => {
      if (message.method === 'Page.loadEventFired') {
        resolve();
      }
    };
    cdp.onEvent(handler);
  });
  await cdp.send('Page.reload', { ignoreCache: false });
  await Promise.race([loaded, delay(20000)]);
  // Let DOMContentLoaded handlers (init) run and the first paint settle.
  await delay(500);
}

/* -------------------------------------------------------------------------
 * Waiting helpers
 * ---------------------------------------------------------------------- */

async function waitFor(label, probe, timeout) {
  const deadline = Date.now() + (timeout || 15000);
  let last = null;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) {
        return value;
      }
      last = value;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  const reason = lastError ? ' (last error: ' + lastError.message + ')' : ' (last value: ' + JSON.stringify(last) + ')';
  throw new Error('timed out waiting for ' + label + reason);
}

/* -------------------------------------------------------------------------
 * Page-side probes
 * ---------------------------------------------------------------------- */

const ROWS_SCRIPT = `(() => Array.from(document.querySelectorAll('#playlist .track-row')).map((row) => {
  const duration = row.querySelector('.track-duration');
  const title = row.querySelector('.track-title');
  return {
    title: title ? title.textContent.trim() : '',
    duration: duration ? duration.textContent.trim() : ''
  };
}))()`;

const AUDIO_SCRIPT = `(() => {
  const app = window.MusicPlayerApp;
  const audio = app && typeof app.getUiAudio === 'function' ? app.getUiAudio() : document.querySelector('audio');
  if (!audio) {
    return { exists: false };
  }
  return {
    exists: true,
    paused: audio.paused,
    ended: audio.ended,
    currentTime: audio.currentTime,
    duration: Number.isFinite(audio.duration) ? audio.duration : null,
    volume: audio.volume,
    muted: audio.muted,
    src: audio.src,
    playing: app && app.state ? app.state.isPlaying === true : null
  };
})()`;

const SETTINGS_SCRIPT = `(() => {
  let raw = null;
  try {
    raw = window.localStorage.getItem('music-player-settings.v1');
  } catch (error) {
    return { available: false, error: String(error) };
  }
  return { available: true, raw: raw, value: raw === null ? null : JSON.parse(raw) };
})()`;

const COUNT_SCRIPT = `(() => new Promise((resolve) => {
  const request = window.indexedDB.open('music-player-library');
  request.onerror = () => resolve({ ok: false, error: 'open failed' });
  request.onsuccess = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains('tracks')) {
      db.close();
      resolve({ ok: true, count: 0, names: [] });
      return;
    }
    const tx = db.transaction('tracks', 'readonly');
    const store = tx.objectStore('tracks');
    const countRequest = store.count();
    const allRequest = store.getAll();
    tx.oncomplete = () => {
      const records = Array.isArray(allRequest.result) ? allRequest.result : [];
      db.close();
      resolve({
        ok: true,
        count: countRequest.result,
        names: records.map((record) => record && record.name).filter(Boolean).sort(),
        durations: records.map((record) => record && record.duration).filter((value) => typeof value === 'number')
      });
    };
    tx.onerror = () => {
      db.close();
      resolve({ ok: false, error: 'transaction failed' });
    };
  };
}))()`;

/* -------------------------------------------------------------------------
 * The checks
 * ---------------------------------------------------------------------- */

function assertNoRemoteRequests(page, label) {
  const offending = page.requests.filter((request) => !ALLOWED_URL_PREFIXES.some((prefix) => request.url.startsWith(prefix)));
  check(label + ': every request stays on musicplayer://local/ (' + page.requests.length + ' requests)', offending.length === 0,
    offending.slice(0, 5).map((request) => request.url).join(', '));
  return offending;
}

function assertNoConsoleErrors(page, label) {
  const problems = page.consoleErrors.concat(page.exceptions);
  check(label + ': zero console errors and no page exceptions', problems.length === 0, problems.slice(0, 5).join(' | '));
  return problems;
}

async function importFixtures(page) {
  const document = await page.cdp.send('DOM.getDocument', { depth: 1 });
  const { nodeId } = await page.cdp.send('DOM.querySelector', { nodeId: document.root.nodeId, selector: '#file-input' });
  if (!nodeId) {
    throw new Error('the page has no #file-input');
  }
  await page.cdp.send('DOM.setFileInputFiles', {
    nodeId,
    files: FIXTURES.map((name) => path.join(FIXTURES_DIR, name))
  });
}

/** Click the row at `index` with a trusted mouse event, after scrolling it into view. */
async function clickRow(page, index) {
  const point = await page.evaluate(`(() => {
    const row = document.querySelectorAll('#playlist .track-row')[${index}];
    if (!row) {
      return null;
    }
    row.scrollIntoView({ block: 'center' });
    const rect = row.getBoundingClientRect();
    return { x: Math.round(rect.left + Math.min(rect.width / 2, 120)), y: Math.round(rect.top + rect.height / 2) };
  })()`);
  if (!point) {
    throw new Error('there is no row ' + index + ' to click');
  }
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  await page.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  return point;
}

async function setVolume(page, value) {
  return page.evaluate(`(() => {
    const slider = document.getElementById('volume');
    if (!slider) {
      return false;
    }
    slider.value = '${value}';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
}

async function toggleShuffle(page) {
  return page.evaluate(`(() => {
    const button = document.getElementById('shuffle');
    if (!button) {
      return null;
    }
    button.click();
    return button.getAttribute('aria-pressed');
  })()`);
}

/**
 * The first run: boot, import, play, persist, quit. Returns the observed state
 * so the second run can be compared against it.
 */
async function firstRun(page) {
  log('');
  log('run 1 — boot, import, playback, persistence');

  const location = await page.evaluate('window.location.href');
  check('run 1: the page loaded at ' + APP_URL, location === APP_URL, location);
  const title = await page.evaluate('document.title');
  check('run 1: the window shows the music player page', /Music Player/i.test(String(title)), title);

  // Fonts come over musicplayer:// too: without the explicit woff2 content type
  // the browser drops them and the page falls back to Georgia/system-ui.
  await page.evaluate('document.fonts.ready.then(() => true)');
  const fonts = await page.evaluate(`Array.from(document.fonts).map((font) => ({ family: font.family, status: font.status }))`);
  const loadedFonts = fonts.filter((font) => font.status === 'loaded');
  check('run 1: the local web fonts loaded over the custom scheme', loadedFonts.length >= 2,
    loadedFonts.map((font) => font.family).join(', ') || 'none loaded');

  const rowsBefore = await page.evaluate(ROWS_SCRIPT);
  check('run 1: the empty library starts with no rows', rowsBefore.length === 0, rowsBefore.length + ' rows');

  await importFixtures(page);
  const rows = await waitFor('four imported rows', async () => {
    const current = await page.evaluate(ROWS_SCRIPT);
    return current.length === 4 ? current : null;
  }, IMPORT_TIMEOUT_MS);
  check('run 1: four fixtures imported through #file-input', rows.length === 4,
    rows.map((row) => row.title).join(', '));

  const durations = await waitFor('resolved durations', async () => {
    const current = await page.evaluate(ROWS_SCRIPT);
    return current.every((row) => /^\d+:\d\d$/.test(row.duration)) ? current : null;
  }, IMPORT_TIMEOUT_MS);
  const durationLabels = durations.map((row) => row.duration);
  check('run 1: every row resolved its duration', JSON.stringify(durationLabels) === JSON.stringify(EXPECTED_DURATIONS),
    durationLabels.join(', '));

  const afterImport = await page.evaluate(AUDIO_SCRIPT);
  const playingAfterImport = afterImport.exists && (afterImport.paused === false || afterImport.playing === true);
  check('run 1: importing does not start playback', !playingAfterImport,
    afterImport.exists ? 'paused=' + afterImport.paused + ' isPlaying=' + afterImport.playing : 'no audio element yet');

  // Row index 2 is the 2-second tone: long enough to observe a moving clock.
  const point = await clickRow(page, 2);
  const playing = await waitFor('playback to start', async () => {
    const audio = await page.evaluate(AUDIO_SCRIPT);
    return audio.exists && audio.paused === false ? audio : null;
  }, PLAYBACK_TIMEOUT_MS);
  check('run 1: clicking a row plays it (trusted click at ' + point.x + ',' + point.y + ')',
    playing.paused === false && playing.playing === true,
    'paused=' + playing.paused + ' isPlaying=' + playing.playing + ' volume=' + playing.volume);

  const clock = await waitFor('audio to actually advance', async () => {
    const audio = await page.evaluate(AUDIO_SCRIPT);
    return audio.exists && audio.currentTime > 0.15 ? audio : null;
  }, PLAYBACK_TIMEOUT_MS);
  const later = await waitFor('the clock to keep moving', async () => {
    const audio = await page.evaluate(AUDIO_SCRIPT);
    return audio.exists && audio.currentTime > clock.currentTime + 0.1 ? audio : null;
  }, PLAYBACK_TIMEOUT_MS);
  check('run 1: real audio is progressing (currentTime ' + clock.currentTime.toFixed(2) + 's → ' + later.currentTime.toFixed(2) + 's)',
    later.currentTime > clock.currentTime, 'src=' + String(later.src).slice(0, 40) + '…');

  const nowTitle = await page.evaluate(`(() => {
    const node = document.getElementById('now-title');
    return node ? node.textContent.trim() : '';
  })()`);
  check('run 1: the player bar names the playing track', nowTitle === 'Two Seconds', nowTitle);

  // A user-visible control change, so the settings are written the way a real
  // user writes them (the volume slider's input event), not by poking the API.
  await setVolume(page, 0.42);
  const shufflePressed = await toggleShuffle(page);
  const settings = await waitFor('the settings to be written', async () => {
    const current = await page.evaluate(SETTINGS_SCRIPT);
    return current.available && current.value ? current : null;
  }, STORE_TIMEOUT_MS);
  check('run 1: settings reached localStorage (volume ' + settings.value.volume + ', shuffle ' + settings.value.shuffle + ')',
    Math.abs(settings.value.volume - 0.42) < 0.0001 && settings.value.shuffle === true && shufflePressed === 'true',
    'raw=' + settings.raw);

  const audioVolume = await page.evaluate(AUDIO_SCRIPT);
  check('run 1: the volume change reached the audio element', Math.abs(audioVolume.volume - 0.42) < 0.0001,
    'element volume=' + audioVolume.volume + ' muted=' + audioVolume.muted);

  const store = await waitFor('four IndexedDB records', async () => {
    const current = await page.evaluate(COUNT_SCRIPT);
    return current.ok && current.count === 4 ? current : null;
  }, STORE_TIMEOUT_MS);
  check('run 1: four tracks were saved to IndexedDB', store.count === 4, store.names.join(', '));

  // IndexedDB writes land after the debounce; a short settle keeps the restart
  // check from racing the disk.
  await delay(1500);
  assertNoConsoleErrors(page, 'run 1');
  assertNoRemoteRequests(page, 'run 1');

  const fontRequests = page.requests.filter((request) => /\.woff2$/.test(request.url));
  check('run 1: the .woff2 fonts were served over musicplayer:// (' + fontRequests.length + ')', fontRequests.length >= 2,
    fontRequests.slice(0, 3).map((request) => request.url).join(', '));
  const badMime = page.responses.filter((response) => /\.woff2$/.test(response.url) && !/font\/woff2/.test(String(response.mime)));
  check('run 1: every font came back as font/woff2', badMime.length === 0,
    badMime.map((response) => response.url + ' → ' + response.mime).join(', '));

  return { settings: settings.value, audio: later };
}

/** The second run on the same profile: nothing is imported again. */
async function secondRun(page, expected) {
  log('');
  log('run 2 — restart on the same profile');

  const location = await page.evaluate('window.location.href');
  check('run 2: the app reopened at ' + APP_URL, location === APP_URL, location);

  const rows = await waitFor('the restored library', async () => {
    const current = await page.evaluate(ROWS_SCRIPT);
    return current.length === 4 ? current : null;
  }, IMPORT_TIMEOUT_MS);
  check('run 2: the library was restored from IndexedDB', rows.length === 4,
    rows.map((row) => row.title).join(', '));
  check('run 2: the restored rows still show their durations',
    rows.every((row) => /^\d+:\d\d$/.test(row.duration)), rows.map((row) => row.duration).join(', '));

  const settings = await page.evaluate(SETTINGS_SCRIPT);
  check('run 2: the settings survived the restart (volume ' + (settings.value && settings.value.volume) + ', shuffle ' +
    (settings.value && settings.value.shuffle) + ')',
  Boolean(settings.value) && Math.abs(settings.value.volume - expected.volume) < 0.0001 && settings.value.shuffle === true,
  settings.raw);

  const ui = await page.evaluate(`(() => ({
    volume: document.getElementById('volume') ? document.getElementById('volume').value : null,
    shuffle: document.getElementById('shuffle') ? document.getElementById('shuffle').getAttribute('aria-pressed') : null,
    playPause: document.getElementById('play-pause') ? document.getElementById('play-pause').getAttribute('aria-pressed') : null
  }))()`);
  check('run 2: the controls were repainted from the saved settings (slider ' + ui.volume + ', shuffle ' + ui.shuffle + ')',
    Math.abs(Number(ui.volume) - expected.volume) < 0.0001 && ui.shuffle === 'true', JSON.stringify(ui));

  const audio = await page.evaluate(AUDIO_SCRIPT);
  const autoPlaying = audio.exists && (audio.paused === false || audio.currentTime > 0);
  check('run 2: nothing auto-plays on launch', !autoPlaying,
    audio.exists ? 'paused=' + audio.paused + ' currentTime=' + audio.currentTime : 'no audio element created yet');
  check('run 2: the transport still reads as paused', ui.playPause === 'false', 'aria-pressed=' + ui.playPause);

  // A full reload proves the restore is the storage talking, not leftover DOM.
  await page.reload();
  const reloadedRows = await waitFor('the library after a reload', async () => {
    const current = await page.evaluate(ROWS_SCRIPT);
    return current.length === 4 ? current : null;
  }, IMPORT_TIMEOUT_MS);
  const reloadedAudio = await page.evaluate(AUDIO_SCRIPT);
  check('run 2: a reload restores the same four tracks and stays silent',
    reloadedRows.length === 4 && !(reloadedAudio.exists && reloadedAudio.paused === false),
    reloadedRows.length + ' rows, ' + (reloadedAudio.exists ? 'paused=' + reloadedAudio.paused : 'no audio element'));
  assertNoConsoleErrors(page, 'run 2');
  assertNoRemoteRequests(page, 'run 2');
}

/* -------------------------------------------------------------------------
 * CLI
 * ---------------------------------------------------------------------- */

function usage() {
  return [
    'Usage: node scripts/smoke-electron.mjs [--keep] [--help]',
    '',
    'Runs the Windows app\'s code on this machine: it launches the Linux Electron',
    'binary from desktop/node_modules with desktop/main.js and the copied web app in',
    'desktop/www/ (the exact files electron-builder packs into MusicPlayer.exe), and',
    'drives it over the Chrome DevTools Protocol.',
    '',
    'Checks: the page boots at musicplayer://local/index.html with no console errors',
    'and no network requests; four WAV fixtures are imported through #file-input; a',
    'clicked row really plays; the settings reach localStorage and the library',
    'reaches IndexedDB; after a clean quit and a relaunch on the same profile the',
    'library and settings are back and nothing auto-plays.',
    '',
    'It cannot start MusicPlayer.exe itself — that is a Windows binary — so this',
    'proves the code inside the Windows app, not the Windows app on Windows.',
    '',
    '  --keep      leave the temporary profile directory behind for inspection',
    '  --help, -h  show this help',
    '',
    'Requires: Node 22 (built-in fetch and WebSocket) and desktop/node_modules',
    '(cd desktop && npm ci). Xvfb is used when present; otherwise Electron runs',
    'with --ozone-platform=headless.'
  ].join('\n');
}

/** parseArgs(argv) -> {keep, help}; throws on anything else. */
function parseArgs(argv) {
  const options = { keep: false, help: false };
  for (const arg of Array.isArray(argv) ? argv : []) {
    const value = String(arg);
    if (value === '--help' || value === '-h') {
      options.help = true;
    } else if (value === '--keep') {
      options.keep = true;
    } else {
      throw new Error('unknown argument: ' + value);
    }
  }
  return options;
}

function prepareFixtures() {
  if (!fs.existsSync(FIXTURES_DIR)) {
    fs.mkdirSync(FIXTURES_DIR, { recursive: true });
  }
  const missing = FIXTURES.filter((name) => !fs.existsSync(path.join(FIXTURES_DIR, name)));
  if (missing.length === 0) {
    return;
  }
  // The suite generates these itself; the smoke does the same rather than
  // requiring a manual step first.
  const generator = path.join(ROOT, 'scripts', 'make-fixtures.js');
  const child = spawn(process.execPath, [generator], { stdio: 'ignore' });
  return new Promise((resolve, reject) => {
    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error('could not generate the audio fixtures (node scripts/make-fixtures.js exited ' + code + ')'));
      }
    });
    child.on('error', reject);
  });
}

function banner(launcher) {
  log('Electron smoke — the shipped Windows app code, run here');
  log('  app:      ' + path.relative(ROOT, DESKTOP_DIR) + '/main.js + ' + path.relative(ROOT, WWW_DIR) + '/');
  log('  electron: ' + path.relative(ROOT, electronBinary()) + ' (Linux binary)');
  log('  headless: ' + launcher.mode);
}

async function main(argv) {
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
    log(usage());
    return 0;
  }

  logError = false;
  const launcher = headlessLauncher();
  const binary = electronBinary();
  if (!fs.existsSync(path.join(WWW_DIR, 'index.html'))) {
    throw new Error('desktop/www/ is missing — run `node scripts/sync-web.js desktop` first');
  }
  await prepareFixtures();
  banner(launcher);

  const userDataDir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'musicplayer-smoke-'));
  log('  profile:  ' + userDataDir + ' (kept after the run, deleted unless --keep)');

  let firstPage = null;
  let secondPage = null;
  try {
    /* ---- run 1 ---- */
    const run1 = await launch({ userDataDir, launcher, binary });
    try {
      const target = await pageTarget(run1.endpoint, 30000);
      firstPage = await attach(target);
      // Reload once so every console message and request of a full page load
      // is observed from the first byte, not just the tail after attaching.
      await firstPage.reload();
      const observed = await firstRun(firstPage);
      firstPage.close();
      firstPage = null;
      await quit(run1);

      const windowStatePath = path.join(userDataDir, 'window-state.json');
      let windowState = null;
      try {
        windowState = JSON.parse(fs.readFileSync(windowStatePath, 'utf8'));
      } catch (error) {
        windowState = null;
      }
      check('run 1: the window size and position were saved to the profile (userData/window-state.json)',
        Boolean(windowState) && typeof windowState.width === 'number' && typeof windowState.height === 'number' &&
        typeof windowState.x === 'number' && typeof windowState.y === 'number',
        windowState ? JSON.stringify(windowState) : 'no window-state.json');

      /* ---- run 2, same profile ---- */
      const run2 = await launch({ userDataDir, launcher, binary });
      try {
        const target = await pageTarget(run2.endpoint, 30000);
        secondPage = await attach(target);
        await secondRun(secondPage, observed.settings);
        secondPage.close();
        secondPage = null;
      } finally {
        await quit(run2);
      }
    } finally {
      if (firstPage) {
        firstPage.close();
      }
      if (run1.child.exitCode === null) {
        await quit(run1).catch(() => {});
      }
    }
  } finally {
    if (!options.keep) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch (error) {
        /* a leftover temp profile is harmless */
      }
    } else {
      log('');
      log('kept the profile at ' + userDataDir);
    }
  }

  const passed = results.filter((result) => result.passed).length;
  log('');
  log(passed + '/' + results.length + ' checks passed');
  if (logError) {
    log('(at least one Log.entryAdded error was counted as a console error)');
  }
  if (failures > 0) {
    log('FAILED: ' + failures + ' check(s) did not pass');
    log('This ran the Windows app\'s own main.js + www on the Linux Electron binary.');
    return 1;
  }
  log('PASSED: the shipped desktop/main.js + desktop/www work end to end — import, playback,');
  log('saved library and settings across a restart, no console errors, no network requests.');
  log('Not proven here: MusicPlayer.exe starting on Windows (a Windows binary this machine cannot run).');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error('');
    console.error('the smoke could not run: ' + (error && error.stack ? error.stack : error));
    process.exitCode = 1;
  });
}

export { main, parseArgs, usage, ALLOWED_URL_PREFIXES, FIXTURES, EXPECTED_DURATIONS };
