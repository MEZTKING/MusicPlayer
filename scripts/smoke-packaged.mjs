#!/usr/bin/env node
/**
 * npm run smoke:win — open the packaged Windows app and check it really works.
 *
 *   node scripts/smoke-packaged.mjs
 *
 * It runs the host Electron (found through desktop/package.json) on the packaged
 * app folder desktop/out/<productName>/resources/app — the same files that are
 * in the release zip — and drives it over the DevTools protocol with Node's
 * built-in WebSocket and fetch (no packages).
 *
 * Run 1: the page opens with no console errors; a 1280 × 800 picture is saved
 * to release/smoke/first-open-desktop.png; the first Tab focuses a visible
 * control; a short WAV made by scripts/make-fixtures.js is handed to the Add
 * files input and its playlist row appears. Electron is then closed.
 * Run 2: Electron is opened again on the same data folder and the row is back.
 *
 * The data folder is a fresh fs.mkdtempSync(os.tmpdir()) folder: APPDATA,
 * XDG_CONFIG_HOME and HOME point at it, and --user-data-dir points at
 * <that folder>/<productName> (Windows ignores APPDATA for Electron's own data
 * folder, so the switch keeps the person's real library untouched). It is
 * removed at the end.
 *
 * Prints PASS or FAIL for: first open, no console errors, keyboard focus,
 * file added, file kept after relaunch. Exits 1 on any FAIL.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SCRIPT), '..');
const DESKTOP_PACKAGE_PATH = path.join(ROOT, 'desktop', 'package.json');
const PICTURE = path.join(ROOT, 'release', 'smoke', 'first-open-desktop.png');
const APP_URL = 'musicplayer://local/index.html';
const ROW_TIMEOUT_MS = 10000;
const LAUNCH_TIMEOUT_MS = 30000;
const CLOSE_TIMEOUT_MS = 10000;
const AGAIN = 'then run npm run smoke:win again.';

const localRequire = createRequire(import.meta.url);
const { buildWav, FIXTURES } = localRequire('./make-fixtures.js');
/** The one-second tone: the player shows its title as "One Second". */
const FIXTURE = FIXTURES[1];
const FIXTURE_TITLE = 'One Second';

const shownPath = (p) => String(p).split(path.sep).join('/');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* -------------------------------------------------------------------------
 * Reporting
 * ---------------------------------------------------------------------- */

const results = new Map();

function report(check, passed, todo) {
  if (results.has(check)) return;
  results.set(check, Boolean(passed));
  console.log(passed ? 'PASS ' + check : 'FAIL ' + check + ': ' + todo);
}

/* -------------------------------------------------------------------------
 * A minimal DevTools client
 * ---------------------------------------------------------------------- */

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = [];
    socket.addEventListener('message', (event) => this.onMessage(event.data));
    socket.addEventListener('close', () => {
      for (const entry of this.pending.values()) entry.reject(new Error('the DevTools connection closed'));
      this.pending.clear();
    });
  }

  static async connect(url) {
    if (typeof WebSocket !== 'function') {
      throw new Error('this script needs Node 22 or later (built-in WebSocket)');
    }
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error('could not connect to ' + url)), { once: true });
    });
    return new Cdp(socket);
  }

  onMessage(raw) {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch (error) {
      return;
    }
    if (message.id) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(entry.method + ' failed: ' + message.error.message));
      else entry.resolve(message.result);
      return;
    }
    for (const handler of this.handlers) handler(message);
  }

  send(method, params) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.socket.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error('page exception: ' + ((details.exception && details.exception.description) || details.text));
    }
    return result.result.value;
  }

  close() {
    try {
      this.socket.close();
    } catch (error) {
      /* already closed */
    }
  }
}

async function waitFor(probe, timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      /* the page may be between loads; try again */
    }
    await delay(150);
  }
  return null;
}

/* -------------------------------------------------------------------------
 * Finding and launching Electron
 * ---------------------------------------------------------------------- */

function desktopManifest() {
  return JSON.parse(fs.readFileSync(DESKTOP_PACKAGE_PATH, 'utf8'));
}

/**
 * The host Electron binary from desktop/node_modules. Requiring the package
 * fetches the binary on first use. On Windows the packaged exe is the same
 * Electron, so it is used when the host binary cannot be had.
 */
function electronCommand(packagedDir, name) {
  try {
    const binary = createRequire(DESKTOP_PACKAGE_PATH)('electron');
    if (typeof binary === 'string' && fs.existsSync(binary)) {
      return { binary, withAppPath: true, label: 'host Electron' };
    }
  } catch (error) {
    /* fall through */
  }
  const exe = path.join(packagedDir, name + '.exe');
  if (process.platform === 'win32' && fs.existsSync(exe)) {
    return { binary: exe, withAppPath: false, label: 'packaged ' + name + '.exe' };
  }
  return null;
}

