'use strict';

/**
 * Contract + behaviour tests for js/app.js.
 *
 * js/app.js is a classic (non-module) IIFE that expects a browser, so the
 * behavioural tests run it inside a `vm` context with a tiny hand-rolled DOM
 * (no dependencies). That keeps the risky wiring — file filtering, id
 * generation, row rendering, best-effort duration probing, drag & drop — under
 * test on plain Node 20+.
 *
 * Run: `node --test test/app-contract.test.js` (or `node --test`).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const appSource = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const core = require(path.join(ROOT, 'js', 'player-core.js'));

/* =========================================================================
 * Minimal DOM (only what js/app.js touches)
 * ====================================================================== */

let nodeSeq = 0;

function splitClasses(value) {
  return new Set(String(value || '').split(/\s+/).filter(Boolean));
}

class FakeClassList {
  constructor(element) {
    this.element = element;
    this.tokens = new Set();
  }

  _sync() {
    this.element._className = Array.from(this.tokens).join(' ');
  }

  add(...names) {
    for (const name of names) {
      if (name) {
        this.tokens.add(String(name));
      }
    }
    this._sync();
  }

  remove(...names) {
    for (const name of names) {
      this.tokens.delete(String(name));
    }
    this._sync();
  }

  contains(name) {
    return this.tokens.has(String(name));
  }

  toggle(name, force) {
    const on = force === undefined ? !this.tokens.has(String(name)) : !!force;
    if (on) {
      this.tokens.add(String(name));
    } else {
      this.tokens.delete(String(name));
    }
    this._sync();
    return on;
  }

  get value() {
    return Array.from(this.tokens).join(' ');
  }
}

function matchCompound(element, compound) {
  const tokens = String(compound).match(/([#.]?[\w-]+|\[[^\]]+\])/g) || [];
  if (!tokens.length) {
    return false;
  }
  for (const token of tokens) {
    if (token.startsWith('#')) {
      if (element.id !== token.slice(1)) {
        return false;
      }
    } else if (token.startsWith('.')) {
      if (!element.classList.contains(token.slice(1))) {
        return false;
      }
    } else if (token.startsWith('[')) {
      const parsed = /^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(token);
      if (!parsed || !element.hasAttribute(parsed[1])) {
        return false;
      }
      if (parsed[2] !== undefined && element.getAttribute(parsed[1]) !== parsed[2]) {
        return false;
      }
    } else if (element.localName !== token.toLowerCase()) {
      return false;
    }
  }
  return true;
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tagName || 'div').toUpperCase();
    this.localName = this.tagName.toLowerCase();
    this.ownerDocument = ownerDocument || null;
    this.uid = (nodeSeq += 1);
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.classList = new FakeClassList(this);
    this._className = '';
    this._textContent = '';
    this.style = {};
    this.dataset = {};
    this.hidden = false;
    this.id = '';
    this.title = '';
    this.value = '';
    this.files = null;
    this.checked = false;
    this.disabled = false;
  }

  get className() {
    return this._className;
  }

  set className(value) {
    this.classList.tokens = splitClasses(value);
    this.element = this;
    this.classList._sync();
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }

  get textContent() {
    if (this.childNodes.length) {
      return this.childNodes.map((child) => child.textContent).join('');
    }
    return this._textContent;
  }

  set textContent(value) {
    this.childNodes = [];
    this._textContent = value === null || value === undefined ? '' : String(value);
  }

  appendChild(node) {
    if (!node) {
      return node;
    }
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index >= 0) {
      this.childNodes.splice(index, 1);
      node.parentNode = null;
    }
    return node;
  }

  setAttribute(name, value) {
    const key = String(name);
    const text = value === null || value === undefined ? '' : String(value);
    this.attributes.set(key, text);
    if (key.startsWith('data-')) {
      const prop = key.slice(5).replace(/-([a-z])/g, (_, chr) => chr.toUpperCase());
      this.dataset[prop] = text;
    }
  }

  getAttribute(name) {
    const key = String(name);
    return this.attributes.has(key) ? this.attributes.get(key) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(String(name));
  }

  removeAttribute(name) {
    this.attributes.delete(String(name));
  }

  addEventListener(type, handler) {
    const key = String(type);
    if (!this.listeners.has(key)) {
      this.listeners.set(key, []);
    }
    this.listeners.get(key).push(handler);
  }

  removeEventListener(type, handler) {
    const list = this.listeners.get(String(type));
    if (!list) {
      return;
    }
    const index = list.indexOf(handler);
    if (index >= 0) {
      list.splice(index, 1);
    }
  }

  dispatchEvent(event) {
    const type = String(event.type);
    if (!event.target) {
      event.target = this;
    }
    event.currentTarget = this;
    if (typeof event.preventDefault !== 'function') {
      event.defaultPrevented = false;
      event.preventDefault = function preventDefault() {
        event.defaultPrevented = true;
      };
    }
    const list = this.listeners.get(type) || [];
    for (const handler of list.slice()) {
      handler.call(this, event);
    }
    const inline = this['on' + type];
    if (typeof inline === 'function') {
      inline.call(this, event);
    }
    return !event.defaultPrevented;
  }

  click() {
    return this.dispatchEvent({ type: 'click' });
  }

  focus() {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
    }
  }

  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
  }

  matches(selector) {
    return String(selector)
      .split(',')
      .some((part) => matchCompound(this, part.trim()));
  }

  querySelectorAll(selector) {
    const found = [];
    const selectorText = String(selector).trim();

    // Support a single descendant combinator ("li.track-row .track-title").
    const parts = selectorText.split(/\s+/);
    if (parts.length > 1) {
      const parents = this.querySelectorAll(parts[0]);
      const rest = parts.slice(1).join(' ');
      for (const parent of parents) {
        for (const child of parent.querySelectorAll(rest)) {
          if (!found.includes(child)) {
            found.push(child);
          }
        }
      }
      return found;
    }

    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType !== 1) {
          continue;
        }
        if (child.matches(selectorText)) {
          found.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  closest(selector) {
    let node = this;
    while (node && node.nodeType === 1) {
      if (node.matches(selector)) {
        return node;
      }
      node = node.parentNode;
    }
    return null;
  }
}

function createDocument() {
  const doc = {
    readyState: 'complete',
    listeners: new Map(),
    elementsById: new Map(),
    activeElement: null
  };

  doc.createElement = (tagName) => new FakeElement(tagName, doc);
  doc.getElementById = (id) => doc.elementsById.get(String(id)) || null;
  doc.querySelector = (selector) => doc.documentElement.querySelector(selector);
  doc.querySelectorAll = (selector) => doc.documentElement.querySelectorAll(selector);
  doc.addEventListen = null;
  doc.addEventListener = (type, handler) => {
    const key = String(type);
    if (!doc.listeners.has(key)) {
      doc.listeners.set(key, []);
    }
    doc.listeners.get(key).push(handler);
  };
  doc.removeEventListener = (type, handler) => {
    const list = doc.listeners.get(String(type));
    if (!list) {
      return;
    }
    const index = list.indexOf(handler);
    if (index >= 0) {
      list.splice(index, 1);
    }
  };
  doc.dispatchEvent = (event) => {
    const key = String(event.type);
    event.currentTarget = doc;
    if (typeof event.preventDefault !== 'function') {
      event.defaultPrevented = false;
      event.preventDefault = function preventDefault() {
        event.defaultPrevented = true;
      };
    }
    for (const handler of (doc.listeners.get(key) || []).slice()) {
      handler.call(doc, event);
    }
    return !event.defaultPrevented;
  };

  doc.documentElement = new FakeElement('html', doc);
  doc.body = new FakeElement('body', doc);
  doc.documentElement.appendChild(doc.body);

  // Every id in index.html becomes a flat element, so the harness follows the
  // real markup instead of a hand-maintained list.
  const tags = Array.from(
    html.matchAll(/<([a-zA-Z][\w-]*)\b[^>]*\sid="([^"]+)"/g),
    (match) => [match[2], match[1]]
  );
  for (const [id, tag] of tags) {
    const element = doc.createElement(tag);
    element.id = id;
    doc.elementsById.set(id, element);
    doc.documentElement.appendChild(element);
  }

  // The storage meter's inner nodes carry no ids, so mirror the two hooks the
  // app queries for (the fill bar and its label) when the markup has them.
  const meter = doc.elementsById.get('storage-meter');
  if (meter && html.includes('data-meter-fill')) {
    const fill = doc.createElement('div');
    fill.className = 'meter-fill';
    fill.setAttribute('data-meter-fill', '');
    meter.appendChild(fill);
  }
  if (html.includes('data-meter-text')) {
    const text = doc.createElement('span');
    text.className = 'meter-text';
    text.setAttribute('data-meter-text', '');
    doc.documentElement.appendChild(text);
  }

  return doc;
}

/* =========================================================================
 * Audio element stub + sandbox
 * ====================================================================== */

class FakeAudio {
  constructor() {
    this.listeners = new Map();
    this.attributes = new Map();
    this.preload = '';
    this.src = '';
    this.duration = NaN;
    this.currentTime = 0;
    this.paused = true;
    this.ended = false;
    this.error = null;
    this.volume = 1;
    this.muted = false;
    this.loadCalls = 0;
    this.playCalls = 0;
    this.pauseCalls = 0;
    this.srcRemoved = false;
  }

  addEventListener(type, handler) {
    const key = String(type);
    if (!this.listeners.has(key)) {
      this.listeners.set(key, []);
    }
    this.listeners.get(key).push(handler);
  }

  removeEventListener(type, handler) {
    const list = this.listeners.get(String(type));
    if (!list) {
      return;
    }
    const index = list.indexOf(handler);
    if (index >= 0) {
      list.splice(index, 1);
    }
  }

  listenerCount(type) {
    return (this.listeners.get(String(type)) || []).length;
  }

  emit(type) {
    for (const handler of (this.listeners.get(String(type)) || []).slice()) {
      handler.call(this, { type, target: this });
    }
  }

  setAttribute(name, value) {
    this.attributes.set(String(name), String(value));
    if (String(name) === 'src') {
      this.src = String(value);
    }
  }

  getAttribute(name) {
    return this.attributes.has(String(name)) ? this.attributes.get(String(name)) : null;
  }

  removeAttribute(name) {
    this.attributes.delete(String(name));
    if (String(name) === 'src') {
      this.src = '';
      this.srcRemoved = true;
    }
  }

  load() {
    this.loadCalls += 1;
  }

  play() {
    this.playCalls += 1;
    this.paused = false;
    this.ended = false;
    return Promise.resolve();
  }

  pause() {
    this.pauseCalls += 1;
    this.paused = true;
  }
}

function createFakeStorage() {
  const data = new Map();
  const storage = {
    data,
    getItemCalls: 0,
    setItemCalls: 0,
    removeItemCalls: 0,
    throwOnGet: false,
    throwOnSet: false,
    getItem(key) {
      storage.getItemCalls += 1;
      if (storage.throwOnGet) {
        throw new Error('storage unavailable');
      }
      return data.has(String(key)) ? data.get(String(key)) : null;
    },
    setItem(key, value) {
      storage.setItemCalls += 1;
      if (storage.throwOnSet) {
        throw new Error('quota exceeded');
      }
      data.set(String(key), String(value));
    },
    removeItem(key) {
      storage.removeItemCalls += 1;
      data.delete(String(key));
    },
    clear() {
      data.clear();
    },
    key(index) {
      return Array.from(data.keys())[index] || null;
    },
    get length() {
      return data.size;
    }
  };
  return storage;
}

/** Minimal navigator.mediaSession: records handlers and can refuse an action. */
class FakeMediaSession {
  constructor() {
    this.handlers = new Map();
    this.metadata = null;
    this.playbackState = 'none';
    this.rejectActions = new Set();
  }

  setActionHandler(action, handler) {
    const key = String(action);
    if (this.rejectActions.has(key)) {
      throw new TypeError('unsupported action: ' + key);
    }
    this.handlers.set(key, handler);
  }

  has(action) {
    return this.handlers.has(String(action));
  }

  invoke(action) {
    const handler = this.handlers.get(String(action));
    if (!handler) {
      throw new Error('no media session handler for ' + action);
    }
    return handler();
  }
}

class FakeMediaMetadata {
  constructor(init) {
    const source = init || {};
    this.title = source.title || '';
    this.artist = source.artist || '';
    this.album = source.album || '';
    this.artwork = source.artwork || [];
  }
}

/**
 * A tiny but honest IndexedDB stand-in: one database namespace, object stores
 * with a keyPath, readwrite transactions that report oncomplete/onerror/onabort
 * and injectable failures (quota errors, a refused open, blocked deletes).
 * Everything is dispatched through microtasks, like the real thing is a task.
 */
