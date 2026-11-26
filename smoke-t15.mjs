'use strict';
/* Scratch CDP smoke script for the T15 design-token pass. Not a project gate.
   Boots index.html from http:// and file:// in light and dark (emulated), at
   desktop and 375px, and asserts: zero console/page errors, no remote
   requests, --accent resolves through the token chain in both themes, the
   vendored Fraunces/Instrument Sans faces actually load, and display text
   uses them. Run: node smoke-t15.mjs */

import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const HTTP_PORT = 8123;
const DEBUG_PORT = 9333;
const CHROME = '/usr/bin/google-chrome';

let chrome;
let server;
let ws;
let seq = 0;
const pending = new Map();
const results = [];
let failures = 0;

function check(label, ok, detail = '') {
  results.push(`${ok ? 'ok' : 'FAIL'} - ${label}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures += 1;
}

async function send(method, params = {}, sessionId) {
  const id = ++seq;
  const message = { id, method, params };
  if (sessionId) message.sessionId = sessionId;
  ws.send(JSON.stringify(message));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout: ${method}`));
      }
    }, 15000);
  });
}

function startWebSocket(url) {
  return new Promise((resolve, reject) => {
    ws = new WebSocket(url);
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('websocket error'));
    ws.onmessage = (event) => {
      const data = JSON.parse(event.data);
      if (data.id && pending.has(data.id)) {
        const entry = pending.get(data.id);
        pending.delete(data.id);
        if (data.error) entry.reject(new Error(`${entry.method}: ${data.error.message}`));
        else entry.resolve(data.result);
      } else if (data.method) {
        handleEvent(data);
      }
    };
  });
}

const events = [];

function handleEvent(data) {
  events.push(data);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(method, sessionId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let from = events.length;
  while (Date.now() < deadline) {
    for (let i = from; i < events.length; i += 1) {
      const event = events[i];
      if (event.method === method && (!sessionId || event.sessionId === sessionId)) {
        return event.params;
      }
    }
    from = events.length;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${method}`);
}

async function bootChrome() {
  chrome = spawn(CHROME, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${DEBUG_PORT}`,
    '--user-data-dir=/tmp/music-player-t15-smoke',
    'about:blank'
  ], { stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (res.ok) {
        const info = await res.json();
        return info.webSocketDebuggerUrl;
      }
    } catch (error) { /* not up yet */ }
    await sleep(250);
  }
  throw new Error('chrome did not start');
}