function findExecutable(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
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

async function launch({ electron, appDir, dataRoot, userDataDir }) {
  const args = ['--user-data-dir=' + userDataDir, '--remote-debugging-port=0'];
  if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) {
    // Chromium's sandbox refuses to start as root (as on a CI box); the app is unchanged.
    args.push('--no-sandbox');
  }
  if (electron.withAppPath) args.push(appDir);
  const env = { ...process.env, APPDATA: dataRoot, XDG_CONFIG_HOME: dataRoot, HOME: dataRoot };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  fs.rmSync(path.join(userDataDir, 'DevToolsActivePort'), { force: true });
  const child = spawn(electron.binary, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
    detached: process.platform !== 'win32'
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const exited = new Promise((resolve) => {
    child.on('exit', (code) => resolve(code));
    child.on('error', () => resolve(-1));
  });

  const base = await waitFor(() => {
    const match = /DevTools listening on ws:\/\/([^/\s]+)\//.exec(output);
    if (match) return 'http://' + match[1];
    try {
      const [port] = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
      return /^\d+$/.test(port) ? 'http://127.0.0.1:' + port : null;
    } catch (error) {
      return null;
    }
  }, LAUNCH_TIMEOUT_MS);
  const run = { child, exited, base, output: () => output, alive: () => child.exitCode === null && child.signalCode === null };
  if (!base) {
    await stop(run, null);
    throw new Error('Electron did not open a DevTools port within ' + LAUNCH_TIMEOUT_MS / 1000 + ' seconds (' +
      output.trim().split(/\r?\n/).slice(-2).join(' ') + ')');
  }
  return run;
}

function hardKill(run) {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(run.child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-run.child.pid, 'SIGKILL');
    }
  } catch (error) {
    try {
      run.child.kill('SIGKILL');
    } catch (inner) {
      /* already gone */
    }
  }
}

/** Close the window the way a person does (so storage flushes), then make sure it is gone. */
async function stop(run, page) {
  if (!run.alive()) return;
  if (page) {
    page.cdp.send('Runtime.evaluate', { expression: 'setTimeout(() => window.close(), 50); true' }).catch(() => {});
    if ((await Promise.race([run.exited.then(() => true), delay(CLOSE_TIMEOUT_MS).then(() => false)]))) {
      await delay(300);
      return;
    }
  }
  try {
    const version = await (await fetch(run.base + '/json/version')).json();
    const browser = await Cdp.connect(version.webSocketDebuggerUrl);
    browser.send('Browser.close').catch(() => {});
    if ((await Promise.race([run.exited.then(() => true), delay(CLOSE_TIMEOUT_MS).then(() => false)]))) {
      await delay(300);
      return;
    }
  } catch (error) {
    /* fall back to ending the process */
  }
  hardKill(run);
  await Promise.race([run.exited, delay(CLOSE_TIMEOUT_MS)]);
  await delay(300);
}

/* -------------------------------------------------------------------------
 * The page
 * ---------------------------------------------------------------------- */

async function attachToPage(run) {
  const target = await waitFor(async () => {
    const targets = await (await fetch(run.base + '/json/list')).json();
    return targets.find((item) => item.type === 'page' && String(item.url).startsWith('musicplayer://local/') && item.webSocketDebuggerUrl);
  }, LAUNCH_TIMEOUT_MS);
  if (!target) throw new Error('the app window did not show musicplayer://local/');
  const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  const page = { cdp, errors: [] };
  cdp.handlers.push((message) => {
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      page.errors.push((message.params.args || []).map((arg) => (arg && (arg.value || arg.description)) || '').join(' '));
    } else if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails || {};
      page.errors.push((details.exception && details.exception.description) || details.text || 'uncaught exception');
    } else if (message.method === 'Log.entryAdded' && message.params.entry && message.params.entry.level === 'error') {
      page.errors.push(message.params.entry.text + (message.params.entry.url ? ' (' + message.params.entry.url + ')' : ''));
    }
  });
  await Promise.all([cdp.send('Runtime.enable'), cdp.send('Log.enable'), cdp.send('Page.enable'), cdp.send('DOM.enable')]);
  // Reload once so every message of a full page load is seen from the first byte.
  await cdp.send('Page.reload', { ignoreCache: true });
  const loaded = await waitFor(() => cdp.evaluate(
    "document.readyState === 'complete' && location.href === " + JSON.stringify(APP_URL) + " && Boolean(document.getElementById('playlist'))"
  ), LAUNCH_TIMEOUT_MS);
  if (!loaded) throw new Error('the player page did not finish loading at ' + APP_URL);
  await delay(500);
  return page;
}

