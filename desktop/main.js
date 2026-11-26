'use strict';
// Music Player for Windows: shows the synced web player (www/, copied by scripts/sync-web.js)
// in one window. The page is served on its own musicplayer://local origin so the library
// (IndexedDB) and settings (localStorage) are kept between visits, like on the web.
const { app, BrowserWindow, protocol, net, shell } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const WWW = path.join(__dirname, 'www');
protocol.registerSchemesAsPrivileged([
  { scheme: 'musicplayer', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

function serveWeb() {
  protocol.handle('musicplayer', (request) => {
    const rel = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.normalize(path.join(WWW, rel));
    if (!file.startsWith(WWW + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1200, height: 800, minWidth: 380, minHeight: 600,
    title: 'Music Player', autoHideMenuBar: true, backgroundColor: '#f4ede0',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // links to the outside world open in the normal browser, never inside the player
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('musicplayer://')) e.preventDefault(); });
  win.loadURL('musicplayer://local/index.html');
}

app.whenReady().then(() => { serveWeb(); createWindow(); });
app.on('window-all-closed', () => app.quit());