function createFakeIndexedDb(options = {}) {
  const databases = new Map(); // name -> FakeDatabase
  const connections = new Set();
  const pendingDeletes = [];
  const state = {
    opens: [],
    deletes: [],
    transactions: [],
    failOpen: !!options.failOpen,
    failWrites: !!options.failWrites,
    failReads: !!options.failReads,
    readDelayMs: options.readDelayMs || 0,
    writeError: options.writeError || { name: 'QuotaExceededError', message: 'quota exceeded' },
    readError: options.readError || { name: 'UnknownError', message: 'read failed' }
  };

  class FakeRequest {
    constructor() {
      this.result = undefined;
      this.error = null;
      this.onsuccess = null;
      this.onerror = null;
      this.onblocked = null;
    }

    _fire(handler, type) {
      if (typeof handler === 'function') {
        handler.call(this, { type, target: this });
      }
    }

    _succeed(result) {
      this.result = result;
      this._fire(this.onsuccess, 'success');
    }

    _fail(error, type = 'error') {
      this.error = error;
      this._fire(this.onerror, type);
    }
  }

  class FakeTransaction {
    constructor(db, mode) {
      this.db = db;
      this.mode = mode;
      this.oncomplete = null;
      this.onerror = null;
      this.onabort = null;
      this.error = null;
      this.ops = [];
      this.scheduled = false;
      this.finished = false;
      this.delayed = false;
    }

    objectStore(name) {
      const data = this.db.data(name);
      if (!data) {
        const error = new Error('no such object store: ' + name);
        error.name = 'NotFoundError';
        throw error;
      }
      return {
        put: (record) => this._op(() => {
          if (state.failWrites) {
            throw state.writeError;
          }
          data.set(String(record.id), record);
          return record.id;
        }),
        delete: (key) => this._op(() => {
          if (state.failWrites) {
            throw state.writeError;
          }
          data.delete(String(key));
          return undefined;
        }),
        clear: () => this._op(() => {
          if (state.failWrites) {
            throw state.writeError;
          }
          data.clear();
          return undefined;
        }),
        getAll: () => this._op(() => {
          if (state.failReads) {
            throw state.readError;
          }
          return Array.from(data.values());
        }),
        count: () => this._op(() => data.size)
      };
    }

    _op(run) {
      const request = new FakeRequest();
      this.ops.push({ request, run });
      this._schedule();
      return request;
    }

    _schedule() {
      if (this.scheduled || this.finished) {
        return;
      }
      this.scheduled = true;
      queueMicrotask(() => this._flush());
    }

    _flush() {
      this.scheduled = false;
      // A slow read: the boot load is still running while other events happen.
      if (!this.delayed && this.mode === 'readonly' && state.readDelayMs > 0) {
        this.delayed = true;
        setTimeout(() => this._flush(), state.readDelayMs);
        return;
      }
      while (this.ops.length && !this.finished) {
        const { request, run } = this.ops.shift();
        try {
          request.result = run();
          request._fire(request.onsuccess, 'success');
        } catch (error) {
          request.error = error;
          request._fire(request.onerror, 'error');
          this._abort(error);
          return;
        }
      }
      if (!this.finished && !this.ops.length) {
        this.finished = true;
        if (typeof this.oncomplete === 'function') {
          this.oncomplete({ type: 'complete', target: this });
        }
      }
    }

    _abort(error) {
      if (this.finished) {
        return;
      }
      this.finished = true;
      this.error = error;
      this.ops = [];
      queueMicrotask(() => {
        if (typeof this.onerror === 'function') {
          this.onerror({ type: 'error', target: this });
        }
        if (typeof this.onabort === 'function') {
          this.onabort({ type: 'abort', target: this });
        }
      });
    }
  }

  class FakeDatabase {
    constructor(name, version) {
      this.name = String(name);
      this.version = version;
      this.closed = false;
      this.stores = new Map();
      const self = this;
      this.objectStoreNames = {
        contains(storeName) {
          return self.stores.has(String(storeName));
        },
        get length() {
          return self.stores.size;
        }
      };
    }

    createObjectStore(name) {
      this.stores.set(String(name), new Map());
      return { name: String(name) };
    }

    data(name) {
      return this.stores.get(String(name)) || null;
    }

    transaction(name, mode) {
      if (this.closed) {
        const error = new Error('connection is closed');
        error.name = 'InvalidStateError';
        throw error;
      }
      if (!this.stores.has(String(name))) {
        const error = new Error('no such object store: ' + name);
        error.name = 'NotFoundError';
        throw error;
      }
      const tx = new FakeTransaction(this, mode || 'readonly');
      state.transactions.push({ mode: tx.mode, store: String(name) });
      return tx;
    }

    close() {
      this.closed = true;
      connections.delete(this);
      flushDeletes();
    }
  }

  function flushDeletes() {
    for (let index = pendingDeletes.length - 1; index >= 0; index -= 1) {
      const entry = pendingDeletes[index];
      if (connections.size === 0) {
        pendingDeletes.splice(index, 1);
        databases.delete(entry.name);
        entry.request._succeed(undefined);
      }
    }
  }

  const indexedDB = {
    open(name, version) {
      const request = new FakeRequest();
      state.opens.push({ name: String(name), version: version === undefined ? 1 : version });
      queueMicrotask(() => {
        if (state.failOpen) {
          const error = new Error('the user denied storage');
          error.name = 'SecurityError';
          request._fail(error);
          return;
        }
        let db = databases.get(String(name));
        let upgrade = false;
        if (!db) {
          db = new FakeDatabase(name, version === undefined ? 1 : version);
          databases.set(String(name), db);
          upgrade = true;
        } else if (version !== undefined && version > db.version) {
          db.version = version;
          upgrade = true;
        }
        connections.add(db);
        request.result = db;
        if (upgrade && typeof request.onupgradeneeded === 'function') {
          request.onupgradeneeded({ type: 'upgradeneeded', target: request, oldVersion: 0 });
        }
        request._fire(request.onsuccess, 'success');
      });
      return request;
    },

    deleteDatabase(name) {
      const request = new FakeRequest();
      state.deletes.push(String(name));
      const attempt = () => {
        if (connections.size > 0) {
          pendingDeletes.push({ name: String(name), request });
          request._fire(request.onblocked, 'blocked');
          return;
        }
        databases.delete(String(name));
        request._succeed(undefined);
      };
      queueMicrotask(attempt);
      return request;
    }
  };

  return {
    indexedDB,
    state,
    /** Create the database up front and fill one store (a previous session). */
    seed(records, storeName = core.DB_STORE, dbName = core.DB_NAME) {
      let db = databases.get(String(dbName));
      if (!db) {
        db = new FakeDatabase(dbName, core.DB_VERSION);
        databases.set(String(dbName), db);
      }
      if (!db.stores.has(String(storeName))) {
        db.createObjectStore(storeName);
      }
      const data = db.data(storeName);
      for (const record of records) {
        data.set(String(record && record.id), record);
      }
      return db;
    },
    /** Everything currently stored (an empty list once the database is gone). */
    dump(storeName = core.DB_STORE, dbName = core.DB_NAME) {
      const db = databases.get(String(dbName));
      if (!db) {
        return [];
      }
      const data = db.data(storeName);
      return data ? Array.from(data.values()) : [];
    },
    storeNames(dbName = core.DB_NAME) {
      const db = databases.get(String(dbName));
      return db ? Array.from(db.stores.keys()) : [];
    },
    openConnectionCount() {
      return connections.size;
    },
    pendingDeletes() {
      return pendingDeletes.length;
    }
  };
}

/** A blob-like object: enough for normalizeStoredTrack and the object URLs. */
function fakeBlob(size = 2048, type = 'audio/mpeg') {
  return { size, type };
}

/**
 * createSandbox(options?) — a browser-ish vm context running js/app.js.
 *   options.settings   stored settings object (or raw string) for localStorage
 *   options.storage    'ok' (default) | 'none' (no localStorage global) |
 *                      'throws' (every access throws, like Safari private mode)
 *   options.mediaSession  true to expose navigator.mediaSession + MediaMetadata
 *   options.rejectActions array of media session actions that throw on install
 *   options.indexedDb  the object installed as window.indexedDB (see
 *                      createFakeIndexedDb)
 *   options.estimate   navigator.storage.estimate(): {usage, quota} | a
 *                      function returning one | 'reject' | 'throw' | absent
 */
function createSandbox(options = {}) {
  const doc = createDocument();
  const audios = [];
  const objectUrls = [];
  const revoked = [];
  const timers = new Map();
  const consoleErrors = [];
  let timerSeq = 0;

  function AudioStub() {
    const audio = new FakeAudio();
    audios.push(audio);
    return audio;
  }

  const box = {};
  box.window = box;
  box.self = box;
  box.globalThis = box;
  box.document = doc;
  box.PlayerCore = core;
  box.Audio = AudioStub;
  box.navigator = { userAgent: 'node-test' };

  let storage = null;
  const storageMode = options.storage === undefined ? 'ok' : options.storage;
  if (storageMode !== 'none') {
    storage = createFakeStorage();
    if (options.settings !== undefined && options.settings !== null) {
      // Seed exactly what a previous session would have written.
      storage.data.set(
        core.SETTINGS_KEY,
        typeof options.settings === 'string' ? options.settings : JSON.stringify(options.settings)
      );
    }
    if (storageMode === 'throws') {
      storage.throwOnGet = true;
      storage.throwOnSet = true;
    }
    box.localStorage = storage;
  }

  let mediaSession = null;
  if (options.mediaSession) {
    mediaSession = new FakeMediaSession();
    for (const action of options.rejectActions || []) {
      mediaSession.rejectActions.add(action);
    }
    box.navigator.mediaSession = mediaSession;
    box.MediaMetadata = FakeMediaMetadata;
  }

  let estimateCalls = 0;
  if (options.indexedDb) {
    box.indexedDB = options.indexedDb;
  }
  if (options.estimate !== undefined) {
    box.navigator.storage = {
      estimate() {
        estimateCalls += 1;
        if (options.estimate === 'throw') {
          throw new Error('estimate unavailable');
        }
        if (options.estimate === 'reject') {
          return Promise.reject(new Error('estimate failed'));
        }
        const value = typeof options.estimate === 'function' ? options.estimate() : options.estimate;
        return Promise.resolve(value);
      }
    };
  }

  box.URL = {
    createObjectURL(value) {
      const url = 'blob:test/' + (objectUrls.length + 1);
      objectUrls.push({ url, value });
      return url;
    },
    revokeObjectURL(url) {
      revoked.push(url);
    }
  };
  box.setTimeout = (fn, delay) => {
    timerSeq += 1;
    timers.set(timerSeq, { fn, delay, cleared: false });
    return timerSeq;
  };
  box.clearTimeout = (id) => {
    const timer = timers.get(id);
    if (timer) {
      timer.cleared = true;
      timers.delete(id);
    }
  };
  box.requestAnimationFrame = () => 0;
  box.cancelAnimationFrame = () => {};
  box.console = {
    log() {},
    info() {},
    warn() {},
    error: (...args) => consoleErrors.push(args.map(String).join(' '))
  };

  const context = vm.createContext(box);
  vm.runInContext(appSource, context, { filename: 'js/app.js' });

  return {
    box,
    context,
    doc,
    audios,
    objectUrls,
    revoked,
    timers,
    consoleErrors,
    storage,
    mediaSession,
    app: box.window.MusicPlayerApp,
    byId: (id) => doc.getElementById(id),
    pendingTimers: () => Array.from(timers.values()).filter((timer) => !timer.cleared),
    estimateCalls: () => estimateCalls
  };
}

/* =========================================================================
 * Helpers
 * ====================================================================== */

function makeFile(name, type = '') {
  return { name, type, size: 1024, lastModified: 1700000000000 };
}

function selectFiles(harness, files, inputId = 'file-input') {
  const input = harness.byId(inputId);
  input.files = files;
  input.dispatchEvent({ type: 'change', target: input });
}

function dropFiles(harness, files, types = ['Files']) {
  const transfer = { types, files, dropEffect: 'none' };
  harness.doc.dispatchEvent({ type: 'dragover', dataTransfer: transfer });
  const drop = { type: 'drop', dataTransfer: transfer };
  harness.doc.dispatchEvent(drop);
  return drop;
}

function rows(harness) {
  return harness.byId('playlist').children;
}

function rowTitles(harness) {
  return rows(harness).map((row) => row.querySelector('.track-title').textContent);
}

function rowArtists(harness) {
  return rows(harness).map((row) => row.querySelector('.track-artist').textContent);
}

function rowDurations(harness) {
  return rows(harness).map((row) => row.querySelector('.track-duration').textContent);
}

function rowIds(harness) {
  return rows(harness).map((row) => row.getAttribute('data-track-id'));
}

/**
 * Dispatch a click the way bubbling would deliver it to the delegated
 * listener on #playlist (the fake DOM does not bubble, so we name the target).
 */
function clickRow(harness, index, selector) {
  const row = rows(harness)[index];
  if (!row) {
    throw new Error(`no row at index ${index}`);
  }
  const target = selector ? row.querySelector(selector) : row;
  harness.byId('playlist').dispatchEvent({ type: 'click', target });
  return target;
}

function clickById(harness, id) {
  const element = harness.byId(id);
  element.dispatchEvent({ type: 'click', target: element });
  return element;
}

/** The primary (player-bar) element, i.e. the one created with preload=auto. */
function primaryAudio(harness) {
  return harness.audios.find((audio) => audio.preload === 'auto') || null;
}

function setSlider(harness, id, value, type) {
  const element = harness.byId(id);
  element.value = String(value);
  element.dispatchEvent({ type: type || 'input', target: element });
  return element;
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Dispatch a keydown on the document (where the shortcuts listen). `extra` can
 * carry a target, modifier flags or `repeat`, exactly like a KeyboardEvent.
 */
function pressKey(harness, key, extra = {}) {
  const event = Object.assign({ type: 'keydown', key }, extra);
  harness.doc.dispatchEvent(event);
  return event;
}

/** The two data-attribute hooks inside the storage meter. */
function meterFill(harness) {
  return harness.doc.querySelector('[data-meter-fill]');
}

function meterText(harness) {
  return harness.doc.querySelector('[data-meter-text]');
}

/** A stored record with the documented shape (see the IndexedDB section). */
let storedTrackSeq = 0;
function storedTrack(overrides = {}) {
  storedTrackSeq += 1;
  const id = overrides.id || 'stored-' + storedTrackSeq;
  return Object.assign({
    id,
    name: id + '.mp3',
    title: 'Stored ' + id,
    artist: 'Artist',
    duration: 120,
    type: 'audio/mpeg',
    blob: fakeBlob(4096, 'audio/mpeg'),
    coverBlob: null,
    order: 0
  }, overrides);
}

/* =========================================================================
 * Static contract: classic script, no modules, no innerHTML
 * ====================================================================== */

test('js/app.js is a classic IIFE with no module syntax and no innerHTML', () => {
  assert.ok(!/^\s*(?:import|export)\s/m.test(appSource), 'app.js must not use ES module syntax');
  assert.ok(!/type\s*=\s*['"]?module/i.test(appSource), 'app.js must not mention type=module');
  assert.match(appSource, /^\/\*![\s\S]*?\*\/\s*\(function \(\) \{/m, 'app.js should be an IIFE');
  assert.ok(!/\.innerHTML\s*=/.test(appSource), 'rows must be built with createElement/textContent');
});

test('js/app.js wires the pickers, the drop target and the object-URL imports', () => {
  assert.match(appSource, /byId\(['"]file-input['"]\)/);
  assert.match(appSource, /byId\(['"]folder-input['"]\)/);
  assert.match(appSource, /addEventListener\(['"]drop['"]/);
  assert.match(appSource, /URL\.createObjectURL/);
  assert.match(appSource, /core\.isSupportedAudioFile/);
  assert.match(appSource, /core\.parseTrackName/);
  assert.match(appSource, /core\.makeTrackId/);
  assert.match(appSource, /core\.formatTime/);
  assert.match(appSource, /preload = 'metadata'/);
  assert.match(appSource, /clearTimeout\(/, 'the duration probe must clear its timeout');
});

test('js/app.js keeps exactly one play() call site, guarded by try/catch and .catch', () => {
  const playCalls = appSource.match(/\.play\(\)/g) || [];
  assert.equal(playCalls.length, 1, 'every play() must go through playAudio()');
  assert.match(appSource, /function playAudio\(/);
  assert.match(appSource, /result\.catch\(/, 'play() rejections must be handled');
  assert.match(appSource, /try \{\s*result = audio\.play\(\);/, 'a throwing play() must be caught');
  assert.match(appSource, /function transitionTo\(track\)/);
  assert.match(appSource, /function bindAudioEvents\(audioEl\)/);
  assert.match(appSource, /function unbindAudioEvents\(audioEl\)/);
  assert.match(appSource, /state\.isSeeking/, 'timeupdate must respect the seek drag guard');
});

/* =========================================================================
 * Playback: selecting rows, transport, seek, volume, errors
 * ====================================================================== */

test('load: nothing is created and nothing plays before the user asks', () => {
  const harness = createSandbox();

  assert.equal(harness.app.getCurrentAudio, harness.app.getCurrentAudio);
  assert.equal(typeof harness.app.getCurrentAudio, 'function');
  assert.equal(harness.audios.length, 0, 'no audio element is created on load');
  assert.equal(primaryAudio(harness), null);
  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.byId('now-title').textContent, '');
  assert.equal(harness.byId('play-pause').getAttribute('aria-pressed'), 'false');
  assert.equal(harness.byId('volume').value, '1');
});

test('playback: selecting a row starts that track and updates the player bar', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('01 - Daft Punk - One More Time.mp3', 'audio/mpeg'),
    makeFile('02 - Beyonce - Halo.mp3', 'audio/mpeg')
  ]);

  clickRow(harness, 1);

  const audio = primaryAudio(harness);
  const tracks = harness.app.state.tracks;
  assert.ok(audio, 'the primary element is created on the first play request');
  assert.equal(audio.src, tracks[1].url);
  assert.equal(audio.playCalls, 1);
  assert.equal(audio.paused, false);
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(harness.app.state.isPlaying, true);

  assert.equal(harness.byId('now-title').textContent, 'Halo');
  assert.equal(harness.byId('now-artist').textContent, 'Beyonce');

  const [firstRow, secondRow] = rows(harness);
  assert.equal(secondRow.classList.contains('is-current'), true);
  assert.equal(secondRow.getAttribute('aria-current'), 'true');
  assert.equal(firstRow.classList.contains('is-current'), false);
  assert.equal(firstRow.hasAttribute('aria-current'), false);

  const playPause = harness.byId('play-pause');
  assert.equal(playPause.classList.contains('is-playing'), true);
  assert.equal(playPause.getAttribute('aria-pressed'), 'true');
  assert.equal(playPause.getAttribute('aria-label'), 'Pause');
  assert.equal(harness.byId('current-time').textContent, '0:00');
});

test('playback: switching rows reuses the one element and moves the highlight', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('a.mp3', 'audio/mpeg'),
    makeFile('b.mp3', 'audio/mpeg')
  ]);

  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  const firstUrl = audio.src;

  clickRow(harness, 1);

  assert.equal(primaryAudio(harness), audio, 'never a second primary element');
  assert.equal(harness.audios.filter((element) => element.preload === 'auto').length, 1);
  assert.notEqual(audio.src, firstUrl);
  assert.equal(audio.src, harness.app.state.tracks[1].url);
  assert.equal(audio.playCalls, 2);
  assert.equal(rows(harness)[0].classList.contains('is-current'), false);
  assert.equal(rows(harness)[1].classList.contains('is-current'), true);
  assert.equal(harness.byId('now-title').textContent, 'b');
});

test('playback: clicking the current row resumes instead of reloading it', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);

  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  const url = audio.src;
  audio.paused = true; // e.g. the user paused it

  clickRow(harness, 0);

  assert.equal(audio.src, url, 'the source is untouched');
  assert.equal(audio.playCalls, 2);
  assert.equal(harness.app.state.isPlaying, true);
});

test('playback: clicks on row actions and buttons never start playback', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);

  const row = rows(harness)[0];
  const action = harness.doc.createElement('button');
  action.className = 'play-next';
  row.appendChild(action);

  clickRow(harness, 0, '.play-next');

  assert.equal(primaryAudio(harness), null, 'no primary element is created');
  assert.equal(harness.app.state.currentIndex, -1);
  assert.equal(harness.byId('now-title').textContent, '');
});

test('playback: the cover art slot is cleared when a track has no cover yet', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);

  clickRow(harness, 0);
  assert.equal(harness.byId('cover-art').hasAttribute('src'), false);

  harness.app.state.tracks[0].coverUrl = 'blob:cover/1';
  clickById(harness, 'next'); // no next track: nothing changes
  harness.app.transitionTo(harness.app.state.tracks[0]);
  assert.equal(harness.byId('cover-art').getAttribute('src'), 'blob:cover/1');
  assert.equal(harness.byId('cover-art').alt, 'a cover');
});

test('transport: play-pause pauses and resumes the current track', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  clickById(harness, 'play-pause');

  assert.equal(audio.pauseCalls, 1);
  assert.equal(audio.paused, true);
  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.byId('play-pause').classList.contains('is-playing'), false);
  assert.equal(harness.byId('play-pause').getAttribute('aria-label'), 'Play');

  clickById(harness, 'play-pause');

  assert.equal(audio.playCalls, 2);
  assert.equal(harness.app.state.isPlaying, true);
  assert.equal(harness.byId('play-pause').classList.contains('is-playing'), true);
});

test('transport: play-pause starts from the top when nothing is selected', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('01 - A - First.mp3', 'audio/mpeg'),
    makeFile('02 - B - Second.mp3', 'audio/mpeg')
  ]);

  clickById(harness, 'play-pause');

  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(primaryAudio(harness).src, harness.app.state.tracks[0].url);
  assert.equal(harness.byId('now-title').textContent, 'First');
});