const ROW_SCRIPT = (title) => `Array.from(document.querySelectorAll('#playlist .track-row')).some((row) => {
  const node = row.querySelector('.track-title');
  return (node ? node.textContent : row.textContent).trim() === ${JSON.stringify(title)};
})`;

const STORED_SCRIPT = `new Promise((resolve) => {
  const request = indexedDB.open('music-player-library');
  request.onerror = () => resolve(0);
  request.onsuccess = () => {
    const db = request.result;
    if (!db.objectStoreNames.contains('tracks')) { db.close(); resolve(0); return; }
    const count = db.transaction('tracks', 'readonly').objectStore('tracks').count();
    count.onsuccess = () => { db.close(); resolve(count.result); };
    count.onerror = () => { db.close(); resolve(0); };
  };
})`;

const FOCUS_SCRIPT = `(() => {
  const element = document.activeElement;
  if (!element || element === document.body || element === document.documentElement) {
    return { ok: false, what: element ? element.tagName.toLowerCase() : 'nothing' };
  }
  let shown = element;
  if (element.classList.contains('visually-hidden') && element.id) {
    const label = document.querySelector('label[for="' + element.id + '"]');
    if (label) shown = label;
  }
  const rect = shown.getBoundingClientRect();
  const style = getComputedStyle(shown);
  const ok = rect.width >= 1 && rect.height >= 1 && style.visibility !== 'hidden' && style.display !== 'none' &&
    Number(style.opacity) > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
  const what = element.tagName.toLowerCase() + (element.id ? '#' + element.id : '') +
    (shown !== element ? ' (shown by its label "' + shown.textContent.trim() + '")' : '');
  return { ok, what };
})()`;

async function savePicture(page) {
  const { cdp } = page;
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  try {
    await delay(400);
    await cdp.evaluate('document.fonts.ready.then(() => true)');
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    const png = Buffer.from(shot.data, 'base64');
    fs.mkdirSync(path.dirname(PICTURE), { recursive: true });
    fs.writeFileSync(PICTURE, png);
    return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  }
}

