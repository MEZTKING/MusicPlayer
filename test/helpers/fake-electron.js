'use strict';

/**
 * A stand-in for the 'electron' module, so tests can run the real
 * desktop/main.js without Electron. Everything main.js calls is recorded.
 *
 *   const fake = createFakeElectron({ appPath, userData, lock: true });
 *   // ...load main.js with 'electron' mapped to fake.electron...
 *   await fake.ready();
 *   fake.windows[0].options.webPreferences
 */

const { EventEmitter } = require('node:events');

function createFakeElectron(options) {
  const settings = Object.assign({ appPath: '', userData: '', lock: true }, options || {});
  const calls = {
    requestSingleInstanceLock: 0,
    quit: 0,
    openExternal: [],
    registerSchemes: [],
    protocolHandlers: {}
  };
  const windows = [];

  let resolveReady;
  const readyPromise = new Promise((resolve) => {
    resolveReady = resolve;
  });
  let isReady = false;

  /* ---- app ---- */
  const app = new EventEmitter();
  app.whenReady = () => readyPromise;
  app.isReady = () => isReady;
  app.requestSingleInstanceLock = () => {
    calls.requestSingleInstanceLock += 1;
    return settings.lock;
  };
  app.quit = () => {
    calls.quit += 1;
  };
  app.getAppPath = () => settings.appPath;
  app.getPath = (name) => (name === 'userData' ? settings.userData : settings.userData + '-' + name);

  /* ---- BrowserWindow ---- */
  class FakeWebContents extends EventEmitter {
    constructor() {
      super();
      this.windowOpenHandler = null;
    }

    setWindowOpenHandler(handler) {
      this.windowOpenHandler = handler;
    }
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(windowOptions) {
      super();
      this.options = windowOptions;
      this.webContents = new FakeWebContents();
      this.loaded = [];
      this.minimized = false;
      this.destroyed = false;
      this.calls = [];
      windows.push(this);
    }

    static getAllWindows() {
      return windows.filter((win) => !win.destroyed);
    }

    loadURL(address) {
      this.loaded.push({ method: 'loadURL', target: address });
      return Promise.resolve();
    }

    loadFile(file) {
      this.loaded.push({ method: 'loadFile', target: file });
      return Promise.resolve();
    }

    isMinimized() {
      return this.minimized;
    }

    isDestroyed() {
      return this.destroyed;
    }

    restore() {
      this.calls.push('restore');
      this.minimized = false;
    }

    show() {
      this.calls.push('show');
    }

    focus() {
      this.calls.push('focus');
    }

    maximize() {
      this.calls.push('maximize');
    }

    isMaximized() {
      return false;
    }

    getNormalBounds() {
      return { x: 0, y: 0, width: this.options.width, height: this.options.height };
    }
  }

  /* ---- shell, protocol, screen ---- */
  const shell = {
    openExternal(address) {
      calls.openExternal.push(address);
      return Promise.resolve();
    }
  };

  const protocol = {
    registerSchemesAsPrivileged(schemes) {
      calls.registerSchemes.push(schemes);
    },
    handle(scheme, handler) {
      calls.protocolHandlers[scheme] = handler;
    }
  };

  const screen = {
    getAllDisplays() {
      return [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
    }
  };

  /** Fire 'ready' and let main.js's whenReady().then(...) run. */
  async function ready() {
    isReady = true;
    resolveReady();
    await readyPromise;
    await new Promise((resolve) => setImmediate(resolve));
  }

  return {
    electron: { app, BrowserWindow: FakeBrowserWindow, shell, protocol, screen },
    app,
    BrowserWindow: FakeBrowserWindow,
    shell,
    protocol,
    screen,
    windows,
    calls,
    ready
  };
}

module.exports = { createFakeElectron };