test('transport: play-pause with an empty library explains itself and creates no element', () => {
  const harness = createSandbox();

  clickById(harness, 'play-pause');

  assert.equal(harness.audios.length, 0);
  assert.match(harness.byId('status').textContent, /Nothing to play yet/);
  assert.equal(harness.app.state.currentIndex, -1);
});

test('transport: next and prev step through the playlist and stop at the edges', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('a.mp3', 'audio/mpeg'),
    makeFile('b.mp3', 'audio/mpeg'),
    makeFile('c.mp3', 'audio/mpeg')
  ]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  const tracks = harness.app.state.tracks;

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(audio.src, tracks[1].url);

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 2);
  assert.equal(audio.src, tracks[2].url);

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 2, 'repeat is off: the last track stays');
  assert.match(harness.byId('status').textContent, /End of playlist/);
  assert.equal(audio.src, tracks[2].url);

  clickById(harness, 'prev');
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(audio.src, tracks[1].url);

  clickById(harness, 'prev');
  assert.equal(harness.app.state.currentIndex, 0);

  clickById(harness, 'prev');
  assert.equal(harness.app.state.currentIndex, 0);
  assert.match(harness.byId('status').textContent, /Start of playlist/);
});

test('transport: an ended track advances once, and stops at the end', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('a.mp3', 'audio/mpeg'),
    makeFile('b.mp3', 'audio/mpeg')
  ]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  const tracks = harness.app.state.tracks;

  audio.paused = true;
  audio.ended = true;
  audio.emit('ended');

  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(audio.src, tracks[1].url);
  assert.equal(harness.app.state.isPlaying, true);

  audio.ended = true;
  audio.paused = true;
  audio.emit('ended');

  assert.equal(harness.app.state.currentIndex, 1, 'the last track does not wrap');
  assert.equal(harness.app.state.isPlaying, false);
  assert.match(harness.byId('status').textContent, /End of playlist/);
});

test('transport: re-rendering keeps the highlight on the same track', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('a.mp3', 'audio/mpeg'),
    makeFile('b.mp3', 'audio/mpeg')
  ]);
  clickRow(harness, 1);

  // Simulate a reorder (T11/T13 call renderPlaylist after moving tracks).
  harness.app.state.tracks.reverse();
  harness.app.renderPlaylist();

  assert.equal(harness.app.state.currentIndex, 0, 'the index follows the track id');
  assert.equal(rows(harness)[0].classList.contains('is-current'), true);
  assert.equal(rows(harness)[1].classList.contains('is-current'), false);
});

/* =========================================================================
 * Seek bar
 * ====================================================================== */

test('seek: metadata fills the duration and timeupdate moves the slider', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  audio.duration = 200;
  audio.emit('loadedmetadata');
  assert.equal(harness.byId('duration').textContent, '3:20');

  audio.currentTime = 50;
  audio.emit('timeupdate');
  assert.equal(harness.byId('current-time').textContent, '0:50');
  assert.equal(harness.byId('seek').value, '25');

  audio.currentTime = 200;
  audio.emit('timeupdate');
  assert.equal(harness.byId('current-time').textContent, '3:20');
  assert.equal(harness.byId('seek').value, '100');
});

test('seek: an infinite duration is treated as unknown', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('stream.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  audio.duration = Infinity;
  audio.emit('durationchange');

  assert.equal(harness.byId('duration').textContent, '0:00');
  assert.equal(harness.byId('seek').value, '0');
});

test('seek: dragging scrubs live and timeupdate never fights the thumb', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  audio.duration = 200;
  audio.emit('loadedmetadata');

  setSlider(harness, 'seek', 80, 'input');
  assert.equal(harness.app.state.isSeeking, true);
  assert.equal(audio.currentTime, 160, 'the scrub is applied immediately');
  assert.equal(harness.byId('current-time').textContent, '2:40');

  // A stale timeupdate from the pre-drag position must not move the slider.
  audio.currentTime = 12;
  audio.emit('timeupdate');
  assert.equal(harness.byId('seek').value, '80');
  assert.equal(harness.byId('current-time').textContent, '2:40');

  setSlider(harness, 'seek', 80, 'change');
  assert.equal(harness.app.state.isSeeking, false);

  audio.currentTime = 160;
  audio.emit('timeupdate');
  assert.equal(harness.byId('seek').value, '80');
  assert.equal(harness.byId('current-time').textContent, '2:40');
});

test('seek: a seek without a known duration is ignored safely', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  setSlider(harness, 'seek', 60, 'input');

  assert.equal(harness.app.state.isSeeking, false);
  assert.equal(audio.currentTime, 0);
});

/* =========================================================================
 * Volume and mute
 * ====================================================================== */

test('volume: the slider drives the element and clears mute above zero', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  setSlider(harness, 'volume', 0.4);
  assert.equal(harness.app.state.volume, 0.4);
  assert.equal(audio.volume, 0.4);

  clickById(harness, 'mute');
  assert.equal(harness.app.state.muted, true);
  assert.equal(audio.muted, true);
  assert.equal(harness.byId('mute').classList.contains('is-muted'), true);
  assert.equal(harness.byId('mute').getAttribute('aria-pressed'), 'true');
  assert.equal(harness.byId('mute').getAttribute('aria-label'), 'Unmute');

  setSlider(harness, 'volume', 0.7);
  assert.equal(harness.app.state.muted, false, 'volume > 0 clears muted');
  assert.equal(audio.muted, false);
  assert.equal(audio.volume, 0.7);
  assert.equal(harness.byId('mute').classList.contains('is-muted'), false);
  assert.equal(harness.byId('mute').getAttribute('aria-pressed'), 'false');
});

test('volume: mute toggles back on, and zero volume is clamped and kept', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  clickById(harness, 'mute');
  clickById(harness, 'mute');
  assert.equal(harness.app.state.muted, false);
  assert.equal(audio.muted, false);

  clickById(harness, 'mute');
  setSlider(harness, 'volume', 0);
  assert.equal(harness.app.state.volume, 0);
  assert.equal(audio.volume, 0);
  assert.equal(harness.app.state.muted, true, 'volume 0 leaves mute alone');
});

test('volume: the stored values are applied when the element is created', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);

  setSlider(harness, 'volume', 0.25);
  clickById(harness, 'mute');
  clickRow(harness, 0);

  const audio = primaryAudio(harness);
  assert.equal(audio.volume, 0.25);
  assert.equal(audio.muted, true);
});

/* =========================================================================
 * Failure handling
 * ====================================================================== */

test('error: a media error marks the row failed, stops, and never auto-advances', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('broken.mp3', 'audio/mpeg'),
    makeFile('fine.mp3', 'audio/mpeg')
  ]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  const url = audio.src;
  const playCalls = audio.playCalls;

  audio.emit('error');

  assert.equal(rows(harness)[0].classList.contains('is-failed'), true);
  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.byId('play-pause').classList.contains('is-playing'), false);
  assert.match(harness.byId('status').textContent, /Cannot play "broken"/);
  assert.equal(harness.byId('status').classList.contains('is-error'), true);
  assert.equal(audio.src, url, 'the failed source is left alone');
  assert.equal(audio.playCalls, playCalls, 'no auto-advance to the next track');
  assert.equal(harness.app.state.currentIndex, 0);

  // Chrome leaves paused === false after a failed load and may even fire
  // 'play' for it; a failed element must never look like it is playing.
  audio.error = { code: 4 };
  audio.paused = false;
  audio.emit('play');
  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.byId('play-pause').classList.contains('is-playing'), false);
  assert.match(harness.byId('status').textContent, /Cannot play "broken"/,
    'the media-error message must not be replaced by a generic one');

  // The marker survives a re-render, and a fresh attempt clears it.
  harness.app.renderPlaylist();
  assert.equal(rows(harness)[0].classList.contains('is-failed'), true);

  clickRow(harness, 1);
  clickRow(harness, 0);
  assert.equal(rows(harness)[0].classList.contains('is-failed'), false);
});

test('error: a media error message survives the play() rejection that follows it', async () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('broken.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  audio.error = { code: 4 }; // Chrome's MediaError on a failed load
  audio.emit('error');
  const specific = harness.byId('status').textContent;
  assert.match(specific, /Cannot play "broken"/);

  audio.play = () => {
    const error = new Error('no supported source');
    error.name = 'NotSupportedError';
    return Promise.reject(error);
  };
  harness.app.playAudio(audio);
  await tick();

  assert.equal(harness.byId('status').textContent, specific, 'the specific message wins');
  assert.equal(harness.app.state.isPlaying, false);
  assert.deepEqual(harness.consoleErrors, []);
});

test('error: a rejected play() is caught and reported without unhandled rejections', async () => {  const harness = createSandbox();
  harness.box.Audio = function rejectingAudio() {
    const audio = new FakeAudio();
    harness.audios.push(audio);
    audio.play = () => {
      audio.playCalls += 1;
      const error = new Error('autoplay blocked');
      error.name = 'NotAllowedError';
      return Promise.reject(error);
    };
    return audio;
  };
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);

  clickRow(harness, 0);
  await tick();

  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.byId('play-pause').classList.contains('is-playing'), false);
  assert.match(harness.byId('status').textContent, /Playback blocked/);
  assert.equal(harness.byId('status').classList.contains('is-error'), true);
  assert.deepEqual(harness.consoleErrors, []);
});

test('error: a synchronously throwing play() is caught too', () => {
  const harness = createSandbox();
  harness.box.Audio = function throwingAudio() {
    const audio = new FakeAudio();
    harness.audios.push(audio);
    audio.play = () => {
      audio.playCalls += 1;
      throw new Error('nope');
    };
    return audio;
  };
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);

  clickRow(harness, 0); // must not throw out of the click handler

  assert.equal(harness.app.state.isPlaying, false);
  assert.match(harness.byId('status').textContent, /Playback could not start/);
});

/* =========================================================================
 * The playback API the later tasks build on
 * ====================================================================== */

test('api: bindAudioEvents/unbindAudioEvents manage one set of listeners', () => {
  const harness = createSandbox();

  assert.equal(typeof harness.app.bindAudioEvents, 'function');
  assert.equal(typeof harness.app.unbindAudioEvents, 'function');
  assert.equal(typeof harness.app.transitionTo, 'function');
  assert.equal(typeof harness.app.nextTrack, 'function');
  assert.equal(typeof harness.app.prevTrack, 'function');

  const extra = new FakeAudio();
  harness.app.bindAudioEvents(extra);
  assert.equal(extra.listenerCount('timeupdate'), 1);
  assert.equal(extra.listenerCount('ended'), 1);

  harness.app.bindAudioEvents(extra); // idempotent: never doubles up
  assert.equal(extra.listenerCount('timeupdate'), 1);

  harness.app.unbindAudioEvents(extra);
  for (const type of ['timeupdate', 'loadedmetadata', 'durationchange', 'play', 'pause', 'ended', 'error']) {
    assert.equal(extra.listenerCount(type), 0, `${type} listener should be removed`);
  }
  harness.app.unbindAudioEvents(extra); // unknown element: harmless no-op
});

test('api: the primary element is bound exactly once and only it drives the UI', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  assert.equal(audio.listenerCount('timeupdate'), 1);

  audio.duration = 100;
  audio.emit('loadedmetadata');
  assert.equal(harness.byId('duration').textContent, '1:40');

  // A short-lived element (the future crossfade partner) must stay inert.
  const other = new FakeAudio();
  harness.app.bindAudioEvents(other);
  other.duration = 999;
  other.currentTime = 50;
  other.emit('loadedmetadata');
  other.emit('timeupdate');
  other.emit('error');
  other.emit('play');

  assert.equal(harness.byId('duration').textContent, '1:40');
  assert.equal(harness.byId('seek').value, '0');
  assert.equal(rows(harness)[0].classList.contains('is-failed'), false);
  assert.equal(harness.app.state.isPlaying, true);
});