async function pressTab(page) {
  const { cdp } = page;
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await cdp.evaluate('document.activeElement && document.activeElement !== document.body && document.activeElement.blur(); true');
  const key = { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  await delay(200);
  return cdp.evaluate(FOCUS_SCRIPT);
}

async function addFile(page, file) {
  const { cdp } = page;
  const documentNode = await cdp.send('DOM.getDocument', { depth: 1 });
  const { nodeId } = await cdp.send('DOM.querySelector', {
    nodeId: documentNode.root.nodeId,
    selector: 'input[type="file"][multiple]:not([webkitdirectory])'
  });
  if (!nodeId) throw new Error('the page has no Add files input');
  await cdp.send('DOM.setFileInputFiles', { nodeId, files: [file] });
}

/* -------------------------------------------------------------------------
 * The run
 * ---------------------------------------------------------------------- */

/** On Linux with no display, run again under xvfb-run. Returns an exit code, or null to carry on. */
function ensureDisplay(argv) {
  if (process.platform !== 'linux' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY || process.env.MP_SMOKE_XVFB) {
    return null;
  }
  const xvfb = findExecutable('xvfb-run');
  if (!xvfb) {
    report('no display', false, 'install xvfb, then run npm run smoke:win again.');
    return 1;
  }
  const result = spawnSync(xvfb, ['-a', process.execPath, SCRIPT, ...argv], {
    stdio: 'inherit',
    env: { ...process.env, MP_SMOKE_XVFB: '1' }
  });
  return typeof result.status === 'number' ? result.status : 1;
}

async function smoke() {
  const manifest = desktopManifest();
  const name = manifest.productName || manifest.name;
  const packagedDir = path.join(ROOT, 'desktop', 'out', name);
  const appDir = path.join(packagedDir, 'resources', 'app');
  const errors = [];
  let reason = null;

  if (!fs.existsSync(path.join(appDir, 'package.json'))) {
    reason = 'desktop/out/' + name + '/resources/app is missing. Run npm run package:win, ' + AGAIN;
  }
  const electron = reason ? null : electronCommand(packagedDir, name);
  if (!reason && !electron) {
    reason = "Electron isn't installed. Run npm --prefix desktop ci, " + AGAIN;
  }
  if (reason) {
    report('first open', false, reason);
    finishWithout(reason);
    return;
  }

  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-smoke-'));
  const audioDir = path.join(dataRoot, 'audio');
  const userDataDir = path.join(dataRoot, name);
  console.log('Packaged app: ' + shownPath(path.relative(ROOT, appDir)) + ' on ' + electron.label);
  try {
    fs.mkdirSync(audioDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });
    const audioFile = path.join(audioDir, FIXTURE.file);
    fs.writeFileSync(audioFile, buildWav(FIXTURE));

    /* ---- run 1 ---- */
    let run = null;
    let page = null;
    try {
      run = await launch({ electron, appDir, dataRoot, userDataDir });
      page = await attachToPage(run);
      const title = await page.cdp.evaluate('document.title');
      const picture = await savePicture(page);
      report('first open', /Music Player/i.test(String(title)) && picture.width === 1280 && picture.height === 800,
        'the window opened but showed "' + title + '" or a ' + picture.width + '×' + picture.height + ' picture. Run npm run package:win, ' + AGAIN);
      if (results.get('first open')) console.log('      picture: ' + shownPath(path.relative(ROOT, PICTURE)) + ' (1280×800)');

      const focus = await pressTab(page);
      report('keyboard focus', focus && focus.ok,
        'the first Tab focused ' + (focus ? focus.what : 'nothing') + ', not a visible control. Check the page focus order, ' + AGAIN);

      await addFile(page, audioFile);
      const added = await waitFor(() => page.cdp.evaluate(ROW_SCRIPT(FIXTURE_TITLE)), ROW_TIMEOUT_MS);
      report('file added', added, 'no playlist row "' + FIXTURE_TITLE + '" appeared within 10 seconds of adding ' + FIXTURE.file + '. Check the status line in the app, ' + AGAIN);
      if (added) {
        // Let the library reach IndexedDB before the window closes.
        await waitFor(async () => (await page.cdp.evaluate(STORED_SCRIPT)) > 0, ROW_TIMEOUT_MS);
        await delay(1000);
      }
      errors.push(...page.errors);
    } catch (error) {
      reason = error.message;
      if (page) errors.push(...page.errors);
      report('first open', false, 'the packaged app did not open (' + reason + '). Run npm run package:win, ' + AGAIN);
    } finally {
      if (run) await stop(run, page);
      if (page) page.cdp.close();
    }

    /* ---- run 2, same data folder ---- */
    if (results.get('file added')) {
      let again = null;
      let page2 = null;
      try {
        again = await launch({ electron, appDir, dataRoot, userDataDir });
        page2 = await attachToPage(again);
        const kept = await waitFor(() => page2.cdp.evaluate(ROW_SCRIPT(FIXTURE_TITLE)), ROW_TIMEOUT_MS);
        report('file kept after relaunch', kept,
          'the row "' + FIXTURE_TITLE + '" was not back within 10 seconds of reopening. The library was not kept; ' + AGAIN);
        errors.push(...page2.errors);
      } catch (error) {
        if (page2) errors.push(...page2.errors);
        report('file kept after relaunch', false, 'the app did not reopen (' + error.message + '). ' + AGAIN.charAt(0).toUpperCase() + AGAIN.slice(1));
      } finally {
        if (again) await stop(again, page2);
        if (page2) page2.cdp.close();
      }
    }
  } finally {
    try {
      fs.rmSync(dataRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch (error) {
      console.log('      note: could not remove the temporary folder ' + shownPath(dataRoot) + '; it is safe to delete.');
    }
  }

  if (results.has('first open') && results.get('first open') !== false || errors.length > 0) {
    report('no console errors', errors.length === 0,
      errors.slice(0, 3).join(' | ') + '. Fix the error shown, ' + AGAIN);
  }
  finishWithout(reason ? 'an earlier step failed (' + reason + ')' : 'an earlier step failed');
}

/** Every check not reached is a FAIL that says why. */
function finishWithout(why) {
  for (const check of ['first open', 'no console errors', 'keyboard focus', 'file added', 'file kept after relaunch']) {
    report(check, false, 'not checked because ' + why.replace(/\.$/, '') + '.');
  }
}

async function main(argv) {
  const viaXvfb = ensureDisplay(argv);
  if (viaXvfb !== null) return viaXvfb;
  await smoke();
  const failed = Array.from(results.values()).filter((passed) => !passed).length;
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.log('FAIL smoke: ' + (error && error.message ? error.message : error) + '. Run npm run package:win, ' + AGAIN);
    process.exitCode = 1;
  });
}

export { main, FOCUS_SCRIPT, ROW_SCRIPT };
