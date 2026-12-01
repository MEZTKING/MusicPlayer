'use strict';

/**
 * The desktop shell's window rules, kept apart from main.js so tests can run
 * them directly. Nothing here touches Electron or the disk when it is loaded:
 * every function takes what it needs as arguments.
 *
 * The page lives at musicplayer://local/index.html (see main.js). A file://
 * address is only ever "the app" when it is the bundled index.html inside the
 * app folder (appRoot/index.html or appRoot/www/index.html).
 */

const path = require('node:path');
const url = require('node:url');

/** The app's own protocol origin, as main.js serves it. */
const APP_SCHEME = 'musicplayer:';
const APP_HOST = 'local';

function parse(address) {
  try {
    return new URL(String(address));
  } catch (error) {
    return null;
  }
}

/** A file URL's path, comparable across '\\' and '/' and drive-letter case on Windows. */
function comparableFilePath(fileUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(fileUrl.pathname);
  } catch (error) {
    return null;
  }
  return process.platform === 'win32' ? pathname.toLowerCase() : pathname;
}

/** True only for the bundled index.html that main.js loads. */
function isAppUrl(address, appRoot) {
  const parsed = parse(address);
  if (!parsed) return false;
  if (parsed.protocol === APP_SCHEME) {
    return parsed.host === APP_HOST && (parsed.pathname === '' || parsed.pathname === '/' || parsed.pathname === '/index.html');
  }
  if (parsed.protocol === 'file:' && typeof appRoot === 'string' && appRoot !== '') {
    if (parsed.host !== '' && parsed.host !== 'localhost') return false;
    const target = comparableFilePath(parsed);
    if (target === null) return false;
    return [path.join(appRoot, 'index.html'), path.join(appRoot, 'www', 'index.html')].some((file) => {
      return comparableFilePath(url.pathToFileURL(file)) === target;
    });
  }
  return false;
}

function isHttps(address) {
  const parsed = parse(address);
  return parsed !== null && parsed.protocol === 'https:';
}

/** Hand an https address to the person's normal browser; a failure there is never fatal. */
function openOutside(address, openExternal) {
  if (typeof openExternal !== 'function') return;
  try {
    const result = openExternal(String(address));
    if (result && typeof result.catch === 'function') {
      result.catch(() => {});
    }
  } catch (error) {
    // The browser could not be started; the app stays where it is.
  }
}

/** window.open and target=_blank links: never a second app window. */
function onWindowOpen(address, openExternal) {
  if (isHttps(address)) {
    openOutside(address, openExternal);
  }
  return { action: 'deny' };
}

/** will-navigate and will-redirect: stay on the player, send https outside. */
function onWillNavigate(event, address, appRoot, openExternal) {
  if (isAppUrl(address, appRoot)) return;
  if (event && typeof event.preventDefault === 'function') {
    event.preventDefault();
  }
  if (isHttps(address)) {
    openOutside(address, openExternal);
  }
}

/**
 * The BrowserWindow's webPreferences: the page never gets Node. sandbox stays
 * on unless an existing preload explicitly needs it off (main.js has no
 * preload today, so it is always on).
 */
function webPreferences(existing) {
  const base = existing && typeof existing === 'object' ? existing : {};
  const keepUnsandboxed = Boolean(base.preload) && base.sandbox === false;
  return Object.assign({}, base, {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: !keepUnsandboxed
  });
}

module.exports = { isAppUrl, onWindowOpen, onWillNavigate, webPreferences };