async function runScenario({ label, url, dark = false, mobile = false }) {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const from = events.length;
  await send('Page.enable', {}, sessionId);
  await send('Runtime.enable', {}, sessionId);
  await send('Log.enable', {}, sessionId);
  await send('Network.enable', {}, sessionId);
  if (dark) {
    await send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }]
    }, sessionId);
  }
  if (mobile) {
    await send('Emulation.setDeviceMetricsOverride', {
      width: 375, height: 800, deviceScaleFactor: 2, mobile: true
    }, sessionId);
  } else {
    // A real desktop viewport: the headless default (780px) would trip the
    // <=820px media query and hide the desktop player-height.
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 800, deviceScaleFactor: 1, mobile: false
    }, sessionId);
  }

  const consoleErrors = [];
  const pageErrors = [];
  const logErrors = [];
  const requests = [];
  const failed = [];

  const loadPromise = waitFor('Page.loadEventFired', sessionId, 20000).catch(() => null);
  await send('Page.navigate', { url }, sessionId);
  await loadPromise;
  await sleep(600);

  // Drain the events of this scenario.
  for (let i = from; i < events.length; i += 1) {
    const event = events[i];
    if (event.sessionId !== sessionId) continue;
    const { method, params } = event;
    if (method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(params.type)) {
      consoleErrors.push(params.type + ': ' + params.args.map((a) => a.value ?? a.description).join(' '));
    }
    if (method === 'Runtime.exceptionThrown') {
      pageErrors.push(params.exceptionDetails.text +
        ' ' + (params.exceptionDetails.exception?.description || ''));
    }
    if (method === 'Log.entryAdded' && ['error', 'warning'].includes(params.entry.level)) {
      logErrors.push(params.entry.source + ': ' + params.entry.text);
    }
    if (method === 'Network.requestWillBeSent') {
      requests.push(params.request.url);
    }
    if (method === 'Network.loadingFailed') {
      failed.push(params.errorText + ' ' + (requests[requests.length - 1] || ''));
    }
  }

  const expression = `(async () => {
    const ready = Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 5000))]);
    await ready;
    const load = (spec) => document.fonts.load(spec)
      .then((list) => list.map((f) => f.family + '/' + f.style + '/' + f.weight + '=' + f.status))
      .catch((e) => ['rejected: ' + e]);
    const rootStyle = getComputedStyle(document.documentElement);
    const pick = (selector, prop) => {
      const el = document.querySelector(selector);
      return el ? getComputedStyle(el)[prop] : 'missing:' + selector;
    };
    return {
      accent: rootStyle.getPropertyValue('--accent').trim(),
      bg: rootStyle.getPropertyValue('--bg').trim(),
      danger: rootStyle.getPropertyValue('--danger').trim(),
      focus: rootStyle.getPropertyValue('--focus').trim(),
      playerHeight: rootStyle.getPropertyValue('--player-height').trim(),
      radius: rootStyle.getPropertyValue('--radius').trim(),
      bodyFont: getComputedStyle(document.body).fontFamily,
      appTitleFont: pick('.app-title', 'fontFamily'),
      nowTitleFont: pick('.now-title', 'fontFamily'),
      panelTitleFont: pick('.panel-title', 'fontFamily'),
      emptyStateFont: pick('.empty-state', 'fontFamily'),
      durationFont: pick('.track-duration', 'fontFamily'),
      timeFont: pick('.time', 'fontFamily'),
      fraunces: await load('600 17px Fraunces'),
      frauncesItalic: await load('italic 500 17px Fraunces'),
      instrument: await load('500 15px "Instrument Sans"'),
      resources: performance.getEntriesByType('resource').map((e) => e.name),
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      scheme: rootStyle.colorScheme
    };
  })()`;

  const evalResult = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  }, sessionId);
  if (evalResult.exceptionDetails) {
    check(`${label}: page evaluates`, false, JSON.stringify(evalResult.exceptionDetails).slice(0, 200));
  }
  const data = evalResult.result?.value || {};

  check(`${label}: no console errors`, consoleErrors.length === 0, consoleErrors.join(' | ').slice(0, 300));
  check(`${label}: no page exceptions`, pageErrors.length === 0, pageErrors.join(' | ').slice(0, 300));
  check(`${label}: no log errors`, logErrors.length === 0, logErrors.join(' | ').slice(0, 300));
  check(`${label}: no failed requests`, failed.length === 0, failed.join(' | ').slice(0, 300));
  const remote = requests.filter((u) => !u.startsWith(`http://127.0.0.1:${HTTP_PORT}/`) && !u.startsWith('file://') && !u.startsWith('data:'));
  check(`${label}: zero remote requests`, remote.length === 0, remote.join(', ').slice(0, 300));
  const remoteResources = (data.resources || []).filter((u) =>
    !u.startsWith('file://') && !u.startsWith('data:') &&
    !u.startsWith(`http://127.0.0.1:${HTTP_PORT}/`));
  check(`${label}: zero remote resources`, remoteResources.length === 0, remoteResources.join(', ').slice(0, 200));

  const expectAccent = dark ? '#e8694f' : '#c23b22';
  const expectBg = dark ? '#1c1713' : '#f4ede0';
  check(`${label}: --accent resolves to ${expectAccent}`, data.accent === expectAccent, `got ${data.accent}`);
  check(`${label}: --bg resolves to ${expectBg}`, data.bg === expectBg, `got ${data.bg}`);
  check(`${label}: --danger resolves through the token chain`, /^color-mix|^#|oklch|rgb/.test(String(data.danger)), `got ${data.danger}`);
  const expectHeight = mobile ? '210px' : '132px';
  check(`${label}: --player-height is ${expectHeight} ${mobile ? 'at 375px' : 'at desktop'}`,
    data.playerHeight === expectHeight, `got ${data.playerHeight}`);

  check(`${label}: Fraunces loads`, (data.fraunces || []).every((s) => s.endsWith('=loaded')) && (data.fraunces || []).length > 0, JSON.stringify(data.fraunces));
  check(`${label}: Fraunces italic loads`, (data.frauncesItalic || []).every((s) => s.endsWith('=loaded')) && (data.frauncesItalic || []).length > 0, JSON.stringify(data.frauncesItalic));
  check(`${label}: Instrument Sans loads`, (data.instrument || []).every((s) => s.endsWith('=loaded')) && (data.instrument || []).length > 0, JSON.stringify(data.instrument));

  check(`${label}: body uses Instrument Sans`, /Instrument Sans/.test(String(data.bodyFont)), String(data.bodyFont));
  check(`${label}: .app-title uses Fraunces`, /Fraunces/.test(String(data.appTitleFont)), String(data.appTitleFont));
  check(`${label}: .now-title uses Fraunces`, /Fraunces/.test(String(data.nowTitleFont)), String(data.nowTitleFont));
  check(`${label}: .panel-title uses Fraunces`, /Fraunces/.test(String(data.panelTitleFont)), String(data.panelTitleFont));
  check(`${label}: .empty-state uses Fraunces`, /Fraunces/.test(String(data.emptyStateFont)), String(data.emptyStateFont));
  check(`${label}: durations stay mono`, /ui-monospace|mono/i.test(String(data.timeFont)), String(data.timeFont));

  check(`${label}: no horizontal overflow`, data.scrollWidth <= data.clientWidth + 1,
    `scrollWidth ${data.scrollWidth} vs clientWidth ${data.clientWidth}`);

  await send('Target.closeTarget', { targetId });
}

async function main() {
  const indexUrl = 'file://' + path.join(ROOT, 'index.html');
  server = spawn('python3', ['-m', 'http.server', String(HTTP_PORT)], {
    cwd: ROOT, stdio: 'ignore'
  });
  await sleep(700);

  const browserWs = await bootChrome();
  await startWebSocket(browserWs);
  await send('Target.setDiscoverTargets', { discover: false });

  const scenarios = [
    { label: 'http light desktop', url: `http://127.0.0.1:${HTTP_PORT}/index.html` },
    { label: 'http dark desktop', url: `http://127.0.0.1:${HTTP_PORT}/index.html`, dark: true },
    { label: 'file light desktop', url: indexUrl },
    { label: 'file dark desktop', url: indexUrl, dark: true },
    { label: 'http dark mobile 375', url: `http://127.0.0.1:${HTTP_PORT}/index.html`, dark: true, mobile: true },
    { label: 'http light mobile 375', url: `http://127.0.0.1:${HTTP_PORT}/index.html`, mobile: true }
  ];
  for (const scenario of scenarios) {
    await runScenario(scenario);
  }

  console.log(`# ${results.length} checks, ${failures} failures`);
  for (const line of results) console.log(line);

  try { ws.close(); } catch (e) { /* ignore */ }
  chrome.kill('SIGTERM');
  server.kill('SIGTERM');
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('smoke failed:', error);
  try { chrome?.kill('SIGTERM'); } catch (e) { /* ignore */ }
  try { server?.kill('SIGTERM'); } catch (e) { /* ignore */ }
  process.exit(1);
});