test('api: transitionTo is the single track-change entry point', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('a.mp3', 'audio/mpeg'),
    makeFile('b.mp3', 'audio/mpeg')
  ]);

  const audio = harness.app.transitionTo(harness.app.state.tracks[1]);

  assert.equal(audio, primaryAudio(harness));
  assert.equal(audio.src, harness.app.state.tracks[1].url);
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(harness.byId('now-title').textContent, 'b');
  assert.equal(rows(harness)[1].classList.contains('is-current'), true);
});


/* =========================================================================
 * Boot
 * ====================================================================== */

test('boot: exposes the app API, renders nothing and logs no errors', () => {
  const harness = createSandbox();

  assert.deepEqual(harness.consoleErrors, []);
  assert.equal(typeof harness.app, 'object');
  assert.equal(harness.app.state.tracks.length, 0);
  assert.equal(harness.app.state.currentIndex, -1, 'nothing is selected on load');
  assert.equal(rows(harness).length, 0);
  assert.equal(harness.byId('empty-state').hidden, false, 'empty state starts visible');
  assert.equal(harness.audios.length, 0, 'no audio element on load (never auto-play)');
  assert.equal(harness.byId('status').textContent, '');
});

/* =========================================================================
 * Importing from the pickers
 * ====================================================================== */

test('import: file picker adds rows with parsed title, artist and order', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('01 - Daft Punk - One More Time.mp3', 'audio/mpeg'),
    makeFile('02 - Random Access Memories.flac', '')
  ]);

  assert.equal(rows(harness).length, 2);
  assert.deepEqual(rowTitles(harness), ['One More Time', 'Random Access Memories']);
  assert.deepEqual(rowArtists(harness), ['Daft Punk', 'Unknown artist']);
  // Durations are unknown until the probe reports back.
  assert.deepEqual(rowDurations(harness), ['--:--', '--:--']);
  assert.equal(harness.byId('empty-state').hidden, true, 'empty state hides once tracks exist');
  assert.match(harness.byId('status').textContent, /Added 2 tracks/);
  assert.equal(harness.byId('status').classList.contains('is-error'), false);

  const tracks = harness.app.state.tracks;
  assert.equal(tracks.length, 2);
  assert.deepEqual(Array.from(tracks, (track) => track.order), [0, 1]);
  assert.deepEqual(Array.from(tracks, (track) => track.name), [
    '01 - Daft Punk - One More Time.mp3',
    '02 - Random Access Memories.flac'
  ]);
  for (const track of tracks) {
    assert.deepEqual(
      Object.keys(track).sort(),
      ['artist', 'coverBlob', 'coverUrl', 'duration', 'file', 'id', 'name', 'order', 'title', 'url']
    );
    assert.equal(track.duration, 0);
    assert.equal(track.coverBlob, null);
    assert.equal(track.coverUrl, null);
    assert.ok(track.file, 'the original File is kept on the record');
    assert.match(track.url, /^blob:/);
  }
  assert.notEqual(tracks[0].id, tracks[1].id);
  assert.deepEqual(rowIds(harness), Array.from(tracks, (track) => track.id));
});

test('import: folder picker uses the same pipeline', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('Album/03 - Artist - Song.ogg', 'audio/ogg')], 'folder-input');

  assert.equal(rows(harness).length, 1);
  assert.deepEqual(rowTitles(harness), ['Song']);
  assert.deepEqual(rowArtists(harness), ['Artist']);
});

test('import: a second import appends and renumbers order', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  selectFiles(harness, [makeFile('b.mp3', 'audio/mpeg'), makeFile('c.mp3', 'audio/mpeg')]);

  assert.equal(rows(harness).length, 3);
  assert.deepEqual(
    rows(harness).map((row) => row.getAttribute('data-index')),
    ['0', '1', '2']
  );
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.order), [0, 1, 2]);
  assert.match(harness.byId('status').textContent, /Added 2 tracks/);
});

test('import: duplicate imports get distinct ids and object URLs', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('same.mp3', 'audio/mpeg'), makeFile('same.mp3', 'audio/mpeg')]);

  const tracks = harness.app.state.tracks;
  assert.equal(tracks.length, 2);
  assert.notEqual(tracks[0].id, tracks[1].id);
  assert.notEqual(tracks[0].url, tracks[1].url);
  assert.equal(new Set(rowIds(harness)).size, 2);
});

test('import: unsupported files are skipped, extension and MIME fallbacks both work', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('notes.txt', 'text/plain'),
    makeFile('no-mime.mp3', ''),        // empty type: extension decides
    makeFile('mystery.bin', 'audio/mpeg') // unknown extension: MIME decides
  ]);

  assert.deepEqual(rowTitles(harness).length, 2);
  const status = harness.byId('status').textContent;
  assert.match(status, /Added 2 tracks/);
  assert.match(status, /1 unsupported file skipped/);
  assert.equal(harness.app.state.tracks.length, 2);
});

test('import: an empty selection reports politely and keeps the empty state', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('readme.txt', 'text/plain')]);

  assert.equal(rows(harness).length, 0);
  assert.equal(harness.byId('empty-state').hidden, false);
  assert.match(harness.byId('status').textContent, /No supported audio files found/);
  assert.equal(harness.byId('status').classList.contains('is-error'), true);
});

test('import: a failing createObjectURL skips that file only', () => {
  const harness = createSandbox();
  const realCreate = harness.box.URL.createObjectURL;
  let calls = 0;
  harness.box.URL.createObjectURL = (value) => {
    calls += 1;
    if (calls === 1) {
      throw new Error('quota');
    }
    return realCreate(value);
  };

  selectFiles(harness, [makeFile('broken.mp3', 'audio/mpeg'), makeFile('fine.mp3', 'audio/mpeg')]);

  assert.equal(harness.app.state.tracks.length, 1);
  assert.deepEqual(rowTitles(harness), ['fine']);
  assert.match(harness.byId('status').textContent, /1 file could not be read/);
});

test('import never starts playback', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg'), makeFile('b.mp3', 'audio/mpeg')]);

  assert.equal(harness.app.state.currentIndex, -1);
  // The now-playing UI is still untouched (the harness markup has no text node).
  assert.equal(harness.byId('now-title').textContent, '');
  assert.equal(harness.byId('play-pause').classList.contains('is-playing'), false);
  for (const audio of harness.audios) {
    assert.equal(audio.playCalls, 0, 'import must never call play()');
  }
});

/* =========================================================================
 * Drag & drop
 * ====================================================================== */

test('drag & drop: dropping files on the page imports them', () => {
  const harness = createSandbox();
  const drop = dropFiles(harness, [makeFile('dropped.mp3', 'audio/mpeg')]);

  assert.equal(drop.defaultPrevented, true, 'the browser default (opening the file) must be prevented');
  assert.equal(rows(harness).length, 1);
  assert.deepEqual(rowTitles(harness), ['dropped']);
});

test('drag & drop: dragenter/leave toggle the drop hint class', () => {
  const harness = createSandbox();
  const transfer = { types: ['Files'], files: [] };

  harness.doc.dispatchEvent({ type: 'dragenter', dataTransfer: transfer });
  assert.equal(harness.doc.documentElement.classList.contains('is-dragging-files'), true);

  harness.doc.dispatchEvent({ type: 'dragleave', dataTransfer: transfer });
  assert.equal(harness.doc.documentElement.classList.contains('is-dragging-files'), false);
});

test('drag & drop: internal drags (no Files type) are ignored', () => {
  const harness = createSandbox();
  const transfer = { types: ['text/plain'], files: [makeFile('row.mp3', 'audio/mpeg')] };

  const over = { type: 'dragover', dataTransfer: transfer };
  harness.doc.dispatchEvent(over);
  const drop = { type: 'drop', dataTransfer: transfer };
  harness.doc.dispatchEvent(drop);

  assert.equal(over.defaultPrevented, false);
  assert.equal(drop.defaultPrevented, false);
  assert.equal(rows(harness).length, 0);
});

/* =========================================================================
 * Duration probing
 * ====================================================================== */

test('probe: uses a detached metadata-only Audio element per track', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);

  assert.equal(harness.audios.length, 1, 'the probe still renders synchronously');
  const probe = harness.audios[0];
  assert.equal(probe.preload, 'metadata');
  assert.equal(probe.src, harness.app.state.tracks[0].url);
  assert.equal(probe.playCalls, 0);
  assert.equal(harness.pendingTimers().length, 1, 'a timeout guards the probe');
});

test('probe: metadata fills the duration in place without re-rendering', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg'), makeFile('b.mp3', 'audio/mpeg')]);
  const [first, second] = harness.audios;
  const rowBefore = rows(harness)[0];

  first.duration = 215.4;
  first.emit('loadedmetadata');

  assert.equal(harness.app.state.tracks[0].duration, 215.4);
  assert.deepEqual(rowDurations(harness), ['3:35', '--:--']);
  assert.equal(rows(harness)[0], rowBefore, 'the row element is reused, not re-rendered');
  assert.equal(first.srcRemoved, true, 'the probe element releases its source');
  assert.equal(first.listenerCount('loadedmetadata'), 0);
  assert.equal(harness.pendingTimers().length, 1, 'the finished probe cleared its timeout');

  second.duration = 61;
  second.emit('loadedmetadata');
  assert.deepEqual(rowDurations(harness), ['3:35', '1:01']);
  assert.equal(harness.pendingTimers().length, 0);
});

test('probe: an error leaves the duration unknown and frees the slot', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);

  harness.audios[0].emit('error');

  assert.equal(harness.app.state.tracks[0].duration, 0);
  assert.deepEqual(rowDurations(harness), ['--:--']);
  assert.equal(harness.pendingTimers().length, 0);
  assert.deepEqual(harness.consoleErrors, []);
});

test('probe: non-finite durations are treated as unknown', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('stream.mp3', 'audio/mpeg')]);

  harness.audios[0].duration = Infinity;
  harness.audios[0].emit('loadedmetadata');

  assert.equal(harness.app.state.tracks[0].duration, 0);
  assert.deepEqual(rowDurations(harness), ['--:--']);
});

test('probe: at most three probes run at once and the queue drains', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('a.mp3', 'audio/mpeg'),
    makeFile('b.mp3', 'audio/mpeg'),
    makeFile('c.mp3', 'audio/mpeg'),
    makeFile('d.mp3', 'audio/mpeg')
  ]);

  assert.equal(harness.audios.length, 3, 'concurrency is capped');
  assert.equal(harness.pendingTimers().length, 3);

  harness.audios[0].duration = 100;
  harness.audios[0].emit('loadedmetadata');

  assert.equal(harness.audios.length, 4, 'the queued track starts probing');
  assert.equal(harness.audios[3].src, harness.app.state.tracks[3].url);

  const [pending] = harness.pendingTimers();
  pending.fn(); // simulate the short timeout expiring
  assert.equal(harness.app.state.tracks[0].duration, 100, 'a timeout must not overwrite a known duration');
  assert.deepEqual(rowDurations(harness), ['1:40', '--:--', '--:--', '--:--']);
});

test('probe: the timeout gives up quietly and does not block later imports', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg'), makeFile('b.mp3', 'audio/mpeg')]);

  const timers = harness.pendingTimers();
  assert.equal(timers.length, 2);
  timers[0].fn();

  assert.equal(harness.app.state.tracks[0].duration, 0);
  assert.deepEqual(rowDurations(harness), ['--:--', '--:--']);
});

/* =========================================================================
 * The documented internal API
 * ====================================================================== */

test('api: MusicPlayerApp exposes the shared state and import entry point', () => {
  const harness = createSandbox();
  const added = harness.app.importFiles([makeFile('x.mp3', 'audio/mpeg')]);

  assert.equal(added, 1);
  assert.equal(harness.app.state.tracks.length, 1);
  assert.equal(harness.app.refs.playlist, harness.byId('playlist'));
  assert.equal(typeof harness.app.renderPlaylist, 'function');
  assert.equal(typeof harness.app.setStatus, 'function');
});

test('api: importFiles takes a single File and ignores empty input silently', () => {
  const harness = createSandbox();
  harness.app.setStatus('searching', false);

  assert.equal(harness.app.importFiles(makeFile('solo.mp3', 'audio/mpeg')), 1);
  assert.equal(harness.app.importFiles(null), 0);
  assert.equal(harness.app.importFiles([]), 0);
  assert.equal(rows(harness).length, 1);
  assert.equal(harness.byId('status').textContent, 'Added 1 track');
});

test('drop: a dropped folder (no readable files) explains itself', () => {
  const harness = createSandbox();
  dropFiles(harness, []);

  assert.equal(rows(harness).length, 0);
  assert.match(harness.byId('status').textContent, /No supported audio files found/);
});

/* =========================================================================
 * Shuffle and repeat (T5)
 * ====================================================================== */

/** A shuffled order is a permutation of the current track positions. */
function isPermutationOfPositions(order, length) {
  if (!Array.isArray(order) || order.length !== length) {
    return false;
  }
  const seen = new Set(order);
  if (seen.size !== length) {
    return false;
  }
  return Array.from(order).every(
    (value) => Number.isInteger(value) && value >= 0 && value < length
  );
}

function shuffledOrderOf(harness) {
  return Array.from(harness.app.state.shuffledOrder);
}

function importTracks(harness, names) {
  selectFiles(harness, names.map((name) => makeFile(name, 'audio/mpeg')));
  return harness.app.state.tracks;
}

test('shuffle: the toggle builds the order, exposes it and clears it again', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  const button = harness.byId('shuffle');

  assert.equal(harness.app.state.shuffle, false);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(shuffledOrderOf(harness), [], 'no order while shuffle is off');

  clickById(harness, 'shuffle');

  assert.equal(harness.app.state.shuffle, true);
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.equal(button.getAttribute('aria-label'), 'Shuffle on');
  assert.equal(button.classList.contains('is-active'), true);
  assert.match(harness.byId('status').textContent, /Shuffle on/);
  assert.ok(isPermutationOfPositions(harness.app.state.shuffledOrder, 3));

  clickById(harness, 'shuffle');

  assert.equal(harness.app.state.shuffle, false);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(button.getAttribute('aria-label'), 'Shuffle off');
  assert.equal(button.classList.contains('is-active'), false);
  assert.deepEqual(shuffledOrderOf(harness), [], 'the order is dropped with shuffle off');
});

test('shuffle: an empty library keeps the flag but no order', () => {
  const harness = createSandbox();

  harness.app.setShuffle(true, { silent: true });

  assert.equal(harness.app.state.shuffle, true);
  assert.deepEqual(shuffledOrderOf(harness), []);

  importTracks(harness, ['a.mp3', 'b.mp3']);

  assert.ok(isPermutationOfPositions(harness.app.state.shuffledOrder, 2),
    'importing fills the order that the restore left empty');
});

