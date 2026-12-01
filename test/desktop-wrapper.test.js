'use strict';

/**
 * The desktop shell's window rules, run for real: desktop/main.js is loaded
 * with 'electron' mapped to a recorded stand-in (test/helpers/fake-electron.js),
 * and desktop/policy.js is also called directly. Stand-in app folders live in
 * fresh os.tmpdir() folders and are removed afterwards.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const url = require('node:url');

const { createFakeElectron } = require('./helpers/fake-electron.js');
const policy = require('../desktop/policy.js');

const ROOT = path.resolve(__dirname, '..');
const MAIN = path.join(ROOT, 'desktop', 'main.js');
const ICON = path.join(ROOT, 'desktop', 'assets', 'icon.png');
const PAGE = '<!doctype html><title>stand-in player</title>';

const cleanups = [];

test.afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()();
  }
});

/** A fresh stand-in app folder (www/index.html, optionally assets/icon.png) and userData folder. */
function makeAppFolder(withIcon) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-'));
  cleanups.push(() => fs.rmSync(work, { recursive: true, force: true }));
  const appPath = path.join(work, 'app');
  fs.mkdirSync(path.join(appPath, 'www'), { recursive: true });
  fs.writeFileSync(path.join(appPath, 'www', 'index.html'), PAGE);
  if (withIcon) {
    fs.mkdirSync(path.join(appPath, 'assets'));
    fs.copyFileSync(ICON, path.join(appPath, 'assets', 'icon.png'));
  }
  const userData = path.join(work, 'user-data');
  fs.mkdirSync(userData);
  return { appPath, userData };
}

/** Run the real desktop/main.js against the stand-in; the hook is removed after each test. */
function startShell(options) {
  const opts = Object.assign({ lock: true, withIcon: false }, options || {});
  const folder = makeAppFolder(opts.withIcon);
  const fake = createFakeElectron({ appPath: folder.appPath, userData: folder.userData, lock: opts.lock });
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === 'electron') return fake.electron;
    return originalLoad.call(this, request, parent, isMain);
  };
  cleanups.push(() => {
    Module._load = originalLoad;
    delete require.cache[MAIN];
  });
  delete require.cache[MAIN];
  require(MAIN);
  return Object.assign({ fake }, folder);
}

async function startReadyWindow(options) {
  const shell = startShell(options);
  await shell.fake.ready();
  assert.equal(shell.fake.windows.length, 1, 'one window after ready');
  return Object.assign(shell, { win: shell.fake.windows[0] });
}

function navigationEvent(address) {
  const event = {
    url: address,
    prevented: false,
    preventDefault() {
      event.prevented = true;
    }
  };
  return event;
}

function withPlatform(platform, run) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    run();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

test('after ready, one window is made with contextIsolation true and nodeIntegration false', async () => {
  const { fake, win } = await startReadyWindow();
  assert.equal(fake.calls.requestSingleInstanceLock, 1, 'the lock is asked for');
  const prefs = win.options.webPreferences;
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.sandbox, true, 'no preload needs Node, so the page stays sandboxed');
  assert.equal(prefs.preload, undefined);
});

test('the page loaded is the bundled index.html, never an http(s) address', async () => {
  const { fake, win, appPath } = await startReadyWindow();
  assert.equal(win.loaded.length, 1, 'the page is loaded once');
  const { method, target } = win.loaded[0];
  assert.equal(method, 'loadURL', 'the load method is unchanged');
  assert.equal(target, 'musicplayer://local/index.html');
  assert.doesNotMatch(target, /^https?:/i);
  assert.equal(policy.isAppUrl(target, appPath), true);

  // The app's own protocol answers that address with index.html from app.getAppPath()/www.
  const handler = fake.calls.protocolHandlers.musicplayer;
  assert.equal(typeof handler, 'function', 'the musicplayer: protocol is served');
  const response = await handler(new Request(target));
  assert.equal(response.status, 200);
  assert.equal(await response.text(), PAGE);
  assert.match(response.headers.get('content-type'), /^text\/html/);
  const escape = await handler(new Request('musicplayer://local/..%2F..%2Fsecret.txt'));
  assert.equal(escape.status, 404, 'nothing outside www/ is served');
});

test('the window-open handler denies https, http and data addresses and opens only https outside', async () => {
  const { fake, win } = await startReadyWindow();
  const handler = win.webContents.windowOpenHandler;
  assert.equal(typeof handler, 'function');
  for (const address of ['https://example.com/', 'http://example.com/', 'data:text/html,hello', 'file:///C:/x.html']) {
    assert.deepEqual(handler({ url: address }), { action: 'deny' }, address + ' is denied');
  }
  assert.deepEqual(fake.calls.openExternal, ['https://example.com/'], 'only the https address went outside');

  // And the policy on its own.
  const opened = [];
  for (const address of ['https://a.test/', 'http://a.test/', 'data:,x', 'not a url']) {
    assert.deepEqual(policy.onWindowOpen(address, (a) => opened.push(a)), { action: 'deny' });
  }
  assert.deepEqual(opened, ['https://a.test/']);
  assert.deepEqual(policy.onWindowOpen('https://a.test/', () => { throw new Error('no browser'); }), { action: 'deny' },
    'a browser that will not start is not fatal');
});