test('shuffle: next follows the shuffled order and keeps the row highlight in step', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3']);
  harness.app.setShuffle(true, { silent: true });
  harness.app.state.shuffledOrder = [2, 0, 3, 1]; // deterministic for this test

  clickRow(harness, 2);
  const audio = primaryAudio(harness);

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(audio.src, tracks[0].url);
  assert.equal(rows(harness)[0].classList.contains('is-current'), true);
  assert.equal(rows(harness)[2].classList.contains('is-current'), false);
  assert.equal(harness.byId('now-title').textContent, 'a');

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 3);
  assert.equal(audio.src, tracks[3].url);

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(audio.src, tracks[1].url);

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 1, 'the shuffled run ends there');
  assert.match(harness.byId('status').textContent, /End of playlist/);
});

test('shuffle: prev walks the shuffled order backwards', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3']);
  harness.app.setShuffle(true, { silent: true });
  harness.app.state.shuffledOrder = [2, 0, 3, 1];

  clickRow(harness, 0);
  clickById(harness, 'prev');

  assert.equal(harness.app.state.currentIndex, 2, 'the position before 0 in the run');
  assert.equal(primaryAudio(harness).src, tracks[2].url);
});

test('shuffle: the order is rebuilt when the library changes', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  harness.app.setShuffle(true, { silent: true });
  assert.ok(isPermutationOfPositions(harness.app.state.shuffledOrder, 3));

  // Importing more tracks must never leave the order shorter than the library.
  selectFiles(harness, [makeFile('d.mp3', 'audio/mpeg'), makeFile('e.mp3', 'audio/mpeg')]);
  assert.ok(isPermutationOfPositions(harness.app.state.shuffledOrder, 5));

  // A removal plus the renumbering T11 will do keeps it valid as well.
  harness.app.state.tracks.pop();
  harness.app.renumberOrders();
  harness.app.rebuildShuffledOrder();
  assert.ok(isPermutationOfPositions(harness.app.state.shuffledOrder, 4));

  // Even without the explicit rebuild, resolve-time sanitization repairs it.
  harness.app.state.tracks.length = 2;
  assert.ok(isPermutationOfPositions(harness.app.shuffledOrderForUse(), 2));
  assert.ok(isPermutationOfPositions(harness.app.state.shuffledOrder, 2),
    'the repaired order is stored back');
});

test('shuffle: stale indices are discarded before they can be played', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3']);
  harness.app.setShuffle(true, { silent: true });

  harness.app.state.shuffledOrder = [9, 4, -1, 1.5, 3];

  const order = Array.from(harness.app.shuffledOrderForUse());
  assert.equal(order.length, 4, 'every track appears exactly once');
  assert.ok(isPermutationOfPositions(order, 4));
  assert.ok(order.includes(3), 'the one survivable index keeps its place');
  assert.deepEqual(
    Array.from(harness.app.sanitizeShuffledOrder([3, 3, 0, 8], 4)),
    [3, 0],
    'duplicates are dropped too'
  );

  clickRow(harness, 0);
  for (let step = 0; step < 6; step += 1) {
    clickById(harness, 'next');
    const index = harness.app.state.currentIndex;
    assert.ok(index >= 0 && index < tracks.length, `index ${index} must be playable`);
  }
});

test('shuffle: a stale order is repaired rather than trusted as sequential playback', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  harness.app.setShuffle(true, { silent: true });

  harness.app.state.shuffledOrder = [7]; // everything points outside the library

  assert.ok(isPermutationOfPositions(harness.app.shuffledOrderForUse(), 2));
});

test('repeat: the button cycles off -> all -> one -> off with labels', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  const button = harness.byId('repeat');

  assert.equal(harness.app.state.repeatMode, 'off');
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(button.getAttribute('aria-label'), 'Repeat off');
  assert.equal(button.getAttribute('data-repeat-mode'), 'off');
  assert.equal(button.classList.contains('is-active'), false);

  clickById(harness, 'repeat');
  assert.equal(harness.app.state.repeatMode, 'all');
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.equal(button.getAttribute('aria-label'), 'Repeat all');
  assert.equal(button.getAttribute('data-repeat-mode'), 'all');
  assert.equal(button.classList.contains('is-active'), true);
  assert.equal(button.classList.contains('is-repeat-one'), false);
  assert.match(harness.byId('status').textContent, /Repeat all/);

  clickById(harness, 'repeat');
  assert.equal(harness.app.state.repeatMode, 'one');
  assert.equal(button.getAttribute('aria-pressed'), 'true');
  assert.equal(button.getAttribute('aria-label'), 'Repeat one');
  assert.equal(button.getAttribute('data-repeat-mode'), 'one');
  assert.equal(button.classList.contains('is-active'), true);
  assert.equal(button.classList.contains('is-repeat-one'), true);

  clickById(harness, 'repeat');
  assert.equal(harness.app.state.repeatMode, 'off');
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(button.classList.contains('is-active'), false);
  assert.equal(button.classList.contains('is-repeat-one'), false);
});

test('repeat-all wraps on a natural end, repeat-off stops', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 1);
  const audio = primaryAudio(harness);

  audio.paused = true;
  audio.ended = true;
  audio.emit('ended');
  assert.equal(harness.app.state.currentIndex, 1, 'repeat off: the last track stops');
  assert.match(harness.byId('status').textContent, /End of playlist/);

  harness.app.setRepeatMode('all', { silent: true });
  audio.ended = true;
  audio.emit('ended');
  assert.equal(harness.app.state.currentIndex, 0, 'repeat all wraps to the head');
  assert.equal(audio.src, tracks[0].url);
  assert.equal(rows(harness)[0].classList.contains('is-current'), true);
  assert.equal(harness.byId('now-title').textContent, 'a');
});

test('repeat-all wraps on a manual next too', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  harness.app.setRepeatMode('all', { silent: true });
  clickRow(harness, 2);

  clickById(harness, 'next');

  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(primaryAudio(harness).src, tracks[0].url);
});

test('repeat-one restarts the current track on a natural end', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  const url = audio.src;
  harness.app.setRepeatMode('one', { silent: true });

  audio.paused = true;
  audio.ended = true;
  audio.emit('ended');

  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(audio.src, url, 'the same track is loaded again');
  assert.equal(audio.playCalls, 2, 'and restarted from the top');
  assert.equal(harness.app.state.isPlaying, true);
  assert.equal(harness.byId('now-title').textContent, 'a');

  // A restart is not a track change, so history does not fill up with it.
  audio.ended = true;
  audio.emit('ended');
  assert.deepEqual(Array.from(harness.app.state.history), [tracks[0].id]);
});

test('repeat-one never replays the track on manual next or prev', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  harness.app.setRepeatMode('one', { silent: true });
  clickRow(harness, 1);
  const audio = primaryAudio(harness);

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 2, 'next still moves forward');
  assert.equal(audio.src, tracks[2].url);

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 0, 'and repeat being on still wraps');
  assert.equal(audio.src, tracks[0].url);

  clickById(harness, 'prev');
  assert.equal(harness.app.state.currentIndex, 2, 'prev moves back, never replays');
  assert.equal(audio.src, tracks[2].url);
});

test('repeat-one with a single track replays it on end and on manual next', () => {
  const harness = createSandbox();
  importTracks(harness, ['only.mp3']);
  harness.app.setRepeatMode('one', { silent: true });
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  audio.paused = true;
  audio.ended = true;
  audio.emit('ended');
  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(audio.playCalls, 2);

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(harness.app.state.isPlaying, true);
});

/* =========================================================================
 * Play queue and history (T5 wires the transport; T12 renders them)
 * ====================================================================== */

test('queue: a natural end plays "up next" before the playlist order', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  assert.equal(harness.app.enqueueUpNext(tracks[2].id), true);
  assert.equal(harness.app.enqueueUpNext(tracks[2].id), false, 'no duplicates');
  assert.deepEqual(Array.from(harness.app.state.upNext), [tracks[2].id]);

  audio.paused = true;
  audio.ended = true;
  audio.emit('ended');

  assert.equal(harness.app.state.currentIndex, 2, 'the queued track wins over b');
  assert.equal(audio.src, tracks[2].url);
  assert.deepEqual(Array.from(harness.app.state.upNext), [], 'the queue is drained');
  assert.deepEqual(Array.from(harness.app.state.history), [tracks[0].id]);
  assert.equal(rows(harness)[2].classList.contains('is-current'), true);
  assert.equal(harness.byId('now-title').textContent, 'c');
  assert.equal(harness.byId('play-pause').classList.contains('is-playing'), true);
});

test('queue: manual next drains "up next" first as well', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  harness.app.enqueueUpNext(tracks[2].id);

  clickById(harness, 'next');

  assert.equal(harness.app.state.currentIndex, 2);
  assert.deepEqual(Array.from(harness.app.state.upNext), []);
  assert.deepEqual(Array.from(harness.app.state.history), [tracks[0].id]);
});

test('queue: entries drain in order and stale ids are skipped', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  harness.app.state.upNext = ['deleted-track', tracks[2].id, tracks[1].id];
  audio.ended = true;
  audio.paused = true;
  audio.emit('ended');

  assert.equal(harness.app.state.currentIndex, 2, 'the removed id is dropped, not played');
  assert.deepEqual(Array.from(harness.app.state.upNext), [tracks[1].id]);

  audio.ended = true;
  audio.emit('ended');
  assert.equal(harness.app.state.currentIndex, 1);
  assert.deepEqual(Array.from(harness.app.state.upNext), []);
});

test('queue: manual prev goes back through history before the playlist order', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  clickById(harness, 'next'); // a -> b
  assert.equal(harness.app.state.currentIndex, 1);
  assert.deepEqual(Array.from(harness.app.state.history), [tracks[0].id]);

  clickById(harness, 'next'); // b -> c
  assert.deepEqual(Array.from(harness.app.state.history), [tracks[1].id, tracks[0].id]);

  clickById(harness, 'prev');
  assert.equal(harness.app.state.currentIndex, 1, 'history wins over "the row before c"');
  assert.equal(audio.src, tracks[1].url);
  assert.deepEqual(Array.from(harness.app.state.history), [tracks[0].id]);

  clickById(harness, 'prev');
  assert.equal(harness.app.state.currentIndex, 0);
  assert.deepEqual(Array.from(harness.app.state.history), []);

  clickById(harness, 'prev');
  assert.equal(harness.app.state.currentIndex, 0, 'the history is empty and nothing is before a');
  assert.match(harness.byId('status').textContent, /Start of playlist/);
});

test('queue: prev returns to the track a queued jump came from', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  harness.app.enqueueUpNext(tracks[2].id);
  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 2);

  clickById(harness, 'prev');

  assert.equal(harness.app.state.currentIndex, 0, 'not b — the track we jumped from');
  assert.equal(primaryAudio(harness).src, tracks[0].url);
});

test('queue: history skips removed tracks and ignores empty ids', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 1);

  harness.app.state.history = ['gone', tracks[0].id];
  clickById(harness, 'prev');

  assert.equal(harness.app.state.currentIndex, 0);
  assert.deepEqual(Array.from(harness.app.state.history), []);
  assert.equal(harness.app.recordPlayedTrack(''), harness.app.state.history);
});

test('queue: history is newest first and capped at HISTORY_LIMIT', () => {
  const harness = createSandbox();

  for (let i = 0; i < 60; i += 1) {
    harness.app.recordPlayedTrack('id-' + i);
  }

  const history = Array.from(harness.app.state.history);
  assert.equal(history.length, core.HISTORY_LIMIT);
  assert.equal(history[0], 'id-59');
  assert.equal(history[history.length - 1], 'id-10');

  harness.app.recordPlayedTrack('id-59');
  assert.equal(harness.app.state.history[0], 'id-59', 'the top entry is not duplicated');
  assert.equal(harness.app.state.history.length, core.HISTORY_LIMIT);
});

test('queue: an ended track on an empty library does nothing', () => {
  const harness = createSandbox();
  harness.app.advanceToNext('ended');

  assert.equal(harness.audios.length, 0);
  assert.match(harness.byId('status').textContent, /Nothing to play yet/);
});

test('queue: manual next with nothing selected starts at the head', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3']);

  clickById(harness, 'next');

  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(primaryAudio(harness).src, tracks[0].url);
  assert.deepEqual(Array.from(harness.app.state.history), [], 'nothing was left behind');
});

/* =========================================================================
 * Static contract for shuffle/repeat/queue wiring
 * ====================================================================== */

test('js/app.js routes the transport through the queue and history helpers', () => {
  assert.match(appSource, /core\.buildShuffledOrder\(/, 'shuffledOrder is built by the core helper');
  assert.match(appSource, /core\.recordHistory\(/, 'history goes through recordHistory');
  assert.match(appSource, /core\.dequeueTrack\(/, 'the queue is drained with dequeueTrack');
  assert.match(appSource, /core\.popHistory\(/, 'prev pops history');
  assert.match(appSource, /core\.enqueueTrack\(/, 'play-next feeds upNext with enqueueTrack');
  assert.match(appSource, /function advanceToNext\(source\)/, 'one resolution path for ended/manual next');
  assert.match(appSource, /allowRepeatOne: manual !== true/, 'manual next never applies repeat-one');
  assert.match(appSource, /var REPEAT_CYCLE = \['off', 'all', 'one'\]/, 'off -> all -> one -> off');
  assert.match(appSource, /function sanitizeShuffledOrder\(/, 'stale indices are discarded');
  assert.match(appSource, /byId\('shuffle'\)/);
  assert.match(appSource, /byId\('repeat'\)/);
  assert.ok(!/type\s*=\s*['"]?module/i.test(appSource));
});

/* =========================================================================
 * Settings persistence (localStorage, core.SETTINGS_KEY)
 * ====================================================================== */

test('settings: a first boot uses the defaults and writes nothing', () => {
  const harness = createSandbox();

  assert.equal(harness.app.state.volume, 1);
  assert.equal(harness.app.state.muted, false);
  assert.equal(harness.app.state.shuffle, false);
  assert.equal(harness.app.state.repeatMode, 'off');
  assert.equal(harness.app.isSettingsLoaded(), true, 'the restore ran at boot');
  assert.equal(harness.storage.setItemCalls, 0, 'booting must not write defaults back');
  assert.equal(harness.storage.data.size, 0);
  assert.equal(harness.byId('status').textContent, '', 'restoring is silent');
  assert.deepEqual(
    Object.assign({}, harness.app.currentSettings()),
    { volume: 1, muted: false, shuffle: false, repeatMode: 'off' }
  );
});

test('settings: stored volume, mute, shuffle and repeat are restored at boot', () => {
  const harness = createSandbox({
    settings: { volume: 0.42, muted: true, shuffle: true, repeatMode: 'one' }
  });

  assert.deepEqual(
    Object.assign({}, harness.app.currentSettings()),
    { volume: 0.42, muted: true, shuffle: true, repeatMode: 'one' }
  );

  assert.equal(harness.byId('volume').value, '0.42');
  assert.equal(harness.byId('mute').classList.contains('is-muted'), true);
  assert.equal(harness.byId('mute').getAttribute('aria-pressed'), 'true');
  assert.equal(harness.byId('mute').getAttribute('aria-label'), 'Unmute');
  assert.equal(harness.byId('shuffle').classList.contains('is-active'), true);
  assert.equal(harness.byId('shuffle').getAttribute('aria-pressed'), 'true');
  assert.equal(harness.byId('repeat').getAttribute('data-repeat-mode'), 'one');
  assert.equal(harness.byId('repeat').getAttribute('aria-label'), 'Repeat one');
  assert.equal(harness.byId('repeat').classList.contains('is-repeat-one'), true);

  assert.equal(harness.byId('status').textContent, '', 'a restore is silent');
  assert.equal(harness.app.state.shuffledOrder.length, 0, 'an empty library has no order yet');
  assert.equal(harness.audios.length, 0, 'nothing is created and nothing plays on boot');
  assert.equal(harness.storage.setItemCalls, 0, 'reading never rewrites the values');

  // The restored volume/mute reach the element as soon as it is created.
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  assert.equal(audio.volume, 0.42);
  assert.equal(audio.muted, true);

  // ... and a restored shuffle flag fills the order on the first import.
  assert.ok(isPermutationOfPositions(shuffledOrderOf(harness), 1));
});

test('settings: a restored shuffle flag survives an empty library and fills on import', () => {
  const harness = createSandbox({ settings: { shuffle: true } });

  assert.equal(harness.app.state.shuffle, true);
  assert.deepEqual(shuffledOrderOf(harness), []);

  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);

  assert.ok(isPermutationOfPositions(shuffledOrderOf(harness), 3));
});

test('settings: every change is written back through serializeSettings', () => {
  const harness = createSandbox();

  clickById(harness, 'shuffle'); // on
  clickById(harness, 'repeat'); // all
  clickById(harness, 'mute'); // muted
  setSlider(harness, 'volume', 0.3); // volume > 0 clears mute

  const raw = harness.storage.data.get(core.SETTINGS_KEY);
  assert.ok(raw, 'the settings key is written');

  const stored = JSON.parse(raw);
  assert.deepEqual(stored, { volume: 0.3, muted: false, shuffle: true, repeatMode: 'all' });
  assert.equal(raw, core.serializeSettings(stored), 'the payload is the helper\u2019s format');
  assert.deepEqual(core.parseSettings(raw), stored, 'it parses back to the same values');
  assert.ok(harness.storage.setItemCalls >= 4, 'every control wrote its own change');
});

test('settings: a reload restores exactly what was written (round trip)', () => {
  const first = createSandbox();

  clickById(first, 'repeat'); // all
  clickById(first, 'repeat'); // one
  clickById(first, 'shuffle'); // on
  setSlider(first, 'volume', 0.65);
  clickById(first, 'mute'); // muted

  const raw = first.storage.data.get(core.SETTINGS_KEY);
  const expected = { volume: 0.65, muted: true, shuffle: true, repeatMode: 'one' };
  assert.deepEqual(JSON.parse(raw), expected);

  const second = createSandbox({ settings: raw });

  assert.deepEqual(Object.assign({}, second.app.currentSettings()), expected);
  assert.equal(second.app.state.volume, 0.65);
  assert.equal(second.app.state.muted, true);
  assert.equal(second.app.state.shuffle, true);
  assert.equal(second.app.state.repeatMode, 'one');
  assert.equal(second.byId('volume').value, '0.65');
});

test('settings: corrupt or partial stored JSON falls back field by field', () => {
  const broken = createSandbox({ settings: '{not json' });
  assert.deepEqual(
    Object.assign({}, broken.app.currentSettings()),
    { volume: 1, muted: false, shuffle: false, repeatMode: 'off' }
  );
  assert.deepEqual(broken.consoleErrors, []);

  const partial = createSandbox({ settings: '{"volume":"loud","repeatMode":"boss"}' });
  assert.deepEqual(
    Object.assign({}, partial.app.currentSettings()),
    { volume: 1, muted: false, shuffle: false, repeatMode: 'off' }
  );

  const clamped = createSandbox({ settings: { volume: 4, muted: 'yes' } });
  assert.equal(clamped.app.state.volume, 1, 'volume is clamped by parseSettings');
  assert.equal(clamped.app.state.muted, false, 'only a real boolean mutes');
});

test('settings: a missing or throwing localStorage never breaks the player', () => {
  const missing = createSandbox({ storage: 'none' });
  assert.equal(missing.storage, null);
  assert.equal(missing.app.state.volume, 1);
  setSlider(missing, 'volume', 0.5);
  clickById(missing, 'shuffle');
  assert.equal(missing.app.state.volume, 0.5);
  assert.equal(missing.app.state.shuffle, true);
  assert.equal(missing.app.saveSettings(), false, 'nothing to save into');
  assert.deepEqual(missing.consoleErrors, []);

  const blocked = createSandbox({ storage: 'throws' });
  assert.equal(blocked.app.state.volume, 1, 'an unreadable store falls back to the defaults');
  clickById(blocked, 'shuffle');
  clickById(blocked, 'mute');
  setSlider(blocked, 'volume', 0.2);
  assert.equal(blocked.app.state.shuffle, true, 'the session still works');
  assert.equal(blocked.app.state.muted, false);
  assert.equal(blocked.app.state.volume, 0.2);
  assert.equal(blocked.app.saveSettings(), false);
  assert.deepEqual(blocked.consoleErrors, []);
  assert.match(blocked.byId('status').textContent, /Shuffle on/);
});

test('settings: applySettings/restoreSettings round-trip through the helpers', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  const before = harness.byId('status').textContent;

  harness.app.applySettings({ volume: 0.1, muted: true, shuffle: true, repeatMode: 'all' });

  assert.deepEqual(
    Object.assign({}, harness.app.currentSettings()),
    { volume: 0.1, muted: true, shuffle: true, repeatMode: 'all' }
  );
  assert.ok(isPermutationOfPositions(shuffledOrderOf(harness), 2));
  assert.equal(harness.byId('status').textContent, before, 'applySettings is silent');

  // restoreSettings() re-reads whatever is stored and re-applies it.
  harness.storage.data.set(core.SETTINGS_KEY, '{bad json');
  harness.app.restoreSettings();
  assert.deepEqual(
    Object.assign({}, harness.app.currentSettings()),
    { volume: 1, muted: false, shuffle: false, repeatMode: 'off' }
  );
  assert.deepEqual(shuffledOrderOf(harness), [], 'shuffle off clears the order');
});

test('settings: clearStoredSettings removes the key and falls back to the defaults', () => {
  const harness = createSandbox({
    settings: { volume: 0.3, muted: true, shuffle: true, repeatMode: 'one' }
  });
  importTracks(harness, ['a.mp3', 'b.mp3']);
  assert.ok(isPermutationOfPositions(shuffledOrderOf(harness), 2));
  const status = harness.byId('status').textContent;

  harness.app.clearStoredSettings();

  assert.equal(harness.storage.data.has(core.SETTINGS_KEY), false, 'the settings key is removed');
  assert.deepEqual(
    Object.assign({}, harness.app.currentSettings()),
    { volume: 1, muted: false, shuffle: false, repeatMode: 'off' }
  );
  assert.equal(harness.byId('volume').value, '1');
  assert.equal(harness.byId('shuffle').classList.contains('is-active'), false);
  assert.equal(harness.byId('repeat').getAttribute('data-repeat-mode'), 'off');
  assert.deepEqual(shuffledOrderOf(harness), []);
  assert.equal(harness.byId('status').textContent, status, 'clearing is silent');
  assert.equal(harness.storage.setItemCalls, 0, 'the defaults are not written back');

  // The next change persists again: the session keeps working after a reset.
  setSlider(harness, 'volume', 0.4);
  assert.equal(JSON.parse(harness.storage.data.get(core.SETTINGS_KEY)).volume, 0.4);
});

/* =========================================================================
 * Media Session
 * ====================================================================== */

test('media session: play/pause/previous/next handlers are registered', () => {
  const harness = createSandbox({ mediaSession: true });
  const session = harness.mediaSession;

  for (const action of ['play', 'pause', 'previoustrack', 'nexttrack']) {
    assert.equal(session.has(action), true, action + ' handler should be registered');
  }
  assert.equal(session.metadata, null, 'nothing playing yet');
  assert.equal(session.playbackState, 'none');

  const tracks = importTracks(harness, ['a.mp3', 'b.mp3']);

  session.invoke('play');
  assert.equal(harness.app.state.currentIndex, 0, 'play with nothing selected starts at the top');
  assert.equal(primaryAudio(harness).src, tracks[0].url);
  assert.equal(harness.app.state.isPlaying, true);
  assert.equal(session.playbackState, 'playing');

  session.invoke('pause');
  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(primaryAudio(harness).paused, true);
  assert.equal(session.playbackState, 'paused');

  session.invoke('play');
  assert.equal(harness.app.state.isPlaying, true);
  assert.equal(harness.app.state.currentIndex, 0, 'play resumes instead of restarting');

  session.invoke('nexttrack');
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(primaryAudio(harness).src, tracks[1].url);

  session.invoke('previoustrack');
  assert.equal(harness.app.state.currentIndex, 0, 'previous is history-aware');
  assert.equal(primaryAudio(harness).src, tracks[0].url);
});

test('media session: metadata follows the current track', () => {
  const harness = createSandbox({ mediaSession: true });
  selectFiles(harness, [makeFile('01 - Daft Punk - One More Time.mp3', 'audio/mpeg')]);

  clickRow(harness, 0);

  const metadata = harness.mediaSession.metadata;
  assert.ok(metadata, 'metadata is set for the playing track');
  assert.equal(metadata.title, 'One More Time');
  assert.equal(metadata.artist, 'Daft Punk');
  assert.equal(metadata.album, '', 'v1 has no album tags');
  assert.equal(harness.mediaSession.playbackState, 'playing');

  clickById(harness, 'play-pause');
  assert.equal(harness.mediaSession.playbackState, 'paused');

  clickById(harness, 'next'); // nothing after: still the same track
  assert.equal(harness.mediaSession.metadata.title, 'One More Time');
});

test('media session: artwork is forwarded once a cover exists', () => {
  const harness = createSandbox({ mediaSession: true });
  selectFiles(harness, [makeFile('01 - Daft Punk - One More Time.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);

  assert.deepEqual(harness.mediaSession.metadata.artwork, [], 'no cover yet');

  // T10 fills coverUrl and re-publishes the metadata through this hook.
  harness.app.state.tracks[0].coverUrl = 'blob:cover-1';
  harness.app.updateMediaSessionMetadata(harness.app.state.tracks[0]);

  const artwork = Array.from(harness.mediaSession.metadata.artwork).map((entry) => ({
    src: entry.src,
    sizes: entry.sizes
  }));
  assert.deepEqual(artwork, [{ src: 'blob:cover-1', sizes: '512x512' }]);
  assert.equal(harness.mediaSession.metadata.title, 'One More Time');
  assert.deepEqual(harness.consoleErrors, []);
});

test('media session: an action the browser refuses is skipped, not fatal', () => {
  const harness = createSandbox({ mediaSession: true, rejectActions: ['previoustrack'] });

  assert.equal(harness.mediaSession.has('previoustrack'), false, 'the refused action is skipped');
  for (const action of ['play', 'pause', 'nexttrack']) {
    assert.equal(harness.mediaSession.has(action), true);
  }
  assert.deepEqual(harness.consoleErrors, []);
  assert.ok(harness.app.initMediaSession() > 0, 'init reports the installed handlers');
});

test('media session: a browser without the API keeps working', () => {
  const harness = createSandbox();
  assert.equal(harness.mediaSession, null);

  assert.equal(harness.app.initMediaSession(), 0);
  harness.app.updateMediaSessionMetadata({ title: 'x', artist: 'y' }); // no throw
  harness.app.updateMediaSessionPlaybackState(); // no throw
  assert.deepEqual(harness.consoleErrors, []);

  const tracks = importTracks(harness, ['a.mp3']);
  clickRow(harness, 0);
  assert.equal(primaryAudio(harness).src, tracks[0].url, 'playback is unaffected');
});

/* =========================================================================
 * Keyboard shortcuts
 * ====================================================================== */

test('keyboard: Space toggles play/pause and swallows the page scroll', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);

  const start = pressKey(harness, ' ');
  assert.equal(start.defaultPrevented, true);
  assert.equal(harness.app.state.currentIndex, 0, 'space starts from the top');
  assert.equal(harness.app.state.isPlaying, true);

  const pause = pressKey(harness, ' ');
  assert.equal(pause.defaultPrevented, true);
  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(primaryAudio(harness).paused, true);

  pressKey(harness, 'Spacebar'); // legacy key name
  assert.equal(harness.app.state.isPlaying, true);
});

test('keyboard: ArrowLeft/ArrowRight seek by five seconds and clamp', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  audio.duration = 100;
  audio.emit('loadedmetadata');
  audio.currentTime = 30;

  const forward = pressKey(harness, 'ArrowRight');
  assert.equal(forward.defaultPrevented, true);
  assert.equal(audio.currentTime, 35);
  assert.equal(harness.byId('current-time').textContent, '0:35');
  assert.equal(harness.byId('seek').value, '35');

  pressKey(harness, 'ArrowLeft');
  assert.equal(audio.currentTime, 30);

  audio.currentTime = 2;
  pressKey(harness, 'ArrowLeft');
  assert.equal(audio.currentTime, 0, 'never goes negative');

  audio.currentTime = 98;
  pressKey(harness, 'ArrowRight');
  assert.equal(audio.currentTime, 100, 'never past the duration');
});

test('keyboard: seeking without an element or a duration is a safe no-op', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3']);

  pressKey(harness, 'ArrowRight');
  assert.equal(primaryAudio(harness), null, 'no primary element is created by a seek key');

  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  pressKey(harness, 'ArrowRight'); // duration still unknown
  assert.equal(audio.currentTime, 0);
  assert.equal(harness.app.seekBy(5), false);
  assert.equal(harness.app.seekBy(-5), false);
});

test('keyboard: ArrowUp/ArrowDown nudge the volume, unmute and persist', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3']);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  setSlider(harness, 'volume', 0.5);

  pressKey(harness, 'ArrowUp');
  assert.equal(harness.app.state.volume, 0.55);
  assert.equal(audio.volume, 0.55);
  assert.equal(harness.byId('volume').value, '0.55');

  pressKey(harness, 'ArrowDown');
  assert.equal(harness.app.state.volume, 0.5);
  assert.equal(audio.volume, 0.5);

  clickById(harness, 'mute');
  assert.equal(audio.muted, true);
  pressKey(harness, 'ArrowUp');
  assert.equal(harness.app.state.muted, false, 'a volume key unmutes');
  assert.equal(audio.muted, false);

  setSlider(harness, 'volume', 1);
  pressKey(harness, 'ArrowUp');
  assert.equal(harness.app.state.volume, 1, 'clamped at 1');
  assert.equal(harness.byId('volume').value, '1');

  setSlider(harness, 'volume', 0);
  pressKey(harness, 'ArrowDown');
  assert.equal(harness.app.state.volume, 0, 'clamped at 0');

  const stored = JSON.parse(harness.storage.data.get(core.SETTINGS_KEY));
  assert.equal(stored.volume, 0);
});

test('keyboard: M, S and R toggle mute, shuffle and repeat and persist', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3']);

  pressKey(harness, 'm');
  assert.equal(harness.app.state.muted, true);
  assert.equal(harness.byId('mute').getAttribute('aria-pressed'), 'true');
  pressKey(harness, 'm');
  assert.equal(harness.app.state.muted, false);

  pressKey(harness, 's');
  assert.equal(harness.app.state.shuffle, true);
  pressKey(harness, 's');
  assert.equal(harness.app.state.shuffle, false);

  pressKey(harness, 'r');
  assert.equal(harness.app.state.repeatMode, 'all');
  pressKey(harness, 'R');
  assert.equal(harness.app.state.repeatMode, 'one', 'upper case works too');
  pressKey(harness, 'r');
  assert.equal(harness.app.state.repeatMode, 'off');

  const stored = JSON.parse(harness.storage.data.get(core.SETTINGS_KEY));
  assert.deepEqual(stored, { volume: 1, muted: false, shuffle: false, repeatMode: 'off' });
});

test('keyboard: N and P move through the playlist', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);

  pressKey(harness, 'n');
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(primaryAudio(harness).src, tracks[1].url);

  pressKey(harness, 'p');
  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(primaryAudio(harness).src, tracks[0].url);
});

test('keyboard: focused form controls keep their own keys', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  audio.duration = 100;
  audio.emit('loadedmetadata');
  audio.currentTime = 40;
  setSlider(harness, 'volume', 0.4);

  const search = harness.byId('search');
  const seek = harness.byId('seek');
  const volume = harness.byId('volume');
  const playPause = harness.byId('play-pause');
  const textarea = harness.doc.createElement('textarea');
  const select = harness.doc.createElement('select');
  const nested = harness.doc.createElement('svg');
  playPause.appendChild(nested);

  const cases = [
    [search, ' '],
    [search, 'ArrowRight'],
    [search, 's'],
    [seek, 'ArrowRight'],
    [volume, 'ArrowDown'],
    [playPause, ' '],
    [nested, 'm'],
    [textarea, 'r'],
    [select, 'n']
  ];
  for (const [target, key] of cases) {
    const event = pressKey(harness, key, { target });
    assert.equal(event.defaultPrevented, false, `${key} on <${target.localName}> must not be hijacked`);
  }

  assert.equal(harness.app.state.isPlaying, true, 'play state untouched');
  assert.equal(harness.app.state.muted, false);
  assert.equal(harness.app.state.shuffle, false);
  assert.equal(harness.app.state.repeatMode, 'off');
  assert.equal(harness.app.state.volume, 0.4);
  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(audio.currentTime, 40, 'the arrow keys belong to the range input');
});