test('will-navigate keeps the app on the player and sends only https outside', async () => {
  const { fake, win, appPath } = await startReadyWindow();
  const navigate = (address, eventName) => {
    const event = navigationEvent(address);
    win.webContents.emit(eventName || 'will-navigate', event, address);
    return event;
  };

  const outside = navigate('https://example.com/page');
  assert.equal(outside.prevented, true, 'an outside https address is prevented');
  assert.deepEqual(fake.calls.openExternal, ['https://example.com/page'], 'and opened in the normal browser');

  for (const address of ['mailto:someone@example.com', 'http://example.com/', 'data:text/html,x', 'file:///etc/passwd']) {
    assert.equal(navigate(address).prevented, true, address + ' is prevented');
  }
  assert.equal(fake.calls.openExternal.length, 1, 'mailto:, http:, data: and file: are not opened');

  assert.equal(navigate('musicplayer://local/index.html').prevented, false, 'the app\'s own index.html is allowed');
  assert.equal(navigate(url.pathToFileURL(path.join(appPath, 'www', 'index.html')).href).prevented, false,
    'the bundled index.html as a file URL is allowed');

  const redirect = navigate('https://example.com/elsewhere', 'will-redirect');
  assert.equal(redirect.prevented, true, 'will-redirect follows the same rule');
  assert.deepEqual(fake.calls.openExternal, ['https://example.com/page', 'https://example.com/elsewhere']);
});

test('the policy accepts only the bundled index.html as the app', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-'));
  cleanups.push(() => fs.rmSync(work, { recursive: true, force: true }));
  const appRoot = path.join(work, 'app');
  const fileUrl = (...parts) => url.pathToFileURL(path.join(appRoot, ...parts)).href;

  assert.equal(policy.isAppUrl('musicplayer://local/index.html', appRoot), true);
  assert.equal(policy.isAppUrl('musicplayer://local/', appRoot), true);
  assert.equal(policy.isAppUrl('musicplayer://local/index.html#top', appRoot), true);
  assert.equal(policy.isAppUrl(fileUrl('index.html'), appRoot), true);
  assert.equal(policy.isAppUrl(fileUrl('www', 'index.html'), appRoot), true);

  assert.equal(policy.isAppUrl('musicplayer://elsewhere/index.html', appRoot), false);
  assert.equal(policy.isAppUrl('musicplayer://local/other.html', appRoot), false);
  assert.equal(policy.isAppUrl(fileUrl('other.html'), appRoot), false);
  assert.equal(policy.isAppUrl(url.pathToFileURL(path.join(work, 'index.html')).href, appRoot), false,
    'an index.html outside the app folder is not the app');
  assert.equal(policy.isAppUrl(url.pathToFileURL(path.join(work, 'app-other', 'index.html')).href, appRoot), false);
  assert.equal(policy.isAppUrl('https://local/index.html', appRoot), false);
  assert.equal(policy.isAppUrl('not a url', appRoot), false);

  const event = navigationEvent('mailto:x@example.com');
  const opened = [];
  policy.onWillNavigate(event, event.url, appRoot, (a) => opened.push(a));
  assert.equal(event.prevented, true);
  assert.deepEqual(opened, []);
});

test('webPreferences always isolates the page and keeps Node out of it', () => {
  assert.deepEqual(policy.webPreferences({}), { contextIsolation: true, nodeIntegration: false, sandbox: true });
  assert.deepEqual(policy.webPreferences({ contextIsolation: false, nodeIntegration: true, sandbox: false }),
    { contextIsolation: true, nodeIntegration: false, sandbox: true }, 'unsafe values are overridden');
  const withPreload = policy.webPreferences({ preload: '/x/preload.js', sandbox: false });
  assert.equal(withPreload.sandbox, false, 'a preload that needs Node keeps its sandbox setting');
  assert.equal(withPreload.contextIsolation, true);
  assert.equal(withPreload.nodeIntegration, false);
});

test('when the lock is refused, app.quit is called and no window is made', async () => {
  const { fake } = startShell({ lock: false });
  assert.equal(fake.calls.requestSingleInstanceLock, 1);
  assert.equal(fake.calls.quit, 1, 'the second copy quits');
  await fake.ready();
  assert.equal(fake.windows.length, 0, 'no window is made');
  assert.equal(fake.calls.registerSchemes.length, 0, 'nothing else is set up');
  assert.equal(fake.app.listenerCount('second-instance'), 0);
});

test('on second-instance a minimised window is restored and focused', async () => {
  const { fake, win } = await startReadyWindow();
  win.minimized = true;
  fake.app.emit('second-instance', {}, ['MusicPlayer.exe'], ROOT);
  assert.deepEqual(win.calls, ['restore', 'show', 'focus']);
  assert.equal(win.isMinimized(), false);
  assert.equal(fake.windows.length, 1, 'no second window opens');

  win.calls.length = 0;
  fake.app.emit('second-instance', {}, ['MusicPlayer.exe'], ROOT);
  assert.deepEqual(win.calls, ['show', 'focus'], 'a window that is not minimised is just brought forward');
});

test('window-all-closed quits the app on win32', async () => {
  const { fake } = await startReadyWindow();
  withPlatform('win32', () => fake.app.emit('window-all-closed'));
  assert.equal(fake.calls.quit, 1);
});

test('when assets/icon.png exists under the app path, the window icon is that file', async () => {
  const withIcon = await startReadyWindow({ withIcon: true });
  assert.equal(withIcon.win.options.icon, path.join(withIcon.appPath, 'assets', 'icon.png'));
  assert.equal(fs.existsSync(withIcon.win.options.icon), true);
});

test('without assets/icon.png the window is made with no icon option', async () => {
  const { win } = await startReadyWindow({ withIcon: false });
  assert.equal(Object.hasOwn(win.options, 'icon'), false);
});