test('keyboard: chords, auto-repeat and unrelated keys are ignored', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  audio.duration = 100;
  audio.emit('loadedmetadata');
  audio.currentTime = 10;

  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    const event = pressKey(harness, 'ArrowRight', modifiers);
    assert.equal(event.defaultPrevented, false, 'chords belong to the browser');
  }
  assert.equal(audio.currentTime, 10, 'a chorded arrow never seeks');
  assert.equal(harness.app.state.isPlaying, true);

  assert.equal(pressKey(harness, 'x').defaultPrevented, false);
  assert.equal(pressKey(harness, 'Enter').defaultPrevented, false);
  assert.equal(pressKey(harness, 'Escape').defaultPrevented, false);
  assert.equal(harness.app.state.shuffle, false);

  assert.equal(pressKey(harness, 's', { repeat: true }).defaultPrevented, false);
  assert.equal(harness.app.state.shuffle, false, 'a held S must not flip shuffle repeatedly');
  assert.equal(pressKey(harness, 'm', { repeat: true }).defaultPrevented, false);
  assert.equal(harness.app.state.muted, false);

  // Seeking and volume are the actions that may repeat while a key is held.
  const held = pressKey(harness, 'ArrowRight', { repeat: true });
  assert.equal(held.defaultPrevented, true);
  assert.equal(audio.currentTime, 15);
  pressKey(harness, 'ArrowDown', { repeat: true });
  assert.equal(harness.app.state.volume, 0.95);
});

test('keyboard: an unhandled action is reported as not run', () => {
  const harness = createSandbox();

  assert.equal(harness.app.runShortcutAction('no-such-action'), false);
  assert.equal(harness.app.runShortcutAction('next'), false, 'nothing to play yet');
  assert.match(harness.byId('status').textContent, /Nothing to play yet/);
});

/* =========================================================================
 * Static contract for settings/Media Session/keyboard wiring
 * ====================================================================== */

test('js/app.js persists settings, wires Media Session and keyboard shortcuts', () => {
  assert.match(appSource, /core\.SETTINGS_KEY/, 'the documented settings key is used');
  assert.match(appSource, /core\.parseSettings\(/, 'reads go through parseSettings');
  assert.match(appSource, /core\.serializeSettings\(/, 'writes go through serializeSettings');
  assert.match(appSource, /localStorage/, 'settings live in localStorage');
  assert.match(appSource, /function saveSettings\(/);
  assert.ok((appSource.match(/saveSettings\(\);/g) || []).length >= 4,
    'volume, mute, shuffle and repeat all persist their change');

  assert.match(appSource, /navigator\.mediaSession/, 'Media Session is used when available');
  assert.match(appSource, /setActionHandler\(/, 'the transport handlers are registered');
  assert.match(appSource, /new MediaMetadata\(/, 'metadata is set for the current track');
  for (const action of ['play', 'pause', 'previoustrack', 'nexttrack']) {
    assert.match(appSource, new RegExp(action + ':'), 'a ' + action + ' handler exists');
  }

  assert.match(appSource, /core\.mapKeyToAction\(/, 'keydown goes through mapKeyToAction');
  assert.match(appSource, /addEventListener\('keydown', onShortcutKeydown\)/);
  assert.match(appSource, /function isShortcutBlocked\(/, 'focused form controls are not hijacked');
  assert.ok(!/type\s*=\s*['"]?module/i.test(appSource));
});

/* =========================================================================
 * Library persistence (IndexedDB)
 * ====================================================================== */

test('library: boot opens music-player-library v1 and creates the tracks store', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  assert.deepEqual(idb.state.opens, [{ name: core.DB_NAME, version: core.DB_VERSION }]);
  assert.deepEqual(idb.storeNames(), [core.DB_STORE]);
  assert.equal(harness.app.isLibraryStorageAvailable(), true);
  assert.equal(harness.app.isLibraryLoaded(), true);
  assert.equal(rows(harness).length, 0);
  assert.equal(harness.byId('empty-state').hidden, false);
  assert.deepEqual(harness.audios, [], 'restoring never creates an audio element');
  assert.equal(harness.byId('status').textContent, '', 'an empty library says nothing');
});

test('library: a reload restores the saved tracks in their saved order', async () => {
  const idb = createFakeIndexedDb();
  // Seeded out of order on purpose: the saved `order` decides the playlist.
  idb.seed([
    storedTrack({ id: 'c', title: 'Gamma', artist: 'Third', order: 2, duration: 61 }),
    storedTrack({ id: 'a', title: 'Beta', artist: 'Second', order: 1, duration: 122 }),
    storedTrack({ id: 'b', title: 'Alpha', artist: 'First', order: 0, duration: 183 })
  ]);

  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  assert.deepEqual(rowTitles(harness), ['Alpha', 'Beta', 'Gamma']);
  assert.deepEqual(rowArtists(harness), ['First', 'Second', 'Third']);
  assert.deepEqual(rowDurations(harness), ['3:03', '2:02', '1:01']);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.id), ['b', 'a', 'c']);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.order), [0, 1, 2]);
  assert.equal(harness.byId('empty-state').hidden, true);
  assert.match(harness.byId('status').textContent, /Restored 3 tracks/);
  assert.equal(harness.byId('status').classList.contains('is-error'), false);

  // Fresh object URLs, one per stored blob (no URLs survive a reload).
  const tracks = harness.app.state.tracks;
  assert.equal(new Set(harness.objectUrls.map((entry) => entry.url)).size, 3);
  for (const track of tracks) {
    assert.match(track.url, /^blob:test\//);
    assert.equal(track.file, null, 'a restored track has no File, only its blob');
    assert.equal(track.blob.type, 'audio/mpeg');
  }
  assert.equal(harness.audios.length, 0, 'known durations are not re-probed');
  assert.equal(harness.app.state.currentIndex, -1, 'restoring never selects a track');
});

test('library: restored tracks are playable and keep their cover art', async () => {
  const idb = createFakeIndexedDb();
  const cover = fakeBlob(900, 'image/png');
  idb.seed([storedTrack({ id: 'only', title: 'Song', artist: 'Artist', coverBlob: cover })]);

  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  const track = harness.app.state.tracks[0];
  assert.match(track.coverUrl, /^blob:test\//, 'the stored cover gets a fresh URL');
  const coverEntry = harness.objectUrls.find((entry) => entry.value === cover);
  assert.ok(coverEntry, 'the cover blob was turned into an object URL');
  assert.equal(track.coverUrl, coverEntry.url);

  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  assert.ok(audio, 'the primary element is created on demand');
  assert.equal(audio.src, track.url);
  assert.equal(audio.playCalls, 1);
  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(harness.byId('now-title').textContent, 'Song');
  assert.equal(harness.byId('cover-art').getAttribute('src'), track.coverUrl);
});

test('library: unusable stored records are skipped, the rest still load', async () => {
  const idb = createFakeIndexedDb();
  idb.seed([
    storedTrack({ id: 'good', title: 'Good', order: 1 }),
    null,
    'not a record',
    { id: 'no-blob', title: 'No blob', blob: null, order: 0 },
    { name: 'no id.mp3', blob: fakeBlob(), order: 2 }
  ]);

  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  assert.deepEqual(rowTitles(harness), ['Good']);
  assert.equal(harness.app.state.tracks.length, 1);
  assert.equal(harness.consoleErrors.length, 0);
});

test('library: an import writes the documented record shape', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  const file = makeFile('01 - Daft Punk - One More Time.mp3', 'audio/mpeg');
  selectFiles(harness, [file]);
  await tick();

  const stored = idb.dump();
  assert.equal(stored.length, 1);
  const [record] = stored;
  assert.deepEqual(
    Object.keys(record).sort(),
    ['artist', 'blob', 'coverBlob', 'duration', 'id', 'name', 'order', 'title', 'type']
  );
  assert.equal(record.id, harness.app.state.tracks[0].id);
  assert.equal(record.name, '01 - Daft Punk - One More Time.mp3');
  assert.equal(record.title, 'One More Time');
  assert.equal(record.artist, 'Daft Punk');
  assert.equal(record.type, 'audio/mpeg');
  assert.equal(record.duration, 0, 'the probe had not reported back yet');
  assert.equal(record.coverBlob, null);
  assert.equal(record.order, 0);
  assert.equal(record.blob, file, 'the File itself is the stored blob');
});

test('library: a save clears and rewrites the store (no duplicates, new order kept)', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  await tick();
  selectFiles(harness, [makeFile('b.mp3', 'audio/mpeg'), makeFile('c.mp3', 'audio/mpeg')]);
  await tick();

  const stored = idb.dump();
  assert.deepEqual(Array.from(stored, (record) => record.name), ['a.mp3', 'b.mp3', 'c.mp3']);
  assert.deepEqual(Array.from(stored, (record) => record.order), [0, 1, 2]);
  assert.deepEqual(
    Array.from(stored, (record) => record.id),
    Array.from(harness.app.state.tracks, (track) => track.id)
  );
  assert.equal(idb.state.transactions.filter((tx) => tx.mode === 'readwrite').length >= 2, true);
});

test('library: a saved library round-trips through a reload', async () => {
  const idb = createFakeIndexedDb();
  const first = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  selectFiles(first, [makeFile('01 - Artist - Song.mp3', 'audio/mpeg')]);
  await tick();
  // Pretend the probe finished before the write happened.
  first.app.saveLibrary();
  await tick();

  const before = Array.from(first.app.state.tracks, (track) => [track.id, track.title, track.order]);
  const second = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  assert.deepEqual(
    Array.from(second.app.state.tracks, (track) => [track.id, track.title, track.order]),
    before
  );
  assert.deepEqual(rowTitles(second), ['Song']);
});

test('library: a failed write is reported and never breaks playback', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  idb.state.failWrites = true;
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  await tick();

  assert.match(harness.byId('status').textContent, /storage is full/i);
  assert.equal(harness.byId('status').classList.contains('is-error'), true);
  assert.equal(harness.app.state.tracks.length, 1, 'the in-memory library survives');

  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  assert.equal(audio.playCalls, 1, 'playback still starts');
  assert.equal(harness.app.state.isPlaying, true);
  assert.deepEqual(harness.consoleErrors, []);
});

test('library: a generic write failure is reported too', async () => {
  const idb = createFakeIndexedDb({
    writeError: { name: 'AbortError', message: 'transaction aborted' }
  });
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  idb.state.failWrites = true;
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  await tick();

  assert.match(harness.byId('status').textContent, /could not be saved/i);
  assert.equal(harness.byId('status').classList.contains('is-error'), true);
  assert.equal(harness.app.state.tracks.length, 1);
});

test('library: a database that refuses to open degrades to an in-memory session', async () => {
  const idb = createFakeIndexedDb({ failOpen: true });
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  assert.equal(harness.app.isLibraryLoaded(), true);
  assert.match(harness.byId('status').textContent, /could not be opened/i);

  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  await tick();
  assert.equal(rows(harness).length, 1);
  clickRow(harness, 0);
  assert.equal(primaryAudio(harness).playCalls, 1);
});

test('library: a broken read leaves the app usable', async () => {
  const idb = createFakeIndexedDb();
  idb.seed([storedTrack({ id: 'a' })]);
  idb.state.failReads = true;

  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  assert.equal(harness.app.isLibraryLoaded(), true);
  assert.equal(harness.app.state.tracks.length, 0);
  assert.match(harness.byId('status').textContent, /could not be loaded/i);

  selectFiles(harness, [makeFile('fresh.mp3', 'audio/mpeg')]);
  await tick();
  assert.equal(rows(harness).length, 1);
});

test('library: a track imported while the load runs is merged and persisted', async () => {
  const idb = createFakeIndexedDb();
  idb.seed([storedTrack({ id: 'saved', title: 'Saved', order: 0 })]);

  const harness = createSandbox({ indexedDb: idb.indexedDB });
  // Imported in the same tick as the boot, before IndexedDB answered.
  selectFiles(harness, [makeFile('new.mp3', 'audio/mpeg')]);
  await tick();

  assert.deepEqual(rowTitles(harness), ['Saved', 'new']);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.order), [0, 1]);
  const stored = idb.dump();
  assert.equal(stored.length, 2, 'the merged library is written back');
  assert.deepEqual(Array.from(stored, (record) => record.order).sort(), [0, 1]);
});

test('library: restored durations that were never known are probed again', async () => {
  const idb = createFakeIndexedDb();
  idb.seed([storedTrack({ id: 'unknown', duration: 0, order: 0 })]);
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  assert.deepEqual(rowDurations(harness), ['--:--']);
  const probe = harness.audios[0];
  assert.ok(probe, 'a metadata-only probe was started');
  assert.equal(probe.preload, 'metadata');
  probe.duration = 95;
  probe.emit('loadedmetadata');
  assert.deepEqual(rowDurations(harness), ['1:35']);
  await tick();

  const [record] = idb.dump();
  assert.equal(record.duration, 95, 'the learned duration is written back');
});

test('library: probed durations are persisted once the probe batch drains', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg'), makeFile('b.mp3', 'audio/mpeg')]);
  await tick();
  assert.deepEqual(Array.from(idb.dump(), (record) => record.duration), [0, 0]);

  // Two probes run concurrently; only the last one to finish triggers the write.
  const [first, second] = harness.audios;
  first.duration = 12;
  first.emit('loadedmetadata');
  await tick();
  assert.deepEqual(Array.from(idb.dump(), (record) => record.duration), [0, 0], 'no write mid-batch');

  second.duration = 34;
  second.emit('loadedmetadata');
  await tick();
  assert.deepEqual(Array.from(idb.dump(), (record) => record.duration), [12, 34]);
  assert.equal(harness.byId('status').classList.contains('is-error'), false);
});

test('library: an import that races the boot read keeps the saved tracks', async () => {
  const idb = createFakeIndexedDb({ readDelayMs: 15 });
  idb.seed([storedTrack({ id: 'saved', title: 'Saved', order: 0 })]);
  const harness = createSandbox({ indexedDb: idb.indexedDB });

  // The import (and its save) happens while getAll() is still in flight.
  selectFiles(harness, [makeFile('new.mp3', 'audio/mpeg')]);
  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.deepEqual(rowTitles(harness), ['Saved', 'new']);
  assert.deepEqual(
    Array.from(idb.dump(), (record) => record.name).sort(),
    ['new.mp3', 'saved.mp3'],
    'the saved record was not cleared by the racing write'
  );
  assert.equal(harness.consoleErrors.length, 0);
});

test('library: without IndexedDB the app keeps working in memory', async () => {
  const harness = createSandbox();
  await tick();

  assert.equal(harness.app.isLibraryStorageAvailable(), false);
  assert.equal(harness.app.isLibraryLoaded(), true);
  assert.equal(harness.byId('status').textContent, '', 'no scary message without a library');

  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  await tick();
  assert.equal(rows(harness).length, 1);
  assert.equal(harness.byId('status').textContent, 'Added 1 track');
  clickRow(harness, 0);
  assert.equal(primaryAudio(harness).playCalls, 1);
});

/* =========================================================================
 * Storage meter
 * ====================================================================== */

test('storage: navigator.storage.estimate() drives the meter', async () => {
  const harness = createSandbox({
    estimate: { usage: 512 * 1024 * 1024, quota: 2 * 1024 * 1024 * 1024 }
  });
  await tick();

  assert.equal(harness.estimateCalls() >= 1, true, 'the estimate was requested');
  assert.equal(harness.byId('storage-meter').getAttribute('aria-valuenow'), '25');
  assert.equal(meterFill(harness).style.width, '25%');
  assert.equal(meterText(harness).textContent, 'Used 512 MB of 2 GB');
});

test('storage: the meter is refreshed when the library changes', async () => {
  let usage = 0;
  const harness = createSandbox({ estimate: () => ({ usage, quota: 1000 }) });
  await tick();
  assert.equal(harness.byId('storage-meter').getAttribute('aria-valuenow'), '0');

  usage = 400;
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  await tick();
  assert.equal(harness.byId('storage-meter').getAttribute('aria-valuenow'), '40');
  assert.equal(meterText(harness).textContent, 'Used 400 B of 1000 B');
});

test('storage: an estimate without a quota still shows the usage', async () => {
  const harness = createSandbox({ estimate: { usage: 2048 } });
  await tick();

  assert.equal(meterText(harness).textContent, '2 KB used');
  assert.equal(harness.byId('storage-meter').getAttribute('aria-valuenow'), '0');
});

test('storage: without an estimate the stored blob sizes are summed', async () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('a.mp3', 'audio/mpeg'),
    makeFile('b.mp3', 'audio/mpeg')
  ]);
  await tick();

  // makeFile() sizes are 1024 bytes each.
  assert.equal(harness.app.sumTrackBytes(), 2048);
  assert.equal(meterText(harness).textContent, '2 KB stored (estimate unavailable)');
  assert.equal(harness.byId('storage-meter').getAttribute('aria-valuenow'), '0');
});

test('storage: a rejected, throwing or empty estimate falls back to the blobs', async () => {
  for (const estimate of ['reject', 'throw', {}]) {
    const harness = createSandbox({ estimate });
    selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
    await tick();
    assert.equal(
      meterText(harness).textContent,
      '1 KB stored (estimate unavailable)',
      'estimate: ' + JSON.stringify(estimate)
    );
  }
});

test('storage: formatBytes is human readable (and exported for the UI)', () => {
  const harness = createSandbox();
  const { formatBytes } = harness.app;

  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-10), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(1024 * 1024), '1 MB');
  assert.equal(formatBytes(1024 * 1024 * 1024), '1 GB');
  assert.equal(formatBytes(1024 * 1024 * 1024 * 1024 * 3), '3 TB');
  assert.equal(formatBytes('nonsense'), '0 B');
});

/* =========================================================================
 * Clear site data and #clear
 * ====================================================================== */

test('clear site data: empties the library, revokes every URL and deletes the data', async () => {
  const idb = createFakeIndexedDb();
  idb.seed([
    storedTrack({ id: 'a', title: 'Alpha', order: 0, coverBlob: fakeBlob(300, 'image/png') }),
    storedTrack({ id: 'b', title: 'Beta', order: 1 })
  ]);
  const harness = createSandbox({
    indexedDb: idb.indexedDB,
    settings: { volume: 0.4, muted: true, shuffle: true, repeatMode: 'one' }
  });
  await tick();

  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  const urls = [];
  for (const track of harness.app.state.tracks) {
    urls.push(track.url, track.coverUrl);
  }
  const liveUrls = urls.filter(Boolean);
  assert.equal(liveUrls.length, 3, 'two audio URLs and one cover URL');
  assert.equal(harness.app.state.shuffle, true);
  assert.equal(harness.app.state.repeatMode, 'one');
  assert.equal(harness.app.state.volume, 0.4);

  clickById(harness, 'clear-site-data');
  await tick();

  assert.deepEqual(harness.revoked.slice().sort(), liveUrls.slice().sort(), 'every URL is revoked once');
  assert.equal(harness.app.state.tracks.length, 0);
  assert.equal(rows(harness).length, 0);
  assert.equal(harness.byId('empty-state').hidden, false);
  assert.equal(harness.byId('now-title').textContent, 'Nothing playing');
  assert.equal(harness.byId('now-artist').textContent, '\u2014');
  assert.equal(harness.byId('cover-art').hasAttribute('src'), false);
  assert.equal(harness.byId('current-time').textContent, '0:00');
  assert.equal(harness.byId('duration').textContent, '0:00');
  assert.equal(harness.byId('seek').value, '0');

  assert.equal(harness.storage.data.has(core.SETTINGS_KEY), false, 'the settings key is removed');
  assert.equal(harness.app.state.volume, 1);
  assert.equal(harness.app.state.muted, false);
  assert.equal(harness.app.state.shuffle, false);
  assert.equal(harness.app.state.repeatMode, 'off');
  assert.equal(harness.byId('volume').value, '1');
  assert.equal(harness.byId('shuffle').getAttribute('aria-pressed'), 'false');

  assert.deepEqual(idb.state.deletes, [core.DB_NAME]);
  assert.equal(idb.dump().length, 0, 'the database is gone');
  assert.equal(idb.openConnectionCount(), 0, 'the connection was closed first');
  assert.equal(idb.pendingDeletes(), 0, 'the delete was not blocked');

  assert.equal(audio.paused, true, 'playback stopped');
  assert.equal(audio.srcRemoved, true, 'the element released its media');
  assert.match(harness.byId('status').textContent, /Cleared 2 tracks/);
  assert.equal(harness.consoleErrors.length, 0);
});

test('clear site data: the storage meter drops to zero afterwards', async () => {
  let usage = 500;
  const idb = createFakeIndexedDb();
  idb.seed([storedTrack({ id: 'a' })]);
  const harness = createSandbox({ indexedDb: idb.indexedDB, estimate: () => ({ usage, quota: 1000 }) });
  await tick();
  assert.equal(harness.byId('storage-meter').getAttribute('aria-valuenow'), '50');

  usage = 0;
  clickById(harness, 'clear-site-data');
  await tick();

  assert.equal(harness.byId('storage-meter').getAttribute('aria-valuenow'), '0');
  assert.equal(meterText(harness).textContent, 'Used 0 B of 1000 B');
});

test('clear site data: an empty library still reports and does not throw', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  clickById(harness, 'clear-site-data');
  await tick();

  assert.equal(harness.byId('status').textContent, 'Site data cleared.');
  assert.equal(harness.byId('status').classList.contains('is-error'), false);
  assert.deepEqual(idb.state.deletes, [core.DB_NAME]);
});

test('clear site data: works without IndexedDB and without localStorage', async () => {
  const harness = createSandbox({ storage: 'none' });
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  const url = harness.app.state.tracks[0].url;

  clickById(harness, 'clear-site-data');
  await tick();

  assert.deepEqual(harness.revoked, [url]);
  assert.equal(harness.app.state.tracks.length, 0);
  assert.equal(rows(harness).length, 0);
  assert.match(harness.byId('status').textContent, /Cleared 1 track/);
  assert.equal(harness.consoleErrors.length, 0);
});

test('clear site data: clearing before the saved library finished loading stays empty', async () => {
  const idb = createFakeIndexedDb();
  idb.seed([
    storedTrack({ id: 'a', title: 'Alpha', order: 0 }),
    storedTrack({ id: 'b', title: 'Beta', order: 1 })
  ]);

  const harness = createSandbox({ indexedDb: idb.indexedDB });
  // The user clears site data in the same tick as the boot: the IndexedDB open
  // and read are still in flight and must not resurrect the library.
  clickById(harness, 'clear-site-data');
  await tick();
  await tick();

  assert.equal(harness.app.state.tracks.length, 0, 'nothing came back after the clear');
  assert.equal(rows(harness).length, 0);
  assert.equal(harness.byId('empty-state').hidden, false);
  assert.equal(harness.app.isLibraryLoaded(), true);
  assert.deepEqual(idb.state.deletes, [core.DB_NAME]);
  assert.equal(idb.dump().length, 0, 'the database stayed deleted');
  assert.equal(idb.openConnectionCount(), 0, 'the late connection was closed, not leaked');
  assert.equal(idb.pendingDeletes(), 0, 'the delete was not left blocked');
  assert.equal(harness.consoleErrors.length, 0);

  // The session keeps working: a fresh import is saved to a new database.
  selectFiles(harness, [makeFile('fresh.mp3', 'audio/mpeg')]);
  await tick();
  assert.deepEqual(Array.from(idb.dump(), (record) => record.name), ['fresh.mp3']);
});

test('clear site data: a stale queued write cannot resurrect the library', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  // The write is queued but not flushed yet when the user clears the site.
  clickById(harness, 'clear-site-data');
  await tick();

  assert.equal(idb.dump().length, 0);
  assert.match(harness.byId('status').textContent, /Cleared 1 track/);
});

test('clear site data: importing afterwards saves into a fresh database', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  selectFiles(harness, [makeFile('old.mp3', 'audio/mpeg')]);
  await tick();
  clickById(harness, 'clear-site-data');
  await tick();

  selectFiles(harness, [makeFile('fresh.mp3', 'audio/mpeg')]);
  await tick();

  const stored = idb.dump();
  assert.deepEqual(Array.from(stored, (record) => record.name), ['fresh.mp3']);
  assert.equal(harness.byId('status').classList.contains('is-error'), false);
  assert.equal(harness.app.state.tracks.length, 1);
});

test('clear: #clear empties the playlist but keeps settings and the database', async () => {
  const idb = createFakeIndexedDb();
  idb.seed([storedTrack({ id: 'a', title: 'Alpha', order: 0 })]);
  const harness = createSandbox({
    indexedDb: idb.indexedDB,
    settings: { volume: 0.3, muted: false, shuffle: false, repeatMode: 'all' }
  });
  await tick();

  const url = harness.app.state.tracks[0].url;
  clickById(harness, 'clear');
  await tick();

  assert.deepEqual(harness.revoked, [url]);
  assert.equal(rows(harness).length, 0);
  assert.equal(harness.byId('empty-state').hidden, false);
  assert.match(harness.byId('status').textContent, /Removed 1 track/);
  assert.equal(harness.storage.data.has(core.SETTINGS_KEY), true, 'the settings survive #clear');
  assert.equal(harness.app.state.volume, 0.3);
  assert.equal(harness.app.state.repeatMode, 'all');
  assert.deepEqual(idb.state.deletes, [], 'the database is reused, not deleted');
  assert.equal(idb.dump().length, 0, 'the emptied library is persisted');
});

test('clear: #clear on an empty playlist is a quiet no-op', async () => {
  const harness = createSandbox();
  clickById(harness, 'clear');

  assert.equal(harness.byId('status').textContent, 'The playlist is already empty.');
  assert.equal(harness.byId('status').classList.contains('is-error'), false);
});

test('clear: clearing while playing stops the transport without an error', async () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg'), makeFile('b.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  assert.equal(audio.paused, false);

  clickById(harness, 'clear');

  assert.equal(audio.paused, true);
  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.byId('play-pause').getAttribute('aria-pressed'), 'false');
  // An error event on the released element must not be blamed on the user.
  audio.emit('error');
  assert.equal(harness.byId('status').classList.contains('is-error'), false);
});

test('clear: the queue, history and shuffle order are dropped too', async () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  harness.app.setShuffle(true, { silent: true });
  harness.app.enqueueUpNext(tracks[1].id, 'end');
  clickRow(harness, 0);
  harness.app.advanceToNext('manual');
  assert.equal(harness.app.state.upNext.length, 0);
  assert.equal(harness.app.state.history.length, 1);

  clickById(harness, 'clear');

  assert.deepEqual(Array.from(harness.app.state.upNext), []);
  assert.deepEqual(Array.from(harness.app.state.history), []);
  assert.deepEqual(Array.from(harness.app.state.shuffledOrder), []);
  assert.equal(harness.app.state.shuffle, true, '#clear does not change the shuffle flag');
});

/* =========================================================================
 * Static contract for the IndexedDB/storage wiring
 * ====================================================================== */

test('js/app.js persists the library in IndexedDB, never in localStorage', () => {
  assert.match(appSource, /core\.DB_NAME/, 'the documented database name is used');
  assert.match(appSource, /core\.DB_VERSION/, 'the documented version is used');
  assert.match(appSource, /core\.DB_STORE/, 'the documented store name is used');
  assert.match(appSource, /createObjectStore\(core\.DB_STORE, \{ keyPath: 'id' \}\)/);
  assert.match(appSource, /db\.transaction\(core\.DB_STORE, 'readwrite'\)/);
  assert.match(appSource, /store\.clear\(\)/, 'a save clears and rewrites the store');
  assert.match(appSource, /core\.normalizeStoredTrack\(/, 'stored records are normalised');
  assert.match(appSource, /URL\.revokeObjectURL/, 'object URLs are revoked');
  assert.match(appSource, /deleteDatabase\(core\.DB_NAME\)/, 'clear-site-data deletes the database');
  assert.match(appSource, /navigator\.storage/, 'the storage meter uses navigator.storage');
  assert.match(appSource, /\.estimate\(\)/, 'the meter asks for an estimate');
  assert.match(appSource, /function scheduleLibrarySave\(/);
  assert.match(appSource, /function clearSiteData\(/);
  // Audio must never end up in localStorage: one setItem, for the settings only.
  assert.equal((appSource.match(/\.setItem\(/g) || []).length, 1, 'only the settings are written to localStorage');
  assert.match(appSource, /storage\.setItem\(core\.SETTINGS_KEY/);
  assert.ok(!/localStorage[\s\S]{0,80}(blob|coverBlob|file)/i.test(appSource.replace(/[\s\S]*?var core =/, '')),
    'audio blobs never reach localStorage');
});
