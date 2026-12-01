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
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const appSource = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const core = require(path.join(ROOT, 'js', 'player-core.js'));
const makeFixtures = require(path.join(ROOT, 'scripts', 'make-fixtures.js'));
const FIXTURE_SCRIPT = path.join(ROOT, 'scripts', 'make-fixtures.js');

/* =========================================================================
 * Minimal DOM (only what js/app.js touches)
 * ====================================================================== */

let nodeSeq = 0;

function splitClasses(value) {
  return new Set(String(value || '').split(/\s+/).filter(Boolean));
}

/**
 * A 2D canvas context that records what was drawn. The app only uses
 * clearRect + fillRect (one rect per bar), which is all the visualizer tests
 * need to inspect: bar heights, the idle baseline and the bar colour.
 */
function createFakeCanvasContext(canvas) {
  const context = {
    canvas,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    clearRectCalls: [],
    fillRectCalls: [],
    clearRect(x, y, width, height) {
      context.clearRectCalls.push({ x, y, width, height });
    },
    fillRect(x, y, width, height) {
      context.fillRectCalls.push({ x, y, width, height, fillStyle: context.fillStyle });
    },
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    fill() {},
    reset() {
      context.clearRectCalls.length = 0;
      context.fillRectCalls.length = 0;
    }
  };
  return context;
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
    // Real DOM elements mirror `alt` between the property and the attribute;
    // the player bar's <img id="cover-art"> is the only user of it.
    Object.defineProperty(this, 'alt', {
      configurable: true,
      enumerable: true,
      get() {
        return this.attributes.has('alt') ? this.attributes.get('alt') : '';
      },
      set(value) {
        this.attributes.set('alt', value === null || value === undefined ? '' : String(value));
      }
    });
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

  /**
   * Layout geometry for the drag & drop tests. Every element reports a 20px
   * tall box unless a test sets `_rect`; that is enough to pick "above" or
   * "below" a row's midpoint from a clientY value.
   */
  getBoundingClientRect() {
    if (this._rect) {
      return this._rect;
    }
    return { top: 0, left: 0, right: 100, bottom: 20, width: 100, height: 20 };
  }

  /** Canvas 2D context (the visualizer is the only canvas in the shell). */
  getContext(type) {
    if (String(type) !== '2d') {
      return null;
    }
    if (!this._context2d) {
      this._context2d = createFakeCanvasContext(this);
    }
    return this._context2d;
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

  // The queue panel's "nothing queued / nothing played" notes are found by
  // data attribute (they have no ids), so create them from the markup too.
  const panel = doc.elementsById.get('queue-panel');
  for (const match of html.matchAll(/data-queue-empty="([^"]+)"/g)) {
    const note = doc.createElement('p');
    note.className = 'queue-empty';
    note.setAttribute('data-queue-empty', match[1]);
    (panel || doc.documentElement).appendChild(note);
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

/* =========================================================================
 * Fake Web Audio (visualizer): one context, one analyser, one source/element
 * ====================================================================== */

class FakeAnalyser {
  constructor() {
    this.fftSize = 2048; // the Web Audio default
    this.smoothingTimeConstant = 0.8;
    this.connectCalls = [];
    this.disconnectCalls = 0;
    this.reads = 0;
    this.tone = 0; // bumped by the tests to make the bars move
  }

  get frequencyBinCount() {
    return Math.floor(this.fftSize / 2);
  }

  connect(node) {
    this.connectCalls.push(node);
    return node;
  }

  disconnect() {
    this.disconnectCalls += 1;
  }

  getByteFrequencyData(array) {
    this.reads += 1;
    for (let index = 0; index < array.length; index += 1) {
      array[index] = (index * 13 + this.tone * 41) % 256;
    }
  }
}

class FakeMediaElementSource {
  constructor(element) {
    this.element = element;
    this.connectCalls = [];
    this.disconnectCalls = 0;
  }

  connect(node) {
    this.connectCalls.push(node);
    return node;
  }

  disconnect() {
    this.disconnectCalls += 1;
  }
}

class FakeAudioContext {
  constructor(state = 'running') {
    this.state = state;
    this.destination = { kind: 'destination' };
    this.analysers = [];
    this.mediaElementSources = [];
    this.resumeCalls = 0;
    this.closeCalls = 0;
  }

  createAnalyser() {
    const analyser = new FakeAnalyser();
    this.analysers.push(analyser);
    return analyser;
  }

  createMediaElementSource(element) {
    // A real browser throws if the element already has a source.
    if (this.mediaElementSources.some((source) => source.element === element)) {
      const error = new Error('The HTMLMediaElement is already connected to another node');
      error.name = 'InvalidStateError';
      throw error;
    }
    const source = new FakeMediaElementSource(element);
    this.mediaElementSources.push(source);
    return source;
  }

  resume() {
    this.resumeCalls += 1;
    this.state = 'running';
    return Promise.resolve();
  }

  close() {
    this.closeCalls += 1;
    this.state = 'closed';
    return Promise.resolve();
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

  class FakeConnection {
    constructor(db) {
      this.db = db;
      this.closed = false;
      this.onversionchange = null;
      const self = this;
      this.objectStoreNames = {
        contains(storeName) {
          return self.db.stores.has(String(storeName));
        },
        get length() {
          return self.db.stores.size;
        }
      };
    }

    createObjectStore(name) {
      return this.db.createObjectStore(name);
    }

    transaction(name, mode) {
      if (this.closed) {
        const error = new Error('connection is closed');
        error.name = 'InvalidStateError';
        throw error;
      }
      return this.db.transaction(name, mode);
    }

    close() {
      if (this.closed) {
        return;
      }
      this.closed = true;
      connections.delete(this);
      flushDeletes();
    }
  }

  class FakeDatabase {
    constructor(name, version) {
      this.name = String(name);
      this.version = version;
      this.stores = new Map();
    }

    createObjectStore(name) {
      this.stores.set(String(name), new Map());
      return { name: String(name) };
    }

    data(name) {
      return this.stores.get(String(name)) || null;
    }

    transaction(name, mode) {
      if (!this.stores.has(String(name))) {
        const error = new Error('no such object store: ' + name);
        error.name = 'NotFoundError';
        throw error;
      }
      const tx = new FakeTransaction(this, mode || 'readonly');
      state.transactions.push({ mode: tx.mode, store: String(name) });
      return tx;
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
        // A fresh open() always hands back a usable connection, even when an
        // earlier one was closed (reopening after closeLibraryDb()).
        const connection = new FakeConnection(db);
        connections.add(connection);
        request.result = connection;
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
 *   options.blob       true to install a minimal Blob constructor
 *   options.estimate   navigator.storage.estimate(): {usage, quota} | a
 *                      function returning one | 'reject' | 'throw' | absent
 *   options.audioContext  omit for a working Web Audio stub, 'none' for a
 *                      browser without AudioContext
 *   options.audioContextThrows  the AudioContext constructor throws
 *   options.audioContextState   the state new contexts start in ('suspended')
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

  // The cascade is only installed for the tests that care about theme colours
  // (the visualizer resolves its bar colour from --accent); everywhere else the
  // sandbox has no getComputedStyle, exactly like a bare JS engine.
  if (typeof options.getComputedStyle === 'function') {
    box.getComputedStyle = options.getComputedStyle;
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
  // A minimal Blob stand-in, installed only where a test needs one (the stored
  // blob without a MIME type that playableBlobFor() re-types).
  if (options.blob) {
    box.Blob = function BlobStub(parts, settings) {
      const list = Array.isArray(parts) ? parts : [parts];
      this.parts = list;
      this.type = (settings && settings.type) || '';
      this.size = list.reduce(
        (total, part) => total + (part && typeof part.size === 'number' ? part.size : 0),
        0
      );
    };
  }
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

  // A fake requestAnimationFrame that queues callbacks instead of running them,
  // so a test decides exactly when (and how often) the visualizer draws.
  const animationFrames = [];
  let frameSeq = 0;
  box.requestAnimationFrame = (fn) => {
    frameSeq += 1;
    animationFrames.push({ id: frameSeq, fn, cancelled: false, ran: false });
    return frameSeq;
  };
  box.cancelAnimationFrame = (id) => {
    const frame = animationFrames.find((entry) => entry.id === id);
    if (frame) {
      frame.cancelled = true;
    }
  };
  box.console = {
    log() {},
    info() {},
    warn() {},
    error: (...args) => consoleErrors.push(args.map(String).join(' '))
  };

  // Web Audio: one constructor that records every context it creates, so the
  // "never two AudioContexts / one source per element" rules are testable.
  const audioContexts = [];
  if (options.audioContext !== 'none') {
    box.AudioContext = function AudioContextStub() {
      if (options.audioContextThrows) {
        throw new Error('Web Audio is unavailable');
      }
      const audioContext = new FakeAudioContext(options.audioContextState || 'running');
      audioContexts.push(audioContext);
      return audioContext;
    };
  }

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
    animationFrames,
    audioContexts,
    consoleErrors,
    storage,
    mediaSession,
    app: box.window.MusicPlayerApp,
    byId: (id) => doc.getElementById(id),
    pendingTimers: () => Array.from(timers.values()).filter((timer) => !timer.cleared),
    pendingFrames: () => animationFrames.filter((frame) => !frame.cancelled && !frame.ran),
    estimateCalls: () => estimateCalls
  };
}

/* =========================================================================
 * Helpers
 * ====================================================================== */

function makeFile(name, type = '') {
  return { name, type, size: 1024, lastModified: 1700000000000 };
}

/* -------------------------------------------------------------------------
 * Cover-art byte fixtures (tiny but spec-shaped ID3v2.3 / MP4 containers)
 * ---------------------------------------------------------------------- */

const COVER_JPEG = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01];
const COVER_PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d];

function latin1Bytes(text) {
  return Array.from(String(text), (char) => char.charCodeAt(0) & 0xff);
}

function u32(value) {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function synchsafe32(value) {
  return [(value >>> 21) & 0x7f, (value >>> 14) & 0x7f, (value >>> 7) & 0x7f, value & 0x7f];
}

/** A complete ID3v2.3 tag holding a single APIC (front cover) frame. */
function id3WithCover(image = COVER_JPEG, mime = 'image/jpeg') {
  const payload = [
    0x00, // text encoding: latin1
    ...latin1Bytes(mime), 0x00, // MIME type, NUL terminated
    0x03, // picture type: front cover
    0x00, // empty description, NUL terminated
    ...image
  ];
  const frame = [...latin1Bytes('APIC'), ...u32(payload.length), 0x00, 0x00, ...payload];
  return Uint8Array.from([
    ...latin1Bytes('ID3'), 3, 0x00, 0x00, ...synchsafe32(frame.length), ...frame
  ]);
}

function mp4Atom(type, payload) {
  // Atoms are built from nested byte arrays (a full box, then its children):
  // flatten completely so the size field counts bytes, not array entries.
  const body = [].concat(payload).flat(Infinity);
  return [].concat(u32(8 + body.length), latin1Bytes(type), body);
}

/** A minimal M4A layout: ftyp + moov.udta.meta.ilst.covr.data. */
function mp4WithCover(image = COVER_PNG, typeCode = 14) {
  const data = mp4Atom('data', [
    [0x00, (typeCode >>> 16) & 0xff, (typeCode >>> 8) & 0xff, typeCode & 0xff, 0, 0, 0, 0],
    image
  ]);
  const covr = mp4Atom('covr', [data]);
  const ilst = mp4Atom('ilst', [covr]);
  const meta = mp4Atom('meta', [[0, 0, 0, 0], ilst]);
  const udta = mp4Atom('udta', [meta]);
  const moov = mp4Atom('moov', [udta]);
  const ftyp = mp4Atom('ftyp', [latin1Bytes('M4A '), u32(0)]);
  return Uint8Array.from([].concat(ftyp, moov));
}

/**
 * A File whose bytes are produced by `read`, which may be a Uint8Array, a
 * Node ArrayBuffer, a promise of either, or a function returning one (so a test
 * can hold the cover scan open and prove nothing waits for it).
 */
function makeBytesFile(name, type, read) {
  const file = makeFile(name, type);
  file.readCalls = 0;
  file.arrayBuffer = function arrayBuffer() {
    file.readCalls += 1;
    const value = typeof read === 'function' ? read() : read;
    if (value && typeof value.then === 'function') {
      return value.then(toArrayBuffer);
    }
    return Promise.resolve(toArrayBuffer(value));
  };
  return file;
}

function toArrayBuffer(value) {
  if (!value) {
    return null;
  }
  if (value instanceof Uint8Array) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  return value; // already an ArrayBuffer
}

/** A promise plus its settle functions (to keep an async read pending). */
function deferred() {
  const box = {};
  box.promise = new Promise((resolve, reject) => {
    box.resolve = resolve;
    box.reject = reject;
  });
  return box;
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

/**
 * The element the player bar is driving right now.
 *
 * A track change crossfades through a temporary second element, so the element
 * that ends up primary is a different object than before the change. Tests care
 * about the settled state, so this finishes any in-flight fade first (no
 * crossfade in flight = a no-op) and then returns the app's current element.
 */
function primaryAudio(harness) {
  completeCrossfade(harness);
  // After a fade exactly one element is still preload=auto: the released
  // outgoing element is unloaded (preload=none) by the crossfade cleanup.
  const primaries = harness.audios.filter((audio) => audio.preload === 'auto');
  assert.ok(primaries.length <= 1, 'at most one primary element at a time');
  return primaries[0] || null;
}

/** Media playback elements — everything except the short-lived duration probes. */
function playbackElements(harness) {
  return harness.audios.filter((audio) => audio.preload !== 'metadata');
}

/**
 * The element actually playing now — re-read this after every transition when a
 * test simulates media events ('ended', 'error', …) on it.
 */
function playingAudio(harness) {
  return primaryAudio(harness);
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

/** Let queued promise chains (indexedDB writes, cover scans) settle. */
async function settle(rounds = 6) {
  for (let index = 0; index < rounds; index += 1) {
    await tick();
  }
}

/**
 * Run `fn` while collecting unhandled promise rejections.
 *
 * Every play() promise the app starts is given a rejection handler, so a
 * refused/aborted play() must never surface here (an unhandled rejection would
 * be a console error the user cannot act on).
 */
async function unhandledRejectionsDuring(fn) {
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  try {
    await fn();
    await settle(3); // let Node report a rejection nobody handled
  } finally {
    process.off('unhandledRejection', onRejection);
  }
  return rejections;
}

/** Run up to `count` queued requestAnimationFrame callbacks. */
function flushFrames(harness, count = 1, timestampStep = 0) {
  let ran = 0;
  for (let index = 0; index < count; index += 1) {
    const pending = harness.pendingFrames();
    if (!pending.length) {
      break;
    }
    const frame = pending[0];
    frame.ran = true;
    frame.fn(timestampStep === 0 ? undefined : index * timestampStep);
    ran += 1;
  }
  return ran;
}

/** Run rAF frames until any in-flight crossfade has completed. */
function completeCrossfade(harness, timestampStep = 16) {
  let guard = 0;
  while (harness.app.getCrossfadeState() && guard < 500) {
    const pending = harness.pendingFrames();
    if (!pending.length) {
      break;
    }
    const frame = pending[0];
    frame.ran = true;
    frame.fn(guard * timestampStep);
    guard += 1;
  }
  return guard;
}

/** The visualizer canvas' 2D context (recording what was drawn). */
function canvasContext(harness) {
  return harness.byId('visualizer').getContext('2d');
}

/**
 * The heights of the bars from the most recent frame, and reset the recorder so
 * the next assertion only sees the next frame.
 */
function takeBarHeights(harness) {
  const context = canvasContext(harness);
  const heights = context.fillRectCalls.map((call) => call.height);
  context.reset();
  return heights;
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

/* --- Helpers for the play-queue panel (T12) tests ---------------------- */

/** The track titles rendered in #up-next-list / #history-list, top to bottom. */
function queueTitles(harness, listId) {
  return harness
    .byId(listId)
    .children.map((item) => item.querySelector('.queue-item-title').textContent);
}

/** The artist lines rendered in one of the two queue lists. */
function queueArtists(harness, listId) {
  return harness
    .byId(listId)
    .children.map((item) => item.querySelector('.queue-item-artist').textContent);
}

/** The "nothing queued / nothing played" note for one queue column. */
function queueEmptyNote(harness, which) {
  return harness.doc.querySelector('[data-queue-empty="' + which + '"]');
}

/** Click a row's .play-next button through the delegated #playlist listener. */
function clickPlayNext(harness, index) {
  return clickRow(harness, index, '.play-next');
}

/* --- Helpers for the playlist-editing (T11) tests ---------------------- */

/** Run every queued setTimeout callback (the export URL revoke lives there). */
function runTimers(harness) {
  const pending = harness.pendingTimers();
  for (const timer of pending) {
    timer.fn();
  }
  return pending.length;
}

/** A File stand-in with text() — what the .m3u importer reads. */
function makeTextFile(name, text, type = 'audio/x-mpegurl') {
  const file = makeFile(name, type);
  file.textBody = String(text);
  file.textCalls = 0;
  file.text = function text() {
    file.textCalls += 1;
    return Promise.resolve(file.textBody);
  };
  return file;
}

/** The rows still visible after the #search filter (`.is-filtered` hidden). */
function visibleRowTitles(harness) {
  return rows(harness)
    .filter((row) => !row.classList.contains('is-filtered'))
    .map((row) => row.querySelector('.track-title').textContent);
}

/**
 * Drag one playlist row onto another and drop it above ('before') or below
 * ('after') the target's midpoint. The fake DOM does not bubble, so the events
 * are dispatched on #playlist with `target` set to the real row.
 */
function dragRow(harness, fromIndex, toIndex, where = 'before') {
  const list = rows(harness);
  const source = list[fromIndex];
  const target = list[toIndex];
  if (!source || !target) {
    throw new Error(`no row for ${fromIndex} -> ${toIndex}`);
  }
  const transfer = {
    types: ['text/plain'],
    data: {},
    effectAllowed: '',
    dropEffect: '',
    setData(key, value) {
      transfer.data[key] = value;
    },
    getData(key) {
      return transfer.data[key];
    }
  };
  const list_ = harness.byId('playlist');
  list_.dispatchEvent({ type: 'dragstart', target: source, dataTransfer: transfer });
  const rect = target.getBoundingClientRect();
  const clientY = where === 'after' ? rect.top + rect.height : rect.top + 1;
  list_.dispatchEvent({ type: 'dragover', target, dataTransfer: transfer, clientY });
  list_.dispatchEvent({ type: 'drop', target, dataTransfer: transfer, clientY });
  list_.dispatchEvent({ type: 'dragend', target: source, dataTransfer: transfer });
  return { source, target, transfer };
}

/** Capture the <a download> elements the export creates. */
function captureDownloads(harness) {
  const downloads = [];
  const originalCreate = harness.doc.createElement;
  harness.doc.createElement = (tagName) => {
    const element = originalCreate(tagName);
    if (String(tagName).toLowerCase() === 'a') {
      downloads.push(element);
    }
    return element;
  };
  return downloads;
}

/** Type into #search the way a user does (input event on the field). */
function typeSearch(harness, value) {
  const input = harness.byId('search');
  input.value = value;
  input.dispatchEvent({ type: 'input', target: input });
  return input;
}

/** Select a .m3u file through the hidden #m3u-input. */
function selectM3U(harness, file) {
  const input = harness.byId('m3u-input');
  input.files = [file];
  input.dispatchEvent({ type: 'change', target: input });
  return input;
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
  assert.match(appSource, /function transitionTo\(track, options\)/);
  assert.match(appSource, /function bindAudioEvents\(audioEl\)/);
  assert.match(appSource, /function unbindAudioEvents\(audioEl\)/);
  assert.match(appSource, /state\.isSeeking/, 'timeupdate must respect the seek drag guard');
  assert.match(appSource, /var CROSSFADE_MS = 3000/, 'crossfade must expose the fixed 3-second constant');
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

test('playback: switching rows crossfades and finishes with one primary element', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('a.mp3', 'audio/mpeg'),
    makeFile('b.mp3', 'audio/mpeg')
  ]);

  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  const firstUrl = audio.src;

  clickRow(harness, 1);

  // The bar and highlight switch immediately, while the old element is still
  // fading out and the new one is fading in.
  assert.equal(rows(harness)[0].classList.contains('is-current'), false);
  assert.equal(rows(harness)[1].classList.contains('is-current'), true);
  assert.equal(harness.byId('now-title').textContent, 'b');
  assert.ok(harness.app.getCrossfadeState(), 'a crossfade is in flight');

  completeCrossfade(harness);

  assert.equal(harness.app.getCrossfadeState(), null, 'the crossfade is cleaned up');
  const nextPrimary = primaryAudio(harness);
  assert.notEqual(nextPrimary, audio, 'the incoming element becomes the primary');
  assert.equal(harness.audios.filter((element) => element.preload === 'auto').length, 1);
  assert.notEqual(nextPrimary.src, firstUrl);
  assert.equal(nextPrimary.src, harness.app.state.tracks[1].url);
  assert.equal(audio.playCalls, 1);
  assert.equal(nextPrimary.playCalls, 1);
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

test('transport: next and prev crossfade through the playlist and stop at the edges', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('a.mp3', 'audio/mpeg'),
    makeFile('b.mp3', 'audio/mpeg'),
    makeFile('c.mp3', 'audio/mpeg')
  ]);
  clickRow(harness, 0);
  const tracks = harness.app.state.tracks;

  clickById(harness, 'next');
  completeCrossfade(harness);
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(primaryAudio(harness).src, tracks[1].url);

  clickById(harness, 'next');
  completeCrossfade(harness);
  assert.equal(harness.app.state.currentIndex, 2);
  assert.equal(primaryAudio(harness).src, tracks[2].url);

  clickById(harness, 'next');
  completeCrossfade(harness);
  assert.equal(harness.app.state.currentIndex, 2, 'repeat is off: the last track stays');
  assert.match(harness.byId('status').textContent, /End of playlist/);
  assert.equal(primaryAudio(harness).src, tracks[2].url);

  clickById(harness, 'prev');
  completeCrossfade(harness);
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(primaryAudio(harness).src, tracks[1].url);

  clickById(harness, 'prev');
  completeCrossfade(harness);
  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(primaryAudio(harness).src, tracks[0].url);

  clickById(harness, 'prev');
  completeCrossfade(harness);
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
  const tracks = harness.app.state.tracks;

  let audio = playingAudio(harness);
  audio.paused = true;
  audio.ended = true;
  audio.emit('ended');

  assert.equal(harness.app.state.currentIndex, 1);
  audio = playingAudio(harness);
  assert.equal(audio.src, tracks[1].url, 'the next track plays on the incoming element');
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

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(primaryAudio(harness).src, tracks[0].url);
  assert.equal(rows(harness)[0].classList.contains('is-current'), true);
  assert.equal(rows(harness)[2].classList.contains('is-current'), false);
  assert.equal(harness.byId('now-title').textContent, 'a');

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 3);
  assert.equal(primaryAudio(harness).src, tracks[3].url);

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(primaryAudio(harness).src, tracks[1].url);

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
  assert.equal(primaryAudio(harness).src, tracks[0].url, 'the wrap crossfades into a new element');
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

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 2, 'next still moves forward');
  assert.equal(primaryAudio(harness).src, tracks[2].url);

  clickById(harness, 'next');
  assert.equal(harness.app.state.currentIndex, 0, 'and repeat being on still wraps');
  assert.equal(primaryAudio(harness).src, tracks[0].url);

  clickById(harness, 'prev');
  assert.equal(harness.app.state.currentIndex, 2, 'prev moves back, never replays');
  assert.equal(primaryAudio(harness).src, tracks[2].url);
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
  assert.equal(primaryAudio(harness).src, tracks[2].url);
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

  harness.app.state.upNext = ['deleted-track', tracks[2].id, tracks[1].id];
  let audio = playingAudio(harness);
  audio.ended = true;
  audio.paused = true;
  audio.emit('ended');

  assert.equal(harness.app.state.currentIndex, 2, 'the removed id is dropped, not played');
  assert.deepEqual(Array.from(harness.app.state.upNext), [tracks[1].id]);

  audio = playingAudio(harness);
  audio.ended = true;
  audio.emit('ended');
  assert.equal(harness.app.state.currentIndex, 1);
  assert.deepEqual(Array.from(harness.app.state.upNext), []);
});

test('queue: manual prev goes back through history before the playlist order', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);

  clickById(harness, 'next'); // a -> b
  assert.equal(harness.app.state.currentIndex, 1);
  assert.deepEqual(Array.from(harness.app.state.history), [tracks[0].id]);

  clickById(harness, 'next'); // b -> c
  assert.deepEqual(Array.from(harness.app.state.history), [tracks[1].id, tracks[0].id]);

  clickById(harness, 'prev');
  assert.equal(harness.app.state.currentIndex, 1, 'history wins over "the row before c"');
  assert.equal(primaryAudio(harness).src, tracks[1].url);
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
 * Play queue panel (T12): .play-next, up next / history lists, clear queue
 * ====================================================================== */

test('queue panel: the lists start empty and both placeholders are visible', () => {
  const harness = createSandbox();

  assert.equal(harness.byId('queue-panel').hidden, true, 'the panel starts collapsed');
  assert.deepEqual(queueTitles(harness, 'up-next-list'), []);
  assert.deepEqual(queueTitles(harness, 'history-list'), []);
  assert.equal(queueEmptyNote(harness, 'up-next').hidden, false);
  assert.equal(queueEmptyNote(harness, 'history').hidden, false);
  assert.equal(harness.byId('queue-toggle').textContent, 'Queue');
});

test('queue panel: every row carries a .play-next action', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);

  const buttons = rows(harness).map((row) => row.querySelector('.play-next'));
  assert.equal(buttons.length, 2, 'one action per row');
  for (const [index, button] of buttons.entries()) {
    assert.equal(button.getAttribute('type'), 'button');
    assert.equal(button.getAttribute('data-track-id'), rowIds(harness)[index]);
    assert.match(button.getAttribute('aria-label'), /^Play next: /);
    assert.equal(button.title, 'Play next');
  }
});

test('queue panel: play-next enqueues without playing or selecting the track', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);

  clickPlayNext(harness, 2);

  assert.deepEqual(Array.from(harness.app.state.upNext), [tracks[2].id]);
  assert.equal(harness.app.state.currentIndex, -1, 'no current track is chosen');
  assert.equal(primaryAudio(harness), null, 'no playback element is created');
  assert.equal(harness.audios.every((audio) => audio.playCalls === 0), true, 'nothing was played');
  // The fake DOM does not parse text nodes from index.html, so the player-bar
  // placeholder remains the harness initial value (empty) until a track is
  // selected. The important part is that play-next did not change it.
  assert.equal(harness.byId('now-title').textContent, '');
  assert.deepEqual(queueTitles(harness, 'up-next-list'), ['c']);
  assert.deepEqual(queueArtists(harness, 'up-next-list'), ['Unknown artist']);
  assert.equal(queueEmptyNote(harness, 'up-next').hidden, true, 'the note hides once something is queued');
  assert.equal(harness.byId('queue-toggle').textContent, 'Queue (1)');
  assert.match(harness.byId('status').textContent, /"c" will play next/);
});

test('queue panel: play-next leaves the current track and the element alone', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  const src = audio.src;
  const playCalls = audio.playCalls;

  clickPlayNext(harness, 2);

  assert.equal(audio.src, src, 'the element keeps playing the same track');
  assert.equal(audio.playCalls, playCalls, 'no new play() was requested');
  assert.equal(audio.paused, false);
  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(rows(harness)[0].classList.contains('is-current'), true);
  assert.equal(harness.byId('now-title').textContent, 'a');
  assert.deepEqual(queueTitles(harness, 'up-next-list'), ['c']);
});

test('queue panel: queueing the same track twice is reported, not duplicated', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);

  clickPlayNext(harness, 1);
  clickPlayNext(harness, 1);

  assert.equal(harness.byId('up-next-list').children.length, 1);
  assert.match(harness.byId('status').textContent, /already in the play queue/);
});

test('queue panel: next plays the queued track, then empties it and fills history', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  clickPlayNext(harness, 2);

  clickById(harness, 'next');

  assert.equal(harness.app.state.currentIndex, 2, 'the queued track wins over b');
  assert.deepEqual(queueTitles(harness, 'up-next-list'), []);
  assert.equal(queueEmptyNote(harness, 'up-next').hidden, false, 'the placeholder comes back');
  assert.deepEqual(queueTitles(harness, 'history-list'), ['a']);
  assert.equal(queueEmptyNote(harness, 'history').hidden, true);
  assert.equal(harness.byId('queue-toggle').textContent, 'Queue');
});

test('queue panel: a natural end drains the queue and records history', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  clickPlayNext(harness, 1); // b is queued behind a

  audio.ended = true;
  audio.paused = true;
  audio.emit('ended');

  assert.equal(harness.app.state.currentIndex, 1);
  assert.deepEqual(queueTitles(harness, 'up-next-list'), []);
  assert.deepEqual(queueTitles(harness, 'history-list'), ['a']);
});

test('queue panel: manual prev walks the history list back and repaints it', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  clickById(harness, 'next'); // a -> b, history [a]
  clickById(harness, 'next'); // b -> c, history [b, a]
  assert.deepEqual(queueTitles(harness, 'history-list'), ['b', 'a']);

  clickById(harness, 'prev');

  assert.equal(harness.app.state.currentIndex, 1, 'history wins over "the row before c"');
  assert.deepEqual(queueTitles(harness, 'history-list'), ['a'], 'the popped entry left the list');
});

test('queue panel: a queued jump can be undone with prev', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  clickPlayNext(harness, 2);
  clickById(harness, 'next');
  assert.deepEqual(queueTitles(harness, 'history-list'), ['a']);

  clickById(harness, 'prev');

  assert.equal(harness.app.state.currentIndex, 0, 'not b — the track we jumped from');
  assert.deepEqual(queueTitles(harness, 'history-list'), []);
});

test('queue panel: #clear-queue empties up next and keeps the history', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3']);
  clickRow(harness, 0);
  clickById(harness, 'next'); // history: [a]
  clickPlayNext(harness, 2);
  clickPlayNext(harness, 3);
  assert.equal(harness.byId('up-next-list').children.length, 2);

  const audio = primaryAudio(harness);
  const src = audio.src;
  clickById(harness, 'clear-queue');

  assert.deepEqual(Array.from(harness.app.state.upNext), []);
  assert.deepEqual(queueTitles(harness, 'up-next-list'), []);
  assert.equal(queueEmptyNote(harness, 'up-next').hidden, false);
  assert.deepEqual(Array.from(harness.app.state.history), [harness.app.state.tracks[0].id]);
  assert.deepEqual(queueTitles(harness, 'history-list'), ['a'], 'the history survives');
  assert.equal(audio.src, src, 'playback is untouched');
  assert.equal(audio.paused, false);
  assert.match(harness.byId('status').textContent, /Cleared 2 queued tracks/);
});

test('queue panel: #clear-queue on an empty queue says so', () => {
  const harness = createSandbox();

  clickById(harness, 'clear-queue');

  assert.deepEqual(queueTitles(harness, 'up-next-list'), []);
  assert.match(harness.byId('status').textContent, /already empty/);
});

test('queue panel: removing a queued track prunes the panel', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickPlayNext(harness, 1);
  assert.deepEqual(queueTitles(harness, 'up-next-list'), ['b']);

  clickRow(harness, 1, '.remove-track');

  assert.deepEqual(Array.from(harness.app.state.upNext), []);
  assert.deepEqual(queueTitles(harness, 'up-next-list'), []);
  assert.equal(queueEmptyNote(harness, 'up-next').hidden, false);
});

test('queue panel: stale ids are never rendered as ghosts', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);

  harness.app.state.upNext = ['gone', harness.app.state.tracks[1].id];
  harness.app.renderQueuePanel();

  assert.deepEqual(queueTitles(harness, 'up-next-list'), ['b']);
  assert.equal(harness.byId('up-next-list').getAttribute('data-count'), '1');
});

test('queue panel: the toggle expands and collapses it, Escape closes it', () => {
  const harness = createSandbox();
  const panel = harness.byId('queue-panel');
  const toggle = harness.byId('queue-toggle');

  clickById(harness, 'queue-toggle');
  assert.equal(panel.hidden, false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(toggle.classList.contains('is-active'), true);

  clickById(harness, 'queue-toggle');
  assert.equal(panel.hidden, true);
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');

  clickById(harness, 'queue-toggle');
  pressKey(harness, 'Escape');
  assert.equal(panel.hidden, true, 'Escape collapses the panel again');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
});

test('queue panel: the queue and history reset on reload', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  clickPlayNext(harness, 2);
  clickById(harness, 'next'); // history: [a]
  assert.equal(harness.byId('up-next-list').children.length, 0);
  assert.deepEqual(queueTitles(harness, 'history-list'), ['a']);
  await settle();

  const next = createSandbox({ indexedDb: idb.indexedDB });
  await settle();

  assert.equal(next.app.state.tracks.length, 3, 'the library itself is restored');
  assert.deepEqual(Array.from(next.app.state.upNext), []);
  assert.deepEqual(Array.from(next.app.state.history), []);
  assert.deepEqual(queueTitles(next, 'up-next-list'), []);
  assert.deepEqual(queueTitles(next, 'history-list'), []);
  assert.equal(queueEmptyNote(next, 'up-next').hidden, false);
  assert.equal(queueEmptyNote(next, 'history').hidden, false);
});

test('queue panel: a cleared library empties the panel too', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  clickPlayNext(harness, 2);
  clickById(harness, 'next');
  assert.equal(harness.byId('history-list').children.length, 1);

  clickById(harness, 'clear');

  assert.deepEqual(queueTitles(harness, 'up-next-list'), []);
  assert.deepEqual(queueTitles(harness, 'history-list'), []);
  assert.equal(harness.byId('queue-toggle').textContent, 'Queue');
});

test('js/app.js renders the queue panel from the in-memory queue state', () => {
  assert.match(appSource, /function renderQueuePanel\(\)/, 'one renderer for both lists');
  assert.match(appSource, /renderQueueList\(refs\.upNextList, state\.upNext/, 'up next comes from state.upNext');
  assert.match(appSource, /renderQueueList\(refs\.historyList, state\.history/, 'history comes from state.history');
  assert.match(appSource, /refs\.clearQueue\.addEventListener\('click'/, '#clear-queue is wired');
  assert.match(appSource, /closest\('\.play-next'\)/, 'rows carry a play-next action');
  assert.match(appSource, /function playNextTrack\(/, 'play-next only feeds the queue');
  assert.ok(
    !/localStorage[\s\S]{0,200}upNext/.test(appSource),
    'the play queue is never persisted'
  );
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

test('library: a stored blob that lost its MIME type gets the recorded type back', async () => {
  const idb = createFakeIndexedDb();
  // Safari has been known to hand back a blob without its type; the record keeps
  // the audio type, so the element still gets a sniffable blob.
  const untyped = { size: 4096, type: '' };
  idb.seed([
    { id: 'untyped', name: 'song.mp3', title: 'Song', artist: 'Artist', duration: 12, type: 'audio/mpeg', blob: untyped, coverBlob: null, order: 0 }
  ]);

  const retyped = createSandbox({ indexedDb: idb.indexedDB, blob: true });
  await tick();

  const track = retyped.app.state.tracks[0];
  const wrapped = retyped.objectUrls[0].value;
  assert.equal(wrapped instanceof retyped.box.Blob, true, 'the URL wraps a blob that knows its type');
  assert.equal(wrapped.type, 'audio/mpeg', 'with the type the record remembered');
  assert.equal(track.url, retyped.objectUrls[0].url);
  assert.equal(track.blob, untyped, 'the stored bytes are kept as they were');

  // Without a Blob constructor the stored bytes are used unchanged.
  const plain = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  const fallback = plain.app.state.tracks[0];
  assert.equal(fallback.blob, untyped);
  assert.equal(fallback.url, plain.objectUrls[0].url);
});

test('library: records with duplicate or missing order values keep their order', async () => {
  const idb = createFakeIndexedDb();
  idb.seed([
    storedTrack({ id: 'a', title: 'A', order: 1 }),
    storedTrack({ id: 'b', title: 'B', order: 1 }),
    { id: 'c', name: 'c.mp3', title: 'C', duration: 5, type: 'audio/mpeg', blob: fakeBlob(), coverBlob: null },
    storedTrack({ id: 'd', title: 'D', order: 0 })
  ]);

  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  // Ties keep the order IndexedDB returned them in, and a record without an
  // order falls back to its position rather than jumping to the front.
  assert.deepEqual(rowTitles(harness), ['D', 'A', 'B', 'C']);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.order), [0, 1, 2, 3]);
});

test('library: a restored library is saved again without losing its blobs', async () => {
  const idb = createFakeIndexedDb();
  const cover = fakeBlob(700, 'image/png');
  idb.seed([storedTrack({ id: 'a', title: 'Alpha', order: 0, coverBlob: cover })]);

  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  const track = harness.app.state.tracks[0];

  harness.app.saveLibrary();
  await tick();

  const [record] = idb.dump();
  assert.equal(idb.dump().length, 1, 'the record is rewritten, not duplicated');
  assert.equal(record.id, 'a');
  assert.equal(record.blob, track.blob, 'a restored track keeps the blob it was loaded from');
  assert.equal(record.coverBlob, track.coverBlob, 'and its cover art');
  assert.equal(record.duration, 120);
});

test('library: a closed connection is reopened by the next save', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  assert.equal(idb.state.opens.length, 1);

  harness.app.closeLibraryDb();
  assert.equal(idb.openConnectionCount(), 0, 'the connection was released');

  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  await tick();

  assert.equal(idb.state.opens.length >= 2, true, 'the database was opened again');
  assert.deepEqual(Array.from(idb.dump(), (record) => record.name), ['a.mp3']);
  assert.equal(harness.byId('status').classList.contains('is-error'), false);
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

test('storage: the meter is re-measured once the write lands', async () => {
  const idb = createFakeIndexedDb();
  // The browser only counts a blob once the transaction committed, so the
  // figure taken when the import started is stale.
  const harness = createSandbox({
    indexedDb: idb.indexedDB,
    estimate: () => ({ usage: idb.dump().length * 500, quota: 1000 })
  });
  await tick();
  assert.equal(harness.byId('storage-meter').getAttribute('aria-valuenow'), '0');

  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  await tick();

  assert.equal(idb.dump().length, 1, 'the record was written');
  assert.equal(harness.byId('storage-meter').getAttribute('aria-valuenow'), '50');
  assert.equal(meterText(harness).textContent, 'Used 500 B of 1000 B');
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

test('clear site data: a delete blocked by another tab never blocks playback', async () => {
  const idb = createFakeIndexedDb();
  const otherTab = createSandbox({ indexedDb: idb.indexedDB }); // holds a connection open
  await tick();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  await tick();

  clickById(harness, 'clear-site-data');
  await tick();
  assert.equal(idb.pendingDeletes(), 1, 'the delete is waiting for the other tab');
  assert.equal(harness.app.state.tracks.length, 0, 'the library is already empty');
  assert.equal(rows(harness).length, 0);

  // Everything keeps working while the delete waits.
  selectFiles(harness, [makeFile('fresh.mp3', 'audio/mpeg')]);
  await tick();
  assert.equal(rows(harness).length, 1);
  clickRow(harness, 0);
  assert.equal(primaryAudio(harness).playCalls, 1);

  otherTab.app.closeLibraryDb();
  await tick();
  assert.equal(idb.pendingDeletes(), 0, 'the delete ran once the connection was released');
  // The fresh import landed while the delete was still blocked. Once the old
  // database is gone, it is saved into a fresh one (same as a normal import
  // after clearing site data).
  assert.deepEqual(Array.from(idb.dump(), (record) => record.name), ['fresh.mp3']);
  assert.equal(harness.consoleErrors.length, 0);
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

test('clear: the emptied library stays empty after a reload', async () => {
  const idb = createFakeIndexedDb();
  idb.seed([
    storedTrack({ id: 'a', title: 'Alpha', order: 0 }),
    storedTrack({ id: 'b', title: 'Beta', order: 1 })
  ]);
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  assert.deepEqual(rowTitles(harness), ['Alpha', 'Beta']);

  clickById(harness, 'clear');
  await tick();
  assert.equal(idb.dump().length, 0, 'the store holds the emptied library');

  const next = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  assert.equal(rows(next).length, 0);
  assert.equal(next.byId('empty-state').hidden, false);
  assert.equal(next.app.state.tracks.length, 0);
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

/* =========================================================================
 * Cover art (best-effort extraction, never blocks import or playback)
 * ====================================================================== */

test('cover: an imported MP3 with an APIC frame keeps and persists its art', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  const file = makeBytesFile('with-art.mp3', 'audio/mpeg', id3WithCover());
  selectFiles(harness, [file]);
  await settle();

  const [track] = harness.app.state.tracks;
  assert.ok(track.coverBlob, 'the parsed picture is kept on the track');
  assert.equal(track.coverBlob.type, 'image/jpeg');
  assert.match(track.coverUrl, /^blob:test\//);
  const entry = harness.objectUrls.find((item) => item.value === track.coverBlob);
  assert.ok(entry, 'the cover blob got an object URL');
  assert.equal(track.coverUrl, entry.url);

  const [stored] = idb.dump();
  assert.equal(stored.coverBlob, track.coverBlob, 'the record persists coverBlob');
  assert.equal(stored.order, 0);

  // It is shown in the player bar only once the track is the current one.
  assert.equal(harness.byId('cover-art').hasAttribute('src'), false);
  clickRow(harness, 0);
  assert.equal(harness.byId('cover-art').getAttribute('src'), track.coverUrl);
  assert.match(harness.byId('cover-art').getAttribute('alt'), /cover$/);
  assert.deepEqual(harness.consoleErrors, []);
});

test('cover: an M4A covr atom is read as well', async () => {
  const harness = createSandbox();
  selectFiles(harness, [makeBytesFile('song.m4a', 'audio/mp4', mp4WithCover())]);
  await settle();

  const [track] = harness.app.state.tracks;
  assert.ok(track.coverBlob);
  assert.equal(track.coverBlob.type, 'image/png');
  assert.match(track.coverUrl, /^blob:test\//);
  assert.deepEqual(harness.consoleErrors, []);
});

test('cover: files without art keep the placeholder and stay quiet', async () => {
  const harness = createSandbox();
  const garbage = new Uint8Array(64).fill(0x09);
  selectFiles(harness, [
    makeBytesFile('plain.mp3', 'audio/mpeg', garbage),
    makeBytesFile('tiny.wav', 'audio/wav', new Uint8Array([1, 2, 3]))
  ]);
  await settle();

  for (const track of harness.app.state.tracks) {
    assert.equal(track.coverBlob, null);
    assert.equal(track.coverUrl, null);
  }
  clickRow(harness, 0);
  assert.equal(harness.byId('cover-art').hasAttribute('src'), false,
    'no src means the CSS placeholder shows');
  assert.equal(harness.byId('cover-art').getAttribute('alt'), '');
  assert.deepEqual(harness.consoleErrors, []);
  assert.match(harness.byId('status').textContent, /Added 2 tracks/);
});

test('cover: extraction is asynchronous and never blocks playback', async () => {
  const harness = createSandbox();
  const pendingRead = deferred();
  const file = makeBytesFile('slow.mp3', 'audio/mpeg', () => pendingRead.promise);

  selectFiles(harness, [file]);
  assert.equal(harness.app.state.tracks[0].coverUrl, null, 'nothing is extracted yet');

  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  assert.equal(audio.playCalls, 1, 'playback starts while the scan is pending');
  assert.equal(file.readCalls, 1, 'the scan did start');
  assert.equal(harness.byId('now-title').textContent, 'slow');

  pendingRead.resolve(id3WithCover());
  await settle();

  const [track] = harness.app.state.tracks;
  assert.match(track.coverUrl, /^blob:test\//);
  assert.equal(harness.byId('cover-art').getAttribute('src'), track.coverUrl,
    'the current track picks up its late cover');
  assert.equal(audio.playCalls, 1, 'and playback was never restarted');
});

test('cover: a stale cover for the current track refreshes Media Session artwork', async () => {
  const harness = createSandbox({ mediaSession: true });
  const pendingRead = deferred();
  selectFiles(harness, [makeBytesFile('lock.mp3', 'audio/mpeg', () => pendingRead.promise)]);
  clickRow(harness, 0);

  assert.deepEqual(harness.mediaSession.metadata.artwork, []);
  pendingRead.resolve(id3WithCover());
  await settle();

  const [track] = harness.app.state.tracks;
  assert.equal(harness.mediaSession.metadata.artwork.length, 1);
  assert.equal(harness.mediaSession.metadata.artwork[0].src, track.coverUrl);
});

test('cover: a failed, throwing or missing read is a quiet no-op', async () => {
  const harness = createSandbox();
  const rejecting = makeBytesFile('a.mp3', 'audio/mpeg', () => Promise.reject(new Error('read failed')));
  const throwing = makeFile('b.mp3', 'audio/mpeg');
  throwing.arrayBuffer = () => {
    throw new Error('arrayBuffer exploded');
  };
  const legacy = makeFile('c.mp3', 'audio/mpeg'); // no arrayBuffer, no FileReader

  selectFiles(harness, [rejecting, throwing, legacy]);
  await settle();
  await settle();

  assert.equal(harness.app.state.tracks.length, 3);
  for (const track of harness.app.state.tracks) {
    assert.equal(track.coverUrl, null);
  }
  assert.deepEqual(harness.consoleErrors, []);
  assert.equal(harness.byId('status').classList.contains('is-error'), false);
  assert.equal(harness.app.getCoverQueueLength(), 0, 'no scan slot leaked');
});

test('cover: at most two scans run at once and the queue drains', async () => {
  const harness = createSandbox();
  const reads = [deferred(), deferred(), deferred()];
  const files = reads.map((read, index) =>
    makeBytesFile('scan-' + index + '.mp3', 'audio/mpeg', () => read.promise));

  selectFiles(harness, files);
  assert.equal(harness.app.getCoverQueueLength(), 3);
  assert.equal(files[0].readCalls, 1);
  assert.equal(files[1].readCalls, 1);
  assert.equal(files[2].readCalls, 0, 'the third scan waits for a free slot');

  reads[0].resolve(id3WithCover());
  await settle();
  assert.equal(files[2].readCalls, 1, 'a finished scan frees its slot');
  assert.equal(harness.app.getCoverQueueLength(), 2);

  reads[1].resolve(null);
  reads[2].resolve(null);
  await settle();
  assert.equal(harness.app.getCoverQueueLength(), 0);
  assert.equal(harness.app.state.tracks[0].coverBlob !== null, true);
  assert.equal(harness.app.state.tracks[2].coverBlob, null);
});

test('cover: a track that left the library never gets a cover', async () => {
  const harness = createSandbox();
  const pendingRead = deferred();
  const file = makeBytesFile('gone.mp3', 'audio/mpeg', () => pendingRead.promise);

  selectFiles(harness, [file]);
  const urlsBefore = harness.objectUrls.length;
  const [track] = harness.app.state.tracks;

  // What #clear (and T11's remove) does: the track is no longer in the library.
  harness.app.clearLibrary();
  pendingRead.resolve(id3WithCover());
  await settle();

  assert.equal(track.coverBlob, null);
  assert.equal(track.coverUrl, null);
  assert.equal(harness.objectUrls.length, urlsBefore, 'no object URL was created');
  assert.deepEqual(harness.consoleErrors, []);
});

test('cover: a track removed by index never gets a cover either', async () => {
  const harness = createSandbox();
  const pendingRead = deferred();
  selectFiles(harness, [
    makeBytesFile('first.mp3', 'audio/mpeg', () => pendingRead.promise),
    makeFile('second.mp3', 'audio/mpeg')
  ]);
  const [track] = harness.app.state.tracks;
  const urlsBefore = harness.objectUrls.length;

  harness.app.state.tracks.splice(0, 1); // removed while its scan was running
  pendingRead.resolve(id3WithCover());
  await settle();

  assert.equal(track.coverUrl, null);
  assert.equal(harness.objectUrls.length, urlsBefore);
});

test('cover: a track that already has art is not read again', async () => {
  const harness = createSandbox();
  const file = makeBytesFile('again.mp3', 'audio/mpeg', id3WithCover());
  const result = await harness.app.extractCoverForTrack({
    id: 'existing',
    coverBlob: fakeBlob(10, 'image/png'),
    file
  });

  assert.equal(result, false);
  assert.equal(file.readCalls, 0, 'no pointless file read');
});

test('cover: the stored cover art comes back after a reload', async () => {
  const idb = createFakeIndexedDb();
  const first = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  selectFiles(first, [makeBytesFile('kept.mp3', 'audio/mpeg', id3WithCover())]);
  await settle();
  assert.ok(idb.dump()[0].coverBlob, 'the cover reached IndexedDB');

  const second = createSandbox({ indexedDb: idb.indexedDB });
  await settle();

  const [track] = second.app.state.tracks;
  assert.ok(track.coverBlob, 'the restored track has its cover blob');
  assert.match(track.coverUrl, /^blob:test\//);

  clickRow(second, 0);
  assert.equal(second.byId('cover-art').getAttribute('src'), track.coverUrl);
});

test('cover: a background track keeps its art without touching the player bar', async () => {
  const harness = createSandbox();
  const pendingRead = deferred();
  selectFiles(harness, [
    makeFile('current.mp3', 'audio/mpeg'), // current track, no art at all
    makeBytesFile('later.mp3', 'audio/mpeg', () => pendingRead.promise)
  ]);

  clickRow(harness, 0);
  assert.equal(harness.byId('now-title').textContent, 'current');

  pendingRead.resolve(id3WithCover());
  await settle();

  const [, later] = harness.app.state.tracks;
  assert.ok(later.coverBlob, 'the background track kept its parsed art');
  assert.match(later.coverUrl, /^blob:test\//);
  assert.equal(harness.byId('cover-art').hasAttribute('src'), false,
    'the player bar still belongs to the current track');
  assert.equal(harness.byId('cover-art').getAttribute('alt'), '');
  assert.deepEqual(harness.consoleErrors, []);
});

test('cover: switching from an art track back to a plain one restores the placeholder', async () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeBytesFile('art.mp3', 'audio/mpeg', id3WithCover()),
    makeFile('plain.mp3', 'audio/mpeg')
  ]);
  await settle();

  clickRow(harness, 0);
  const artUrl = harness.app.state.tracks[0].coverUrl;
  assert.equal(harness.byId('cover-art').getAttribute('src'), artUrl);

  clickRow(harness, 1);
  assert.equal(harness.byId('cover-art').hasAttribute('src'), false,
    'no src means the CSS placeholder glyph shows');
  assert.equal(harness.byId('cover-art').getAttribute('alt'), '');
  assert.equal(harness.app.state.tracks[0].coverUrl, artUrl, 'the other track keeps its art');
});

/* =========================================================================
 * Visualizer (one AudioContext, one analyser, one source per element)
 * ====================================================================== */

test('visualizer: nothing is created before the user starts playback', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);

  assert.equal(harness.audioContexts.length, 0, 'no AudioContext on load or import');
  assert.equal(harness.app.getAudioGraph(), null);
  assert.equal(harness.app.getMediaSourceCount(), 0);
  assert.equal(harness.pendingFrames().length, 0, 'nothing animates while idle');

  const idle = takeBarHeights(harness);
  assert.equal(idle.length, 28, 'the idle baseline is already painted');
  assert.equal(new Set(idle).size, 1, 'a flat baseline');
});

test('visualizer: playback builds one context, one analyser and one source', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);

  assert.equal(harness.audioContexts.length, 1, 'exactly one AudioContext');
  const [context] = harness.audioContexts;
  assert.equal(context.analysers.length, 1, 'exactly one AnalyserNode');
  const [analyser] = context.analysers;
  assert.equal(analyser.fftSize, 256);
  assert.deepEqual(analyser.connectCalls, [context.destination], 'the analyser feeds the speakers');

  const audio = primaryAudio(harness);
  assert.equal(context.mediaElementSources.length, 1);
  assert.equal(context.mediaElementSources[0].element, audio);
  assert.deepEqual(context.mediaElementSources[0].connectCalls, [analyser]);
  assert.equal(harness.app.getActiveSourceElement(), audio);
  assert.equal(harness.app.getMediaSourceCount(), 1);
  assert.equal(harness.pendingFrames().length, 1, 'the animation loop is running');
});

test('visualizer: bars animate while playing and idle when paused', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  const [context] = harness.audioContexts;
  const [analyser] = context.analysers;

  analyser.tone = 1;
  canvasContext(harness).reset(); // drop the baseline frame drawn on selection
  assert.equal(flushFrames(harness, 1), 1);
  const firstFrame = takeBarHeights(harness);
  assert.equal(firstFrame.length, 28);
  assert.ok(new Set(firstFrame).size > 1, 'the bars follow the spectrum');
  assert.equal(harness.pendingFrames().length, 1, 'the next frame is queued');

  analyser.tone = 5;
  assert.equal(flushFrames(harness, 1), 1);
  const secondFrame = takeBarHeights(harness);
  assert.notDeepEqual(secondFrame, firstFrame, 'a new frame moves the bars');

  // Pause: the loop stops and the canvas falls back to its idle baseline.
  audio.pause();
  audio.emit('pause');
  assert.equal(harness.pendingFrames().length, 0, 'no frames while paused');
  const idle = takeBarHeights(harness);
  assert.equal(idle.length, 28);
  assert.equal(new Set(idle).size, 1, 'a flat baseline while paused');

  // Resume: the loop starts again.
  harness.app.togglePlayPause();
  assert.equal(audio.playCalls, 2);
  assert.equal(harness.pendingFrames().length, 1);
  assert.equal(flushFrames(harness, 1), 1);
  assert.ok(new Set(takeBarHeights(harness)).size > 1);
});

test('visualizer: a new active element reuses the context and the analyser', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);

  const [context] = harness.audioContexts;
  const [analyser] = context.analysers;
  const firstAudio = primaryAudio(harness);
  const firstSource = context.mediaElementSources[0];

  // The second element a crossfade would use.
  const secondAudio = new harness.box.Audio();

  assert.equal(harness.app.setupVisualizerFor(secondAudio), true);
  assert.equal(harness.audioContexts.length, 1, 'the AudioContext is reused');
  assert.equal(context.analysers.length, 1, 'the AnalyserNode is reused');
  assert.equal(context.mediaElementSources.length, 2, 'one source per element');
  assert.equal(firstSource.disconnectCalls, 1, 'the previous active source is disconnected');
  assert.equal(context.mediaElementSources[1].connectCalls.at(-1), analyser);
  assert.equal(harness.app.getActiveSourceElement(), secondAudio);
  assert.equal(harness.app.getMediaSourceCount(), 2);
  assert.equal(harness.app.getActiveSourceElement() === firstAudio, false);

  // Asking again for the element that is already active is a no-op.
  assert.equal(harness.app.setupVisualizerFor(secondAudio), true);
  assert.equal(context.mediaElementSources.length, 2, 'never a second source');
  assert.equal(firstSource.disconnectCalls, 1, 'the released source is not cut twice');
  assert.equal(context.mediaElementSources[1].connectCalls.length, 1,
    'the already connected source is not wired to the analyser twice');

  // The play path never disconnects the element it is about to play.
  const secondSource = context.mediaElementSources[1];
  const connectsBefore = secondSource.connectCalls.length;
  assert.equal(harness.app.ensureVisualizerFor(secondAudio), true);
  assert.equal(secondSource.disconnectCalls, 0);
  assert.equal(context.mediaElementSources.length, 2);
  assert.equal(secondSource.connectCalls.length, connectsBefore, 'it stays connected');
});

test('visualizer: a crossfade plays both elements on one context and one source each', () => {
  const harness = createSandbox();
  selectFiles(harness, [
    makeFile('a.mp3', 'audio/mpeg'),
    makeFile('b.mp3', 'audio/mpeg')
  ]);
  clickRow(harness, 0);

  const outgoing = primaryAudio(harness);
  const [context] = harness.audioContexts;
  const [analyser] = context.analysers;
  const [outgoingSource] = context.mediaElementSources;

  clickRow(harness, 1);

  // While the fade runs both elements are audible, each on its own source.
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(context.mediaElementSources.length, 2, 'the incoming element gets a source');
  assert.equal(context.mediaElementSources[1].element !== outgoing, true);
  assert.equal(context.mediaElementSources[1].connectCalls.at(-1), analyser);
  assert.equal(outgoingSource.disconnectCalls, 0, 'the outgoing element stays audible mid-fade');

  completeCrossfade(harness);

  // When the fade ends the outgoing element is released and its source cut.
  assert.equal(outgoingSource.disconnectCalls, 1, 'the outgoing source is disconnected once');
  assert.equal(harness.audioContexts.length, 1, 'still exactly one AudioContext');
  assert.equal(context.analysers.length, 1, 'still exactly one AnalyserNode');
  assert.equal(
    new Set(context.mediaElementSources.map((source) => source.element)).size,
    context.mediaElementSources.length,
    'never a second source for the same element'
  );
  assert.equal(harness.audios.filter((element) => element.preload === 'auto').length, 1,
    'one active element after the fade');
  assert.equal(harness.app.getActiveSourceElement(), primaryAudio(harness));
  assert.equal(harness.pendingFrames().length, 1, 'the animation loop keeps running');
});

test('visualizer: a media error returns the canvas to the idle baseline', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('broken.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);

  const audio = primaryAudio(harness);
  assert.equal(harness.pendingFrames().length, 1, 'animating before the error');

  canvasContext(harness).reset();
  audio.error = { code: 4, message: 'MEDIA_ELEMENT_ERROR: Format error' };
  audio.emit('error');

  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.pendingFrames().length, 0, 'no frames are queued for a failed element');
  const heights = takeBarHeights(harness);
  assert.ok(heights.length > 0);
  assert.equal(new Set(heights).size, 1, 'a flat baseline instead of spinning');
});

test('visualizer: a closed context turns the visualizer off, never a second one', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);

  assert.equal(harness.app.getAudioGraph() !== null, true, 'the graph exists while playing');
  const [context] = harness.audioContexts;
  context.state = 'closed'; // a context the page (or the browser) shut down

  assert.equal(harness.app.setupVisualizerFor(new harness.box.Audio()), false);
  assert.equal(harness.audioContexts.length, 1, 'a second AudioContext is never created');
  assert.equal(harness.app.getMediaSourceCount(), 1, 'and no extra source either');

  // Playback keeps working: the play path only refuses to animate.
  harness.app.pausePlayback();
  harness.app.togglePlayPause();
  assert.equal(primaryAudio(harness).playCalls, 2);
  assert.deepEqual(harness.consoleErrors, []);
});

test('visualizer: the outgoing source survives a crossfade until it is released', () => {
  const harness = createSandbox();
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);

  const [context] = harness.audioContexts;
  const [analyser] = context.analysers;
  const firstAudio = primaryAudio(harness);
  const firstSource = context.mediaElementSources[0];

  const secondAudio = new harness.box.Audio();
  assert.equal(harness.app.setupVisualizerFor(secondAudio, { keepPrevious: true }), true);
  assert.equal(firstSource.disconnectCalls, 0, 'the outgoing element stays audible');
  assert.equal(context.mediaElementSources[1].connectCalls.at(-1), analyser);
  assert.equal(harness.app.getActiveSourceElement(), secondAudio);

  // The fade is over: release the outgoing element.
  assert.equal(harness.app.disconnectVisualizerSource(firstAudio), true);
  assert.equal(firstSource.disconnectCalls, 1);
  assert.equal(harness.app.disconnectVisualizerSource(firstAudio), true);
  assert.equal(firstSource.disconnectCalls, 2, 'disconnecting twice is harmless');

  // Re-arming the first element reuses its one source instead of creating another.
  assert.equal(harness.app.setupVisualizerFor(firstAudio), true);
  assert.equal(context.mediaElementSources.length, 2);
  assert.equal(harness.audioContexts.length, 1);
  assert.equal(harness.app.getActiveSourceElement(), firstAudio);
  assert.ok(firstSource.connectCalls.length >= 2);
});

test('visualizer: a browser without Web Audio still plays and paints the baseline', () => {
  const harness = createSandbox({ audioContext: 'none' });
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);

  assert.equal(primaryAudio(harness).playCalls, 1, 'playback is untouched');
  assert.equal(harness.app.getAudioGraph(), null);
  assert.equal(harness.app.getMediaSourceCount(), 0);
  assert.equal(flushFrames(harness, 1), 0, 'nothing was scheduled to animate');
  assert.equal(new Set(takeBarHeights(harness)).size, 1);
  assert.deepEqual(harness.consoleErrors, []);
});

test('visualizer: a refusing AudioContext constructor never breaks playback', () => {
  const harness = createSandbox({ audioContextThrows: true });
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);

  assert.equal(primaryAudio(harness).playCalls, 1);
  assert.equal(harness.audioContexts.length, 0);
  assert.equal(harness.app.getAudioGraph(), null);
  assert.deepEqual(harness.consoleErrors, []);
});

test('visualizer: a suspended context is resumed when playback starts', () => {
  const harness = createSandbox({ audioContextState: 'suspended' });
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);

  const [context] = harness.audioContexts;
  assert.ok(context.resumeCalls >= 1, 'a silent suspended context is woken up');
  assert.equal(context.state, 'running');
});

test('visualizer: an interrupted (iOS) context is resumed too', () => {
  const harness = createSandbox({ audioContextState: 'interrupted' });
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);

  const [context] = harness.audioContexts;
  assert.ok(context.resumeCalls >= 1, 'Safari reports interruptions as "interrupted"');
  assert.equal(context.state, 'running');
  assert.equal(harness.pendingFrames().length, 1, 'and the bars animate again');
});

test('visualizer: the canvas is sized from the CSS box on HiDPI screens', () => {
  const harness = createSandbox();
  harness.box.devicePixelRatio = 2;
  const canvas = harness.byId('visualizer');
  canvas.clientWidth = 200;
  canvas.clientHeight = 44;

  canvasContext(harness).reset(); // only the frame syncVisualizer draws counts
  harness.app.syncVisualizer();

  assert.equal(canvas.width, 400);
  assert.equal(canvas.height, 88);
  const bars = canvasContext(harness).fillRectCalls;
  assert.equal(bars.length, 28);
  for (const bar of bars) {
    assert.ok(bar.x >= 0 && bar.x + bar.width <= 400, 'bars stay inside the canvas');
    assert.ok(bar.y >= 0 && bar.y + bar.height <= 88);
  }
});

test('visualizer: the bars are painted with the theme accent read from the cascade', () => {
  const asked = [];
  const harness = createSandbox({
    getComputedStyle: () => ({
      getPropertyValue(name) {
        asked.push(name);
        return name === '--accent' ? ' #c23b22 ' : '';
      },
      color: 'rgb(35, 27, 21)'
    })
  });
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);

  assert.equal(flushFrames(harness, 1), 1);
  assert.equal(canvasContext(harness).fillStyle, '#c23b22',
    'the bars use the accent token, not a colour of their own');
  assert.ok(asked.includes('--accent'),
    'the accent comes from the document root custom properties');
});

test('visualizer: an unresolvable accent falls back to the inherited ink, not a hard-coded colour', () => {
  const harness = createSandbox({
    getComputedStyle: (el) => ({
      getPropertyValue: () => '',
      // The canvas inherits the theme's text colour from the cascade.
      color: el ? 'rgb(35, 27, 21)' : ''
    })
  });
  selectFiles(harness, [makeFile('a.mp3', 'audio/mpeg')]);
  clickRow(harness, 0);

  assert.equal(flushFrames(harness, 1), 1);
  assert.equal(canvasContext(harness).fillStyle, 'rgb(35, 27, 21)',
    'the fallback is still a look colour, resolved from the page');
  // The stylesheet is the only place a colour is written: js/app.js has none.
  assert.doesNotMatch(appSource, /#[0-9a-f]{3,8}\b/i, 'no hex colour literal in js/app.js');
  assert.doesNotMatch(appSource, /\b(?:rgba?|hsla?)\s*\(/i, 'no rgb()/hsl() literal in js/app.js');
});

/* =========================================================================
 * Static contract for the cover art and visualizer wiring
 * ====================================================================== */

test('js/app.js extracts cover art from the file bytes with the pure parser', () => {
  assert.match(appSource, /arrayBuffer\(\)/, 'the file bytes are read with arrayBuffer()');
  assert.match(appSource, /core\.extractCoverArtFromBytes\(/);
  assert.match(appSource, /\.coverBlob = blob;/, 'the blob is kept on the track');
  assert.match(appSource, /\.coverUrl = url;/, 'the blob gets an object URL');
  assert.match(appSource, /coverBlob: track\.coverBlob \|\| null/, 'the record persists the cover');
  assert.match(appSource, /queueCoverExtraction\(/, 'imports queue a scan');
  assert.ok(!/FileReader[\s\S]{0,200}readAsDataURL/.test(appSource), 'no data URLs are created');
});

test('js/app.js draws the visualizer from one audio graph and never decodes audio', () => {
  assert.ok(!/decodeAudioData/.test(appSource), 'no decodeAudioData anywhere');
  assert.ok(!/createBufferSource|AudioBufferSourceNode/.test(appSource), 'no buffer sources');
  assert.match(appSource, /VISUALIZER_FFT_SIZE = 256/);
  assert.match(appSource, /analyser\.fftSize = VISUALIZER_FFT_SIZE/);
  assert.match(appSource, /analyser\.connect\(context\.destination\)/);
  assert.equal((appSource.match(/createMediaElementSource\(/g) || []).length, 1,
    'one call site for MediaElementSources');
  assert.equal((appSource.match(/createAnalyser\(/g) || []).length, 1, 'one call site for the analyser');
  assert.equal((appSource.match(/new Ctor\(\)/g) || []).length, 1, 'one call site for the AudioContext');
  assert.match(appSource, /var mediaSources = new Map\(\)/, 'sources are keyed by element');
  assert.match(appSource, /requestAnimationFrame/, 'the bars are drawn on rAF');
  assert.ok(!/AudioContext[\s\S]{0,80}decodeAudioData/.test(appSource));
});

/* =========================================================================
 * Playlist editing: drag reordering, removal, search and .m3u (T11)
 * ====================================================================== */

test('editing: every row is draggable and carries a .remove-track action', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);

  const [first, second] = rows(harness);
  assert.equal(first.getAttribute('draggable'), 'true');
  assert.equal(second.getAttribute('draggable'), 'true');
  assert.equal(first.getAttribute('data-index'), '0');
  assert.equal(second.getAttribute('data-index'), '1');

  const remove = first.querySelector('.remove-track');
  assert.ok(remove, 'the row exposes a remove button');
  assert.equal(remove.getAttribute('type'), 'button');
  assert.equal(remove.getAttribute('aria-label'), 'Remove a');
  assert.match(remove.className, /row-action/);
});

test('reorder: dragging a row down moves the track and renumbers the order', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  const ids = Array.from(tracks, (track) => track.id);

  dragRow(harness, 0, 2, 'after'); // a lands below c

  assert.deepEqual(rowTitles(harness), ['b', 'c', 'a']);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.title), ['b', 'c', 'a']);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.order), [0, 1, 2]);
  assert.deepEqual(rowIds(harness), [ids[1], ids[2], ids[0]], 'the same track objects moved');
  assert.deepEqual(
    rows(harness).map((row) => row.querySelector('.track-index').textContent),
    ['1', '2', '3']
  );
  assert.match(harness.byId('status').textContent, /Moved "a" to position 3/);
  assert.equal(harness.byId('status').classList.contains('is-error'), false);
  assert.equal(rows(harness).some((row) => row.classList.contains('is-dragging')), false);
  assert.equal(rows(harness).some((row) => row.classList.contains('is-drop-target')), false);
});

test('reorder: dragging a row up drops it above the target', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);

  dragRow(harness, 2, 0, 'before');

  assert.deepEqual(rowTitles(harness), ['c', 'a', 'b']);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.order), [0, 1, 2]);
});

test('reorder: dropping a row back onto itself changes nothing', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  harness.byId('status').textContent = '';

  dragRow(harness, 1, 1, 'before'); // "before b" is where b already is
  dragRow(harness, 1, 0, 'after'); // "after a" is also where b already is

  assert.deepEqual(rowTitles(harness), ['a', 'b', 'c']);
  assert.equal(harness.byId('status').textContent, '', 'no move, no status message');
});

test('reorder: a drop on the space below the last row moves the track to the end', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);

  const source = rows(harness)[0];
  const transfer = { types: ['text/plain'], setData() {}, getData() { return ''; } };
  const list = harness.byId('playlist');
  list.dispatchEvent({ type: 'dragstart', target: source, dataTransfer: transfer });
  list.dispatchEvent({ type: 'dragover', target: list, dataTransfer: transfer, clientY: 900 });
  list.dispatchEvent({ type: 'drop', target: list, dataTransfer: transfer, clientY: 900 });
  list.dispatchEvent({ type: 'dragend', target: source, dataTransfer: transfer });

  assert.deepEqual(rowTitles(harness), ['b', 'c', 'a']);
});

test('reorder: OS file drags are left to the importer and never reorder rows', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);

  // A Files drag: the importer handles it, the reorder handlers do nothing.
  const transfer = { types: ['Files'], files: [], setData() {}, getData() { return ''; } };
  const list = harness.byId('playlist');
  list.dispatchEvent({ type: 'dragover', target: rows(harness)[0], dataTransfer: transfer, clientY: 900 });
  list.dispatchEvent({ type: 'drop', target: rows(harness)[0], dataTransfer: transfer, clientY: 900 });

  assert.deepEqual(rowTitles(harness), ['a', 'b']);
});

test('reorder: a drag that ends without a drop leaves the order alone', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  const source = rows(harness)[0];

  harness.byId('playlist').dispatchEvent({ type: 'dragstart', target: source, dataTransfer: { types: [], setData() {} } });
  harness.byId('playlist').dispatchEvent({ type: 'dragend', target: source });

  assert.deepEqual(rowTitles(harness), ['a', 'b', 'c']);
  assert.equal(source.classList.contains('is-dragging'), false, 'the drag state is cleared');
});

test('reorder: the new order is persisted and survives a reload', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  selectFiles(harness, [
    makeFile('a.mp3', 'audio/mpeg'),
    makeFile('b.mp3', 'audio/mpeg'),
    makeFile('c.mp3', 'audio/mpeg')
  ]);
  await tick();

  dragRow(harness, 2, 0, 'before');
  await settle();

  const stored = idb.dump();
  assert.deepEqual(Array.from(stored, (record) => record.name).sort(), ['a.mp3', 'b.mp3', 'c.mp3']);
  const byOrder = stored.slice().sort((left, right) => left.order - right.order);
  assert.deepEqual(Array.from(byOrder, (record) => record.name), ['c.mp3', 'a.mp3', 'b.mp3']);

  const next = createSandbox({ indexedDb: idb.indexedDB });
  await settle();
  assert.deepEqual(rowTitles(next), ['c', 'a', 'b']);
  assert.deepEqual(Array.from(next.app.state.tracks, (track) => track.order), [0, 1, 2]);
});

test('reorder: the shuffle permutation stays valid after a move', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3', 'd.mp3']);
  harness.app.setShuffle(true, { silent: true });

  dragRow(harness, 3, 0, 'before');

  const order = Array.from(harness.app.state.shuffledOrder).sort((left, right) => left - right);
  assert.deepEqual(order, [0, 1, 2, 3], 'still a permutation of the library');
});

test('reorder: the highlight and current index follow the moved track', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0); // play a
  const audio = primaryAudio(harness);
  const url = audio.src;

  dragRow(harness, 0, 2, 'after'); // a moves to the end

  assert.equal(harness.app.state.currentIndex, 2);
  assert.equal(harness.app.state.tracks[2].title, 'a');
  assert.equal(audio.src, url, 'the audio element is untouched');
  assert.equal(audio.paused, false, 'playback continues');
  assert.equal(rows(harness)[2].classList.contains('is-current'), true);
  assert.equal(rows(harness)[0].classList.contains('is-current'), false);
});

test('remove: the row action drops the track, revokes its URLs and renumbers', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  const removedUrl = tracks[1].url;
  const keptUrl = tracks[0].url;

  clickRow(harness, 1, '.remove-track');

  assert.deepEqual(rowTitles(harness), ['a', 'c']);
  assert.equal(harness.app.state.tracks.length, 2);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.order), [0, 1]);
  assert.deepEqual(harness.revoked, [removedUrl], 'the audio URL is revoked');
  assert.ok(harness.revoked.indexOf(keptUrl) < 0, 'the surviving track keeps its URL');
  assert.equal(harness.byId('empty-state').hidden, true);
  assert.match(harness.byId('status').textContent, /Removed "b"/);
  assert.equal(harness.app.state.currentIndex, -1, 'nothing was selected');
  assert.equal(primaryAudio(harness), null, 'removing never starts playback');
});

test('remove: the stored record is deleted from IndexedDB', async () => {
  const idb = createFakeIndexedDb();
  idb.seed([
    storedTrack({ id: 'a', name: 'a.mp3', title: 'Alpha', order: 0 }),
    storedTrack({ id: 'b', name: 'b.mp3', title: 'Beta', order: 1 }),
    storedTrack({ id: 'c', name: 'c.mp3', title: 'Gamma', order: 2 })
  ]);
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await settle();
  assert.equal(idb.dump().length, 3);

  clickRow(harness, 1, '.remove-track'); // remove Beta
  await settle();

  const stored = idb.dump();
  assert.deepEqual(Array.from(stored, (record) => record.title), ['Alpha', 'Gamma']);
  assert.deepEqual(
    stored.slice().sort((left, right) => left.order - right.order).map((record) => record.order),
    [0, 1]
  );

  const next = createSandbox({ indexedDb: idb.indexedDB });
  await settle();
  assert.deepEqual(rowTitles(next), ['Alpha', 'Gamma'], 'the removal survived the reload');
});

test('remove: the current track stops playback and clears the player bar', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);
  assert.equal(audio.paused, false);

  clickRow(harness, 0, '.remove-track');

  assert.equal(audio.paused, true, 'the element was paused');
  assert.equal(audio.srcRemoved, true, 'the revoked media was released');
  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.app.state.currentIndex, -1);
  assert.equal(harness.app.state.tracks[0].id, harness.app.state.tracks[0].id);
  assert.equal(rowTitles(harness).length, 1);
  assert.equal(harness.byId('now-title').textContent, 'Nothing playing');
  assert.equal(harness.byId('now-artist').textContent, '\u2014');
  assert.equal(harness.byId('cover-art').hasAttribute('src'), false);
  assert.equal(harness.byId('play-pause').getAttribute('aria-pressed'), 'false');
  assert.equal(harness.byId('play-pause').classList.contains('is-playing'), false);
  assert.equal(harness.byId('current-time').textContent, '0:00');
  assert.equal(harness.byId('duration').textContent, '0:00');
  assert.equal(harness.byId('seek').value, '0');
  assert.equal(rows(harness)[0].classList.contains('is-current'), false);
});

test('remove: deleting another track keeps playing and keeps the highlight right', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 2); // play c
  const audio = primaryAudio(harness);
  const url = audio.src;

  clickRow(harness, 0, '.remove-track'); // remove a

  assert.equal(audio.paused, false, 'playback continues');
  assert.equal(audio.src, url, 'the current source is untouched');
  assert.equal(harness.app.state.currentIndex, 1, 'c moved up one row');
  assert.equal(harness.app.state.tracks[1].title, 'c');
  assert.equal(rows(harness)[1].classList.contains('is-current'), true);
  assert.equal(harness.byId('now-title').textContent, 'c');
});

test('remove: removing the last track shows the empty state', () => {
  const harness = createSandbox();
  importTracks(harness, ['only.mp3']);

  clickRow(harness, 0, '.remove-track');

  assert.equal(rows(harness).length, 0);
  assert.equal(harness.app.state.tracks.length, 0);
  assert.equal(harness.byId('empty-state').hidden, false);
  assert.match(harness.byId('status').textContent, /The playlist is empty/);
});

test('remove: the queue and history entries for that track are pruned', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  harness.app.enqueueUpNext(tracks[1].id, 'end');
  harness.app.recordPlayedTrack(tracks[1].id);
  assert.deepEqual(Array.from(harness.app.state.upNext), [tracks[1].id]);
  assert.deepEqual(Array.from(harness.app.state.history), [tracks[1].id]);

  clickRow(harness, 1, '.remove-track');

  assert.deepEqual(Array.from(harness.app.state.upNext), []);
  assert.deepEqual(Array.from(harness.app.state.history), []);
});

test('remove: a track with cover art revokes the cover URL as well', async () => {
  const idb = createFakeIndexedDb();
  idb.seed([
    storedTrack({ id: 'a', coverBlob: fakeBlob(300, 'image/png'), title: 'Alpha', order: 0 }),
    storedTrack({ id: 'b', title: 'Beta', order: 1 })
  ]);
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await settle();

  const track = harness.app.state.tracks[0];
  const liveUrls = [track.coverUrl, track.url];
  assert.ok(track.coverUrl && track.url);
  clickRow(harness, 0, '.remove-track');

  assert.deepEqual(harness.revoked.slice().sort(), liveUrls.slice().sort());
  await settle();
  const stored = idb.dump();
  assert.deepEqual(Array.from(stored, (record) => record.title), ['Beta']);
});

test('remove: a stale remove click (no matching row) is a quiet no-op', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3']);

  const row = rows(harness)[0];
  const orphanButton = harness.doc.createElement('button');
  orphanButton.className = 'remove-track';
  orphanButton.setAttribute('data-track-id', 'missing-id');

  const handled = harness.app.removeTrackById('missing-id');
  assert.equal(handled, false);
  assert.equal(harness.app.removeTrackById(null), false);
  assert.equal(rows(harness).length, 1);
  assert.equal(row.classList.contains('is-failed'), false);
});

test('search: typing filters the visible rows only', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, [
    '01 - Daft Punk - One More Time.mp3',
    '02 - Beyonce - Halo.mp3',
    '03 - Air - La Femme dArgent.mp3'
  ]);
  clickRow(harness, 1);
  const audio = primaryAudio(harness);

  typeSearch(harness, 'daft');

  assert.deepEqual(visibleRowTitles(harness), ['One More Time']);
  assert.equal(rows(harness).length, 3, 'the hidden rows stay in the DOM');
  assert.equal(harness.app.state.tracks.length, 3, 'the library is untouched');
  assert.equal(harness.app.state.tracks[1].id, tracks[1].id);
  assert.equal(harness.app.state.currentIndex, 1, 'the current track is unchanged');
  assert.equal(audio.paused, false, 'filtering never touches playback');
  assert.equal(harness.byId('empty-state').hidden, true);

  typeSearch(harness, 'beyonce');
  assert.deepEqual(visibleRowTitles(harness), ['Halo']);
});

test('search: matching is case-insensitive over artist, title and file name', () => {
  const harness = createSandbox();
  importTracks(harness, ['01 - Daft Punk - One More Time.mp3', '02 - Beyonce - Halo.mp3']);

  typeSearch(harness, 'HALO');
  assert.deepEqual(visibleRowTitles(harness), ['Halo']);

  typeSearch(harness, '02');
  assert.deepEqual(visibleRowTitles(harness), ['Halo']);
});

test('search: clearing the query shows every row again', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  typeSearch(harness, 'a');

  typeSearch(harness, '');

  assert.deepEqual(visibleRowTitles(harness), ['a', 'b']);
  assert.equal(rows(harness).some((row) => row.classList.contains('is-filtered')), false);
  assert.equal(harness.byId('status').textContent, '', 'the empty query clears the note');
});

test('search: a query that matches nothing hides every row and says so', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);

  typeSearch(harness, 'zzz');

  assert.deepEqual(visibleRowTitles(harness), []);
  assert.match(harness.byId('status').textContent, /No tracks match "zzz"/);
  assert.equal(harness.byId('status').classList.contains('is-error'), false);
  assert.equal(harness.app.state.tracks.length, 2);
});

test('search: the filter is re-applied when the rows are rebuilt', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  typeSearch(harness, 'c');
  assert.deepEqual(visibleRowTitles(harness), ['c']);

  clickRow(harness, 0, '.remove-track'); // removes a; the list re-renders
  assert.deepEqual(visibleRowTitles(harness), ['c']);

  dragRow(harness, 1, 0, 'before'); // c is now the second row; move it up
  assert.deepEqual(visibleRowTitles(harness), ['c']);
  assert.equal(rows(harness).length, 2);
});

test('search: the transport ignores the filter (next/prev walk the library)', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  typeSearch(harness, 'a');
  assert.deepEqual(visibleRowTitles(harness), ['a']);

  clickRow(harness, 0); // play a
  clickById(harness, 'next');

  assert.equal(harness.app.state.currentIndex, 1, 'b is next even though it is hidden');
  assert.equal(harness.byId('now-title').textContent, 'b');
  assert.deepEqual(visibleRowTitles(harness), ['a']);
});

test('search: clicking a visible row still plays the right track', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  typeSearch(harness, 'c');

  clickRow(harness, 2); // the only visible row

  assert.equal(harness.app.state.currentIndex, 2);
  assert.equal(primaryAudio(harness).src, harness.app.state.tracks[2].url);
});

test('export: the button downloads an extended .m3u with the original names', () => {
  const harness = createSandbox({ blob: true });
  importTracks(harness, ['01 - Daft Punk - One More Time.mp3', '02 - Beyonce - Halo.mp3']);
  const downloads = captureDownloads(harness);

  clickById(harness, 'export-m3u');

  assert.equal(downloads.length, 1, 'one download link is created');
  const link = downloads[0];
  assert.match(link.getAttribute('download'), /^music-player-\d{8}-\d{4}\.m3u$/);
  assert.match(link.getAttribute('href'), /^blob:/);
  assert.equal(link.getAttribute('rel'), 'noopener');
  assert.equal(link.parentNode, null, 'the link is removed again');

  const exported = harness.app.exportM3U; // still exposed for the tests
  assert.equal(typeof exported, 'function');
  const url = harness.objectUrls[harness.objectUrls.length - 1];
  const text = url.value.parts.join('');
  assert.match(text, /^#EXTM3U\n/);
  assert.match(text, /#EXTINF:-?\d+,Daft Punk - One More Time\n01 - Daft Punk - One More Time\.mp3/);
  assert.match(text, /#EXTINF:-?\d+,Beyonce - Halo\n02 - Beyonce - Halo\.mp3/);
  assert.equal(text.split('\n').filter((line) => line.endsWith('.mp3')).length, 2);
  assert.match(harness.byId('status').textContent, /Exported 2 tracks/);
});

test('export: the download URL is revoked once the browser had it', () => {
  const harness = createSandbox({ blob: true });
  importTracks(harness, ['a.mp3']);
  const url = harness.app.exportM3U();

  assert.ok(url.url.startsWith('blob:'));
  assert.deepEqual(harness.revoked, [], 'the URL stays alive while the download starts');
  const ran = runTimers(harness);
  assert.ok(ran >= 1);
  assert.deepEqual(harness.revoked, [url.url], 'and is revoked afterwards');
});

test('export: an empty playlist explains itself instead of downloading', () => {
  const harness = createSandbox({ blob: true });
  const downloads = captureDownloads(harness);

  clickById(harness, 'export-m3u');

  assert.equal(downloads.length, 0);
  assert.match(harness.byId('status').textContent, /nothing to export/i);
  assert.equal(harness.byId('status').classList.contains('is-error'), true);
  assert.equal(harness.objectUrls.length, 0);
});

test('export: without a Blob constructor a data URL is used (and never revoked)', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3']);
  const objectUrlsBefore = harness.objectUrls.length;
  const downloads = captureDownloads(harness);

  clickById(harness, 'export-m3u');

  assert.equal(downloads.length, 1);
  assert.match(downloads[0].getAttribute('href'), /^data:audio\/x-mpegurl;charset=utf-8,/);
  assert.match(decodeURIComponent(downloads[0].getAttribute('href')), /#EXTM3U/);
  assert.equal(harness.objectUrls.length, objectUrlsBefore, 'no extra object URL is created');
  assert.deepEqual(harness.revoked, []);
});

test('import: the button opens the hidden .m3u file picker', () => {
  const harness = createSandbox();
  const input = harness.byId('m3u-input');
  let clicks = 0;
  input.click = function click() {
    clicks += 1;
  };

  clickById(harness, 'import-m3u');

  assert.equal(clicks, 1, 'the picker is opened by #import-m3u');
});

test('import: names are matched case-insensitively and the playlist is replaced', async () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);

  const playlist = ['#EXTM3U', '#EXTINF:3,C - Gamma', 'C.MP3', '#EXTINF:1,A - Alpha', 'a.mp3'].join('\n');
  selectM3U(harness, makeTextFile('mix.m3u', playlist));
  await settle();

  assert.deepEqual(rowTitles(harness), ['c', 'a'], 'matched tracks in file order');
  assert.equal(harness.app.state.tracks.length, 2);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.order), [0, 1]);
  assert.equal(harness.byId('status').classList.contains('is-error'), false);
  assert.match(harness.byId('status').textContent, /Imported 2 tracks/);
});

test('import: unmatched names are reported in #status', async () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);

  const playlist = ['a.mp3', 'missing.mp3', 'also-missing.flac'].join('\n');
  selectM3U(harness, makeTextFile('mix.m3u', playlist));
  await settle();

  const status = harness.byId('status').textContent;
  assert.match(status, /Imported 1 track of 3/);
  assert.match(status, /not in your library: missing\.mp3, also-missing\.flac/);
  assert.deepEqual(rowTitles(harness), ['a']);
});

test('import: a long list of missing names is summarised', async () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3']);

  const playlist = ['a.mp3', 'x1.mp3', 'x2.mp3', 'x3.mp3', 'x4.mp3'].join('\n');
  const result = harness.app.importM3U(playlist);
  await settle();

  assert.equal(result.matched.length, 1);
  assert.equal(result.unmatched.length, 4);
  assert.match(harness.byId('status').textContent, /x1\.mp3, x2\.mp3, x3\.mp3 and 1 more/);
});

test('import: a repeated name maps to the next distinct copy', async () => {
  const harness = createSandbox();
  importTracks(harness, ['same.mp3', 'same.mp3', 'other.mp3']);

  const result = harness.app.importM3U('same.mp3\nsame.mp3\nsame.mp3\n');
  await settle();

  assert.equal(result.matched.length, 2, 'each library track is used at most once');
  assert.deepEqual(Array.from(result.unmatched), ['same.mp3']);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.name), ['same.mp3', 'same.mp3']);
  const ids = Array.from(harness.app.state.tracks, (track) => track.id);
  assert.notEqual(ids[0], ids[1], 'two distinct library tracks');
});

test('import: a playlist that matches nothing empties the library and says so', async () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3']);

  selectM3U(harness, makeTextFile('mix.m3u', 'nope.mp3\n'));
  await settle();

  assert.equal(harness.app.state.tracks.length, 0);
  assert.equal(rows(harness).length, 0);
  assert.equal(harness.byId('empty-state').hidden, false);
  assert.match(harness.byId('status').textContent, /No tracks from that playlist are in your library/);
  assert.equal(harness.byId('status').classList.contains('is-error'), true);
});

test('import: a playlist without entries is reported and changes nothing', async () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3']);

  selectM3U(harness, makeTextFile('empty.m3u', '#EXTM3U\n'));
  await settle();

  assert.deepEqual(rowTitles(harness), ['a']);
  assert.match(harness.byId('status').textContent, /no tracks in it/i);
  assert.equal(harness.byId('status').classList.contains('is-error'), true);
});

test('import: a cancelled picker is a silent no-op', async () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3']);

  const input = selectM3U(harness, null);
  selectM3U(harness, null);
  await settle();

  assert.deepEqual(rowTitles(harness), ['a']);
  assert.equal(input.value, '', 'the input is reset for the next pick');
});

test('import: an unreadable playlist is reported and the library is untouched', async () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3']);
  const broken = makeFile('broken.m3u', 'audio/x-mpegurl');
  broken.text = () => Promise.reject(new Error('read failed'));

  selectM3U(harness, broken);
  await settle();

  assert.deepEqual(rowTitles(harness), ['a']);
  assert.match(harness.byId('status').textContent, /could not be read/);
  assert.equal(harness.byId('status').classList.contains('is-error'), true);
});

test('import: dropped tracks lose their object URLs while kept ones survive', async () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  const liveUrls = Array.from(tracks, (track) => track.url);
  const keptUrl = liveUrls[2];

  harness.app.importM3U('c.mp3\n');
  await settle();

  assert.deepEqual(harness.revoked.slice().sort(), [liveUrls[0], liveUrls[1]].sort());
  assert.ok(harness.revoked.indexOf(keptUrl) < 0);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.title), ['c']);
});

test('import: playback continues when the current track survives the replacement', async () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 1); // play b
  const audio = primaryAudio(harness);
  const url = audio.src;

  harness.app.importM3U('b.mp3\na.mp3\n');
  await settle();

  assert.equal(harness.app.state.tracks[0].id, tracks[1].id, 'b is now first');
  assert.equal(harness.app.state.currentIndex, 0);
  assert.equal(audio.src, url);
  assert.equal(audio.paused, false, 'playback was not interrupted');
  assert.equal(rows(harness)[0].classList.contains('is-current'), true);
});

test('import: playback stops when the current track is not in the new playlist', async () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  harness.app.importM3U('b.mp3\n');
  await settle();

  assert.equal(audio.paused, true);
  assert.equal(audio.srcRemoved, true, 'the revoked media was released');
  assert.equal(harness.app.state.currentIndex, -1);
  assert.equal(harness.byId('now-title').textContent, 'Nothing playing');
  assert.equal(harness.byId('play-pause').getAttribute('aria-pressed'), 'false');
});

test('import: the replaced playlist is persisted and survives a reload', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  selectFiles(harness, [
    makeFile('a.mp3', 'audio/mpeg'),
    makeFile('b.mp3', 'audio/mpeg'),
    makeFile('c.mp3', 'audio/mpeg')
  ]);
  await settle();

  harness.app.importM3U('c.mp3\na.mp3\n');
  await settle();

  const next = createSandbox({ indexedDb: idb.indexedDB });
  await settle();
  assert.deepEqual(rowTitles(next), ['c', 'a']);
});

test('import: an exported playlist imports back in the same order (round-trip)', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB, blob: true });
  await tick();
  const names = ['01 - Daft Punk - One More Time.mp3', '02 - Beyonce - Halo.mp3', '03 - Air - La Femme dArgent.mp3'];
  selectFiles(harness, names.map((name) => makeFile(name, 'audio/mpeg')));
  await settle();

  const exported = harness.app.exportM3U();
  const text = exported.text;
  assert.match(text, /^#EXTM3U/);

  const second = createSandbox({ indexedDb: idb.indexedDB });
  await settle();
  assert.deepEqual(rowTitles(second), ['One More Time', 'Halo', 'La Femme dArgent']);

  selectM3U(second, makeTextFile('round-trip.m3u', text));
  await settle();

  assert.deepEqual(Array.from(second.app.state.tracks, (track) => track.name), names);
  assert.equal(second.byId('status').classList.contains('is-error'), false);
});

test('js/app.js implements editing, search and .m3u with the pure helpers', () => {
  assert.match(appSource, /core\.moveTrack\(/, 'reordering uses moveTrack');
  assert.match(appSource, /core\.filterTracks\(/, 'search uses filterTracks');
  assert.match(appSource, /core\.serializeM3U\(/, 'export uses serializeM3U');
  assert.match(appSource, /core\.parseM3U\(/, 'import uses parseM3U');
  assert.match(appSource, /byId\('search'\)/);
  assert.match(appSource, /byId\('export-m3u'\)/);
  assert.match(appSource, /byId\('import-m3u'\)/);
  assert.match(appSource, /byId\('m3u-input'\)/);
  assert.match(appSource, /className = 'row-action remove-track'/, 'rows carry a remove action');
  assert.match(appSource, /setAttribute\('draggable', 'true'\)/, 'rows are draggable');
  assert.match(appSource, /function removeTrackById\(/, 'removal goes through one function');
  assert.match(appSource, /scheduleLibrarySave\(\)/, 'edits are persisted');
  assert.ok(!/\.innerHTML\s*=/.test(appSource));
});

/* =========================================================================
 * Sortable columns and compact density (T13)
 * ====================================================================== */

/** The paint state of one column header. */
function sortHeader(harness, id) {
  const el = harness.byId(id);
  return {
    active: el.classList.contains('is-active'),
    direction: el.getAttribute('data-direction'),
    pressed: el.getAttribute('aria-pressed'),
    ariaSort: el.getAttribute('aria-sort')
  };
}

/** The plain-object copy of state.sort (crosses the vm realm boundary). */
function sortState(harness) {
  return { key: harness.app.state.sort.key, direction: harness.app.state.sort.direction };
}

test('sort: the playlist starts in its own order with no header active', () => {
  const harness = createSandbox();
  importTracks(harness, ['c.mp3', 'a.mp3', 'b.mp3']);

  assert.deepEqual(sortState(harness), { key: null, direction: 'none' });
  assert.equal(harness.app.isSortActive(), false);
  assert.deepEqual(rowTitles(harness), ['c', 'a', 'b'], 'import order, no sort');

  for (const id of ['sort-title', 'sort-artist', 'sort-duration']) {
    const header = sortHeader(harness, id);
    assert.equal(header.active, false, `${id} starts inactive`);
    assert.equal(header.direction, null, `${id} has no direction arrow`);
    assert.equal(header.pressed, 'false');
    assert.equal(header.ariaSort, 'none');
  }
});

test('sort: a header cycles ascending, descending and back to the original order', () => {
  const harness = createSandbox();
  importTracks(harness, ['b.mp3', 'c.mp3', 'a.mp3']);
  const status = harness.byId('status');

  clickById(harness, 'sort-title');

  assert.deepEqual(rowTitles(harness), ['a', 'b', 'c']);
  assert.deepEqual(sortState(harness), { key: 'title', direction: 'asc' });
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.order), [0, 1, 2]);
  assert.deepEqual(
    rows(harness).map((row) => row.querySelector('.track-index').textContent),
    ['1', '2', '3'],
    'the row indices follow the new order'
  );
  assert.equal(harness.byId('playlist').children.length, 3, 'sorting never drops rows');
  const ascending = sortHeader(harness, 'sort-title');
  assert.equal(ascending.active, true);
  assert.equal(ascending.direction, 'asc');
  assert.equal(ascending.pressed, 'true');
  assert.equal(ascending.ariaSort, 'ascending');
  assert.match(status.textContent, /Sorted by title \(ascending\)/);
  assert.equal(status.classList.contains('is-error'), false);

  clickById(harness, 'sort-title');

  assert.deepEqual(rowTitles(harness), ['c', 'b', 'a']);
  assert.deepEqual(sortState(harness), { key: 'title', direction: 'desc' });
  const descending = sortHeader(harness, 'sort-title');
  assert.equal(descending.direction, 'desc');
  assert.equal(descending.ariaSort, 'descending');
  assert.match(status.textContent, /Sorted by title \(descending\)/);

  clickById(harness, 'sort-title');

  assert.deepEqual(rowTitles(harness), ['b', 'c', 'a'], 'the third click restores the import order');
  assert.deepEqual(sortState(harness), { key: null, direction: 'none' });
  assert.equal(harness.app.state.sortBaseline, null);
  const cleared = sortHeader(harness, 'sort-title');
  assert.equal(cleared.active, false);
  assert.equal(cleared.direction, null);
  assert.equal(cleared.pressed, 'false');
  assert.equal(cleared.ariaSort, 'none');
  assert.match(status.textContent, /Sort cleared/);

  clickById(harness, 'sort-title');
  assert.deepEqual(rowTitles(harness), ['a', 'b', 'c'], 'a new cycle starts at ascending again');
});

test('sort: switching columns restarts at ascending and keeps the original order', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['b.mp3', 'a.mp3', 'c.mp3']);
  tracks[0].artist = 'Zed';
  tracks[1].artist = 'Amy';
  tracks[2].artist = 'Bob';
  harness.app.renderPlaylist();

  clickById(harness, 'sort-title');
  clickById(harness, 'sort-title'); // title desc
  clickById(harness, 'sort-artist'); // a new column always starts ascending

  assert.deepEqual(sortState(harness), { key: 'artist', direction: 'asc' });
  assert.deepEqual(rowTitles(harness), ['a', 'c', 'b'], 'Amy, Bob, Zed');
  assert.equal(sortHeader(harness, 'sort-title').active, false, 'only one column is active');
  assert.equal(sortHeader(harness, 'sort-artist').active, true);

  clickById(harness, 'sort-artist'); // artist desc
  assert.deepEqual(rowTitles(harness), ['b', 'c', 'a']);

  clickById(harness, 'sort-artist'); // none -> the manual order captured at the first click
  assert.deepEqual(rowTitles(harness), ['b', 'a', 'c']);
  assert.equal(harness.app.isSortActive(), false);
});

test('sort: the duration column orders by the probed length', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  tracks[0].duration = 30;
  tracks[1].duration = 10;
  tracks[2].duration = 20;
  harness.app.renderPlaylist();

  clickById(harness, 'sort-duration');
  assert.deepEqual(rowTitles(harness), ['b', 'c', 'a']);
  assert.deepEqual(rowDurations(harness), ['0:10', '0:20', '0:30']);

  clickById(harness, 'sort-duration');
  assert.deepEqual(rowTitles(harness), ['a', 'c', 'b']);

  clickById(harness, 'sort-duration');
  assert.deepEqual(rowTitles(harness), ['a', 'b', 'c']);
});

test('sort: a duration that is not known yet counts as zero', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3']);
  tracks[0].duration = 20;
  tracks[1].duration = 0; // still probing
  harness.app.renderPlaylist();

  clickById(harness, 'sort-duration');

  assert.deepEqual(rowTitles(harness), ['b', 'a']);
  assert.deepEqual(rowDurations(harness), ['--:--', '0:20']);
});

test('sort: setSort ignores unknown keys and directions', () => {
  const harness = createSandbox();
  importTracks(harness, ['b.mp3', 'a.mp3']);

  harness.app.setSort('album', 'asc');
  assert.deepEqual(sortState(harness), { key: null, direction: 'none' });
  assert.deepEqual(rowTitles(harness), ['b', 'a']);

  harness.app.setSort('title', 'sideways');
  assert.deepEqual(sortState(harness), { key: null, direction: 'none' });
  assert.deepEqual(rowTitles(harness), ['b', 'a']);

  harness.app.setSort('title', 'asc');
  assert.deepEqual(rowTitles(harness), ['a', 'b']);

  harness.app.setSort('title', 'none');
  assert.deepEqual(rowTitles(harness), ['b', 'a'], 'none restores the captured order');
});

test('sort: the sorted order is persisted and comes back after a reload', async () => {
  const idb = createFakeIndexedDb();
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();
  selectFiles(harness, [
    makeFile('b.mp3', 'audio/mpeg'),
    makeFile('c.mp3', 'audio/mpeg'),
    makeFile('a.mp3', 'audio/mpeg')
  ]);
  await tick();

  clickById(harness, 'sort-title');
  await settle();

  const byOrder = idb.dump().slice().sort((left, right) => left.order - right.order);
  assert.deepEqual(Array.from(byOrder, (record) => record.name), ['a.mp3', 'b.mp3', 'c.mp3']);

  const next = createSandbox({ indexedDb: idb.indexedDB });
  await settle();

  assert.deepEqual(rowTitles(next), ['a', 'b', 'c'], 'the saved order is the sorted order');
  assert.deepEqual(Array.from(next.app.state.tracks, (track) => track.order), [0, 1, 2]);
  // The order persists through each track's `order`; the header state is session-only.
  assert.deepEqual(sortState(next), { key: null, direction: 'none' });
  assert.equal(next.byId('sort-title').classList.contains('is-active'), false);
});

test('sort: an active shuffle order stays a valid permutation after sorting', () => {
  const harness = createSandbox();
  importTracks(harness, ['d.mp3', 'c.mp3', 'b.mp3', 'a.mp3']);
  harness.app.setShuffle(true, { silent: true });

  clickById(harness, 'sort-title');

  assert.equal(harness.app.state.shuffle, true);
  assert.ok(isPermutationOfPositions(harness.app.state.shuffledOrder, 4));
  assert.deepEqual(rowTitles(harness), ['a', 'b', 'c', 'd']);
});

test('sort: the search filter is re-applied to the sorted rows', () => {
  const harness = createSandbox();
  importTracks(harness, ['delta.mp3', 'alpha.mp3', 'charlie.mp3']);
  typeSearch(harness, 'ha'); // alpha, charlie

  assert.deepEqual(visibleRowTitles(harness), ['alpha', 'charlie']);

  clickById(harness, 'sort-title');
  clickById(harness, 'sort-title'); // descending

  assert.deepEqual(visibleRowTitles(harness), ['charlie', 'alpha']);
  assert.equal(rows(harness).length, 3, 'filtering stays visual');
  assert.deepEqual(rowTitles(harness), ['delta', 'charlie', 'alpha']);
  assert.equal(rows(harness)[0].classList.contains('is-filtered'), true);
});

test('sort: a manual drag clears the column sort and keeps the dropped order', () => {
  const harness = createSandbox();
  importTracks(harness, ['b.mp3', 'c.mp3', 'a.mp3']);
  clickById(harness, 'sort-title'); // a, b, c

  dragRow(harness, 0, 2, 'after'); // a moves to the end

  assert.deepEqual(rowTitles(harness), ['b', 'c', 'a']);
  assert.equal(harness.app.isSortActive(), false, 'the manual move wins over the sort');
  assert.equal(harness.app.state.sortBaseline, null);
  assert.equal(sortHeader(harness, 'sort-title').active, false);
  assert.match(harness.byId('status').textContent, /Sorting cleared/);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.order), [0, 1, 2]);
});

test('sort: removing a row keeps the sort (and the baseline) in step', () => {
  const harness = createSandbox();
  importTracks(harness, ['b.mp3', 'c.mp3', 'a.mp3']);
  clickById(harness, 'sort-title'); // a, b, c

  clickRow(harness, 1, '.remove-track'); // b leaves

  assert.deepEqual(rowTitles(harness), ['a', 'c']);
  assert.equal(harness.app.isSortActive(), true);

  clickById(harness, 'sort-title'); // desc
  assert.deepEqual(rowTitles(harness), ['c', 'a']);

  clickById(harness, 'sort-title'); // none -> the import order without b
  assert.deepEqual(rowTitles(harness), ['c', 'a']);
});

test('sort: removing the last row drops the sort entirely', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3']);
  clickById(harness, 'sort-title');

  clickRow(harness, 0, '.remove-track');

  assert.equal(harness.app.isSortActive(), false);
  assert.equal(harness.app.state.sortBaseline, null);
  assert.equal(sortHeader(harness, 'sort-title').active, false);
});

test('sort: play-next from a sorted row queues the right track', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['b.mp3', 'c.mp3', 'a.mp3']);
  clickById(harness, 'sort-title'); // rows: a, b, c

  clickPlayNext(harness, 0); // the row now showing "a"

  assert.deepEqual(Array.from(harness.app.state.upNext), [tracks[2].id]);
  assert.equal(primaryAudio(harness), null, 'queueing still never starts playback');
  assert.equal(harness.app.state.currentIndex, -1, 'nothing became current');
});

test('sort: the playing track keeps its highlight and index after sorting', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['b.mp3', 'c.mp3', 'a.mp3']);
  clickRow(harness, 0); // play b
  assert.equal(harness.app.state.currentIndex, 0);

  clickById(harness, 'sort-title'); // a, b, c

  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(harness.app.state.tracks[1].id, tracks[0].id);
  assert.equal(rows(harness)[1].classList.contains('is-current'), true);
  assert.equal(rows(harness)[0].classList.contains('is-current'), false);
  assert.equal(harness.byId('now-title').textContent, 'b');
  assert.equal(primaryAudio(harness).src, tracks[0].url, 'the same media stays loaded');
});

test('sort: a new import is folded into the active sort', () => {
  const harness = createSandbox();
  importTracks(harness, ['b.mp3', 'd.mp3']);
  clickById(harness, 'sort-title'); // b, d

  importTracks(harness, ['a.mp3', 'c.mp3']);

  assert.deepEqual(rowTitles(harness), ['a', 'b', 'c', 'd']);
  assert.equal(harness.app.isSortActive(), true);
  assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.order), [0, 1, 2, 3]);

  clickById(harness, 'sort-title'); // desc
  clickById(harness, 'sort-title'); // none -> the manual order (imports appended)

  assert.deepEqual(rowTitles(harness), ['b', 'd', 'a', 'c']);
});

test('sort: a duration probe re-sorts the duration column when the batch drains', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickById(harness, 'sort-duration');
  assert.deepEqual(rowTitles(harness), ['a', 'b', 'c'], 'all unknown: stable');

  const probes = harness.audios.filter((audio) => audio.preload === 'metadata');
  assert.equal(probes.length, 3, 'one probe per track');
  probes[0].duration = 30; // a
  probes[1].duration = 10; // b
  probes[2].duration = 20; // c

  probes[0].emit('loadedmetadata');
  assert.deepEqual(rowTitles(harness), ['a', 'b', 'c'], 'no re-sort until the batch drains');

  probes[1].emit('loadedmetadata');
  probes[2].emit('loadedmetadata');

  assert.deepEqual(rowTitles(harness), ['b', 'c', 'a']);
  assert.deepEqual(rowDurations(harness), ['0:10', '0:20', '0:30']);
  assert.equal(harness.app.isSortActive(), true);
});

test('sort: probes only re-sort the duration column', () => {
  const harness = createSandbox();
  importTracks(harness, ['b.mp3', 'a.mp3']);
  clickById(harness, 'sort-title'); // a, b

  const probes = harness.audios.filter((audio) => audio.preload === 'metadata');
  probes[0].duration = 1; // b
  probes[0].emit('loadedmetadata');
  probes[1].duration = 100; // a
  probes[1].emit('loadedmetadata');

  assert.deepEqual(rowTitles(harness), ['a', 'b'], 'the title sort is untouched');
  assert.equal(harness.app.isSortActive(), true);
});

test('sort: clearing the playlist drops the sort, the density choice stays', () => {
  const harness = createSandbox();
  importTracks(harness, ['b.mp3', 'a.mp3']);
  clickById(harness, 'sort-title');
  harness.app.setCompact(true, { silent: true });

  clickById(harness, 'clear');

  assert.equal(harness.app.isSortActive(), false);
  assert.equal(harness.app.state.sortBaseline, null);
  assert.equal(sortHeader(harness, 'sort-title').active, false);
  assert.equal(
    harness.byId('playlist').classList.contains('compact'),
    true,
    'density is a display choice and survives an empty library'
  );
});

test('sort: importing an .m3u clears the sort so the file order wins', async () => {
  const harness = createSandbox();
  importTracks(harness, ['b.mp3', 'c.mp3', 'a.mp3']);
  clickById(harness, 'sort-title'); // a, b, c

  selectM3U(harness, makeTextFile('list.m3u', ['#EXTM3U', 'c.mp3', 'a.mp3', 'b.mp3'].join('\n')));
  await settle();

  assert.deepEqual(rowTitles(harness), ['c', 'a', 'b']);
  assert.equal(harness.app.isSortActive(), false);
  assert.equal(sortHeader(harness, 'sort-title').active, false);
});

test('density: #density-toggle compacts the list and is never persisted', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  const toggle = harness.byId('density-toggle');
  const list = harness.byId('playlist');

  assert.equal(harness.app.state.compact, false);
  assert.equal(list.classList.contains('compact'), false);
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');

  clickById(harness, 'density-toggle');

  assert.equal(harness.app.state.compact, true);
  assert.equal(list.classList.contains('compact'), true);
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(toggle.classList.contains('is-active'), true);
  assert.match(harness.byId('status').textContent, /Compact list density on/);
  assert.equal(harness.storage.data.has(core.SETTINGS_KEY), false, 'toggling writes no settings');

  // The class lives on the list element, so a rebuild of the rows keeps it.
  harness.app.renderPlaylist();
  importTracks(harness, ['c.mp3']);
  assert.equal(list.classList.contains('compact'), true);

  // Even once other controls write the settings, density is not part of them.
  setSlider(harness, 'volume', 0.5);
  const settings = JSON.parse(harness.storage.data.get(core.SETTINGS_KEY));
  assert.ok(!('compact' in settings), 'compact density is session-only');
  assert.ok(!JSON.stringify(settings).includes('compact'));

  clickById(harness, 'density-toggle');

  assert.equal(harness.app.state.compact, false);
  assert.equal(list.classList.contains('compact'), false);
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(toggle.classList.contains('is-active'), false);
  assert.match(harness.byId('status').textContent, /Comfortable list density/);
});

test('density: a fresh page starts comfortable again (no stored preference)', async () => {
  const first = createSandbox();
  clickById(first, 'density-toggle');
  assert.equal(first.app.state.compact, true);

  const next = createSandbox({ settings: { volume: 0.4, muted: false, shuffle: false, repeatMode: 'off' } });
  assert.equal(next.app.state.compact, false);
  assert.equal(next.byId('playlist').classList.contains('compact'), false);
  assert.equal(next.byId('density-toggle').getAttribute('aria-pressed'), 'false');
});

test('js/app.js sorts with the pure helper and keeps the density class on #playlist', () => {
  assert.match(appSource, /core\.sortTracks\(/, 'sorting uses sortTracks');
  assert.match(appSource, /SORT_DIRECTION_CYCLE\s*=\s*\['asc',\s*'desc',\s*'none'\]/,
    'the headers cycle asc -> desc -> none');
  for (const id of ['sort-title', 'sort-artist', 'sort-duration', 'density-toggle']) {
    assert.ok(appSource.includes(`'${id}'`), `app.js should wire #${id}`);
  }
  assert.match(appSource, /toggleClass\(refs\.playlist,\s*'compact'/, '.compact goes on #playlist');
  assert.match(appSource, /state\.sortBaseline/, 'the pre-sort order is remembered');

  // The persisted settings stay volume/muted/shuffle/repeat only.
  const settingsBlock = appSource.slice(
    appSource.indexOf('function currentSettings'),
    appSource.indexOf('function readStoredSettings')
  );
  assert.ok(settingsBlock.length > 0);
  assert.ok(!/compact/.test(settingsBlock), 'density is not part of the saved settings');
  assert.deepEqual(Object.keys(core.parseSettings('{}')).sort(),
    ['muted', 'repeatMode', 'shuffle', 'volume']);
});

/* =========================================================================
 * Crossfade (T14): a fixed 3-second two-element volume ramp
 * ====================================================================== */

/** Assert two numbers are within `tolerance` of each other. */
function closeTo(actual, expected, tolerance, message) {
  assert.ok(Math.abs(actual - expected) <= tolerance,
    `${message || 'expected'} ${actual} to be within ${tolerance} of ${expected}`);
}

/**
 * Run every queued animation frame (the visualizer loop and the crossfade ramp
 * interleave on the same rAF queue) with one explicit timestamp, so a test can
 * look at the fade at 0 ms, halfway and at the end.
 */
function runFramesAt(harness, timestamp, max = 24) {
  for (let index = 0; index < max; index += 1) {
    const pending = harness.pendingFrames();
    if (!pending.length) {
      return index;
    }
    const frame = pending[0];
    frame.ran = true;
    frame.fn(timestamp);
  }
  return max;
}

test('crossfade: a row switch ramps the old element down and the new one up over 3 s', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const outgoing = primaryAudio(harness);

  clickRow(harness, 1);

  const fade = harness.app.getCrossfadeState();
  assert.ok(fade, 'the row switch starts a crossfade');
  assert.equal(fade.outgoing, outgoing, 'the element that was playing fades out');
  assert.notEqual(fade.incoming, outgoing, 'the new track plays on a second element');
  assert.equal(fade.incoming.src, tracks[1].url);
  assert.equal(fade.incoming.volume, 0, 'the incoming element starts silent');
  assert.equal(fade.outgoing.volume, 1, 'the outgoing element keeps its volume');
  assert.equal(fade.incoming.playCalls, 1, 'the incoming element is playing');

  runFramesAt(harness, 0);
  closeTo(fade.incoming.volume, 0, 0.01, 'the ramp starts at 0:');
  closeTo(fade.outgoing.volume, 1, 0.01, 'the outgoing element starts at full volume:');

  runFramesAt(harness, 1500);
  closeTo(fade.incoming.volume, 0.5, 0.05, 'halfway through the fade the incoming volume is');
  closeTo(fade.outgoing.volume, 0.5, 0.05, 'halfway through the fade the outgoing volume is');
  assert.ok(harness.app.getCrossfadeState(), 'the fade is still in flight after 1.5 s');

  runFramesAt(harness, 3000);

  assert.equal(harness.app.getCrossfadeState(), null, 'the fade is over after 3 s');
  assert.equal(fade.incoming.volume, 1, 'the incoming element ends at the target volume');
  assert.equal(fade.outgoing.paused, true, 'the outgoing element is paused');
  assert.equal(fade.outgoing.preload, 'none', 'the outgoing element is unloaded');
  assert.equal(fade.outgoing.src, '', 'the outgoing source is released');
  assert.equal(fade.outgoing.listenerCount('timeupdate'), 0, 'and its listeners are removed');

  const primaries = harness.audios.filter((element) => element.preload === 'auto');
  assert.deepEqual(primaries, [fade.incoming], 'exactly one active element remains');
  assert.equal(harness.app.state.currentIndex, 1);
});

test('crossfade: next, prev, queue advance and the end of a track all crossfade', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);

  // Manual next.
  clickById(harness, 'next');
  assert.ok(harness.app.getCrossfadeState(), 'next crossfades');
  let audio = primaryAudio(harness);
  assert.equal(audio.src, tracks[1].url);

  // Manual prev (history aware) fades back too.
  clickById(harness, 'prev');
  assert.ok(harness.app.getCrossfadeState(), 'prev crossfades');
  audio = primaryAudio(harness);
  assert.equal(audio.src, tracks[0].url);

  // Play next drains the queue through the same path.
  harness.app.enqueueUpNext(tracks[2].id);
  clickById(harness, 'next');
  assert.ok(harness.app.getCrossfadeState(), 'a queued jump crossfades');
  audio = primaryAudio(harness);
  assert.equal(audio.src, tracks[2].url);
  assert.equal(harness.app.state.currentIndex, 2);

  // A natural end crossfades into the next track as well.
  audio = playingAudio(harness);
  audio.paused = true;
  audio.ended = true;
  audio.emit('ended');
  assert.ok(harness.app.getCrossfadeState() || harness.app.state.currentIndex === 2,
    'the end of the last track either fades or stops');
  assert.equal(harness.audios.filter((element) => element.preload === 'auto').length, 1,
    'never more than one active element');
});

test('crossfade: a natural end from a non-final track crossfades into the next one', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  const outgoing = primaryAudio(harness);

  outgoing.paused = true;
  outgoing.ended = true;
  outgoing.emit('ended');

  const fade = harness.app.getCrossfadeState();
  assert.ok(fade, 'ended crossfades into the next track');
  assert.equal(fade.outgoing, outgoing, 'the finished element becomes the outgoing one');
  assert.equal(fade.incoming.src, tracks[1].url, 'the next track plays on the incoming element');
  assert.equal(harness.app.state.currentIndex, 1);

  completeCrossfade(harness);
  assert.equal(harness.app.state.isPlaying, true);
  assert.deepEqual(Array.from(harness.app.state.history), [tracks[0].id],
    'the finished track is recorded in history');
});

test('crossfade: isActiveAudio and getUiAudio hand the UI to the incoming element', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const outgoing = primaryAudio(harness);

  clickRow(harness, 1);
  const fade = harness.app.getCrossfadeState();
  assert.ok(fade);

  assert.equal(harness.app.getUiAudio(), fade.incoming, 'the incoming element owns the UI');
  assert.equal(harness.app.isActiveAudio(fade.incoming), true, 'incoming events drive the UI');
  assert.equal(harness.app.isActiveAudio(fade.outgoing), false, 'outgoing events are ignored');

  outgoing.currentTime = 42;
  outgoing.emit('timeupdate');
  assert.equal(harness.byId('seek').value, '0', 'the outgoing element cannot move the seek bar');

  fade.incoming.duration = 100;
  fade.incoming.emit('loadedmetadata');
  assert.equal(harness.byId('duration').textContent, '1:40', 'the incoming element drives the metadata');
});

test('crossfade: re-selecting the incoming row mid-fade leaves the fade alone', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  clickRow(harness, 1);

  const fade = harness.app.getCrossfadeState();
  assert.ok(fade);
  clickRow(harness, 1);

  assert.equal(harness.app.getCrossfadeState(), fade, 'same-row click does not replace the fade');
  assert.equal(fade.incoming.playCalls, 1, 'the incoming element is not replayed');
});

test('crossfade: repeat-one restarts and single-track libraries never fade', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3']);
  harness.app.setRepeatMode('one', { silent: true });
  clickRow(harness, 0);
  const audio = primaryAudio(harness);

  audio.paused = true;
  audio.ended = true;
  audio.emit('ended');

  assert.equal(harness.app.getCrossfadeState(), null, 'repeat-one restarts immediately');
  assert.equal(primaryAudio(harness), audio, 'the same element is reused');
  assert.equal(audio.src, tracks[0].url);
  assert.equal(audio.playCalls, 2);
  assert.equal(harness.audios.filter((element) => element.preload === 'auto').length, 1,
    'no temporary element is created');

  // A one-track library can never fade into another track either.
  const single = createSandbox();
  importTracks(single, ['only.mp3']);
  single.app.setRepeatMode('all', { silent: true });
  clickRow(single, 0);
  single.app.nextTrack();
  assert.equal(single.app.getCrossfadeState(), null, 'nothing to crossfade to');
  assert.equal(single.audios.filter((element) => element.preload === 'auto').length, 1);
  assert.equal(single.app.state.isPlaying, true);
});

test('crossfade: skipping again mid-fade replaces the fade instead of stacking it', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);
  const first = primaryAudio(harness);

  clickRow(harness, 1);
  const firstFade = harness.app.getCrossfadeState();
  assert.ok(firstFade);

  clickRow(harness, 2);
  const secondFade = harness.app.getCrossfadeState();
  assert.ok(secondFade, 'the second switch has its own fade');
  assert.equal(secondFade.outgoing, firstFade.incoming,
    'the replaced fade hands its incoming element over as the new outgoing');
  assert.equal(playbackElements(harness).length, 2,
    'the released first element is recycled instead of creating a third one');
  assert.equal(secondFade.incoming, first, 'the released outgoing element comes back as the incoming');

  runFramesAt(harness, 500);
  runFramesAt(harness, 3500);

  assert.equal(harness.app.getCrossfadeState(), null);
  const primaries = harness.audios.filter((element) => element.preload === 'auto');
  assert.equal(primaries.length, 1, 'one active element after the dust settles');
  assert.equal(primaries[0].src, tracks[2].url);
  assert.equal(secondFade.outgoing.paused, true);
  assert.equal(harness.pendingFrames().filter((frame) => !frame.cancelled).length <= 1, true,
    'no orphaned ramp frames');
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade: many transitions keep exactly two elements and two sources', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);

  for (let step = 1; step <= 9; step += 1) {
    clickRow(harness, step % 3);
    completeCrossfade(harness);
  }

  assert.equal(playbackElements(harness).length, 2, 'elements are recycled, not accumulated');
  assert.equal(harness.app.getMediaSourceCount(), 2, 'one MediaElementSource per element, ever');
  assert.equal(harness.audioContexts.length, 1, 'one AudioContext for the session');
  assert.equal(harness.audios.filter((element) => element.preload === 'auto' && !element.paused).length, 1,
    'exactly one element is playing');
  assert.equal(harness.audios.filter((element) => element.preload === 'auto').length, 1,
    'and exactly one element is the primary one');
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade: a refused play() falls back to an immediate switch', async () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const outgoing = primaryAudio(harness);

  // Every later element (the crossfade partner) refuses to play.
  harness.box.Audio = function refusingAudio() {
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

  let fade = null;
  const rejections = await unhandledRejectionsDuring(async () => {
    clickRow(harness, 1);
    // The fade is in flight when the refusal arrives (it is a promise, so the
    // rejection lands a microtask later) and its ramp frame is already queued.
    fade = harness.app.getCrossfadeState();
    assert.ok(fade, 'the switch starts as a crossfade');
    const queued = harness.animationFrames.find((entry) => entry.id === fade.frameId);
    assert.ok(queued, 'the ramp frame is scheduled before the refusal arrives');
    assert.equal(queued.cancelled, false);
  });

  assert.deepEqual(rejections, [], 'the refused play() is caught, never left unhandled');
  assert.equal(harness.app.getCrossfadeState(), null, 'the fade is settled, nothing is stuck');
  assert.equal(fade.finished, true, 'the fade completed instead of being abandoned mid-ramp');
  const rampFrame = harness.animationFrames.find((entry) => entry.id === fade.frameId);
  assert.equal(rampFrame.cancelled, true, 'the fallback cancelled the ramp frame');

  // The switch happened immediately: the selected track owns the player bar.
  assert.equal(harness.app.getCurrentAudio(), fade.incoming);
  assert.equal(harness.app.getUiAudio(), fade.incoming);
  const primaries = harness.audios.filter((element) => element.preload === 'auto');
  assert.equal(primaries.length, 1, 'the incoming element is the only active one');
  assert.equal(primaries[0].src, tracks[1].url);
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(harness.byId('now-title').textContent, 'b', 'the bar shows the selected track');

  // ...and the element that was playing is stopped and released.
  assert.equal(outgoing.paused, true, 'the outgoing element is stopped');
  assert.equal(outgoing.src, '', 'the outgoing element released its media');
  assert.equal(outgoing.listenerCount('timeupdate'), 0, 'and its listeners are gone');

  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.byId('play-pause').classList.contains('is-playing'), false);
  assert.match(harness.byId('status').textContent, /Playback blocked by the browser/,
    'the fallback explains what happened and what to do');
  assert.equal(harness.byId('status').classList.contains('is-error'), true);
  assert.equal(rows(harness)[1].classList.contains('is-current'), true);
  assert.equal(rows(harness)[1].classList.contains('is-failed'), false,
    'a refused autoplay is not a broken file');

  // Nothing keeps ramping after the fallback.
  const volumes = [fade.incoming.volume, fade.outgoing.volume];
  flushFrames(harness, 6, 500);
  assert.deepEqual([fade.incoming.volume, fade.outgoing.volume], volumes,
    'no ramp frame survives the fallback');
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade: a play() that throws instead of rejecting still settles the fade', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const outgoing = primaryAudio(harness);

  harness.box.Audio = function throwingAudio() {
    const audio = new FakeAudio();
    harness.audios.push(audio);
    audio.play = () => {
      audio.playCalls += 1;
      throw new Error('play() refused synchronously');
    };
    return audio;
  };

  clickRow(harness, 1); // must not throw out of the click handler

  assert.equal(harness.app.getCrossfadeState(), null, 'no fade is left dangling');
  assert.equal(harness.app.getCurrentAudio().src, tracks[1].url,
    'the incoming element is promoted as an immediate switch');
  assert.equal(harness.app.getUiAudio().src, tracks[1].url, 'and it owns the player bar');
  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(outgoing.paused, true, 'the outgoing element is stopped');
  assert.equal(outgoing.src, '', 'the outgoing element released its media');
  assert.match(harness.byId('status').textContent, /Playback could not start/);
  assert.equal(harness.byId('status').classList.contains('is-error'), true);
  assert.equal(harness.audios.filter((audio) => audio.preload === 'auto' && !audio.paused).length, 0,
    'nothing is left playing');
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade: an error on the incoming element completes the switch and marks the row', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'broken.mp3']);
  clickRow(harness, 0);

  clickRow(harness, 1);
  const fade = harness.app.getCrossfadeState();
  assert.ok(fade);

  // The error lands halfway through the ramp, so both volumes have moved.
  runFramesAt(harness, 0);
  runFramesAt(harness, 1500);
  closeTo(fade.outgoing.volume, 0.5, 0.05, 'the outgoing element is half way down:');

  fade.incoming.error = { code: 4 };
  fade.incoming.emit('error');

  assert.equal(harness.app.getCrossfadeState(), null, 'the fade is closed out, no stuck audio');
  assert.equal(fade.finished, true, 'the switch completed instead of being left mid-ramp');
  assert.equal(harness.app.getCurrentAudio(), fade.incoming, 'the failed track is the selected one');
  assert.equal(harness.app.getUiAudio(), fade.incoming);
  assert.equal(fade.incoming.volume, 1, 'the promoted element is put back on the user volume');
  assert.equal(fade.outgoing.volume, 0, 'and the outgoing element stays faded out');
  assert.equal(fade.outgoing.paused, true, 'the outgoing element does not keep playing');
  assert.equal(fade.outgoing.src, '', 'the outgoing element released its media');
  assert.equal(fade.outgoing.listenerCount('timeupdate'), 0, 'and its listeners are gone');

  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.byId('play-pause').classList.contains('is-playing'), false);
  assert.equal(rows(harness)[1].classList.contains('is-failed'), true, 'the selected row is marked failed');
  assert.equal(rows(harness)[1].classList.contains('is-current'), true);
  assert.match(harness.byId('status').textContent, /Cannot play "broken"/);
  assert.equal(harness.byId('status').classList.contains('is-error'), true);

  // Stopping is final: no auto-advance, no history entry, no second element.
  assert.equal(harness.app.state.currentIndex, 1, 'no auto-advance after a media error');
  assert.deepEqual(Array.from(harness.app.state.history), [], 'nothing was recorded as played');
  assert.deepEqual(Array.from(harness.app.state.upNext), [], 'the queue is not touched');
  assert.equal(harness.audios.filter((element) => element.preload === 'auto').length, 1);
  assert.equal(
    harness.audios.filter((element) => element.preload === 'auto' && !element.paused && !element.error).length,
    0,
    'nothing keeps playing'
  );

  // The ramp cannot come back to life and move a volume after the error.
  const volumes = [fade.incoming.volume, fade.outgoing.volume];
  flushFrames(harness, 6, 500);
  assert.deepEqual([fade.incoming.volume, fade.outgoing.volume], volumes,
    'no ramp frame survives the error');
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade: volume and mute changes keep working during the fade', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  clickRow(harness, 1);

  const fade = harness.app.getCrossfadeState();
  assert.ok(fade);

  setSlider(harness, 'volume', 0.4);
  assert.equal(fade.targetVolume, 0.4, 'the ramp target follows the slider');
  assert.equal(fade.outgoing.volume, 1, 'the outgoing ramp is untouched by the change');

  runFramesAt(harness, 0);
  runFramesAt(harness, 3000);
  assert.equal(fade.incoming.volume, 0.4, 'the incoming element lands on the new volume');

  // Mute reaches both elements even mid-fade.
  clickRow(harness, 0);
  const secondFade = harness.app.getCrossfadeState();
  assert.ok(secondFade);
  clickById(harness, 'mute');
  assert.equal(secondFade.incoming.muted, true);
  assert.equal(secondFade.outgoing.muted, true);
  assert.equal(harness.app.state.muted, true);
});

test('crossfade: pause and seek during a fade target the element the user hears', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);

  clickRow(harness, 1);
  const fade = harness.app.getCrossfadeState();
  fade.incoming.duration = 100;
  fade.incoming.emit('loadedmetadata');

  setSlider(harness, 'seek', 40);
  assert.equal(fade.incoming.currentTime, 40, 'seek scrubs the incoming element');
  setSlider(harness, 'seek', 40, 'change');

  clickById(harness, 'play-pause');
  assert.equal(harness.app.getCrossfadeState(), null, 'pausing settles the fade first');
  assert.equal(fade.incoming.paused, true, 'the element that was audible is paused');
  assert.equal(fade.outgoing.paused, true, 'and the outgoing one is released');
  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.byId('play-pause').classList.contains('is-playing'), false);
});

test('crossfade: an incoming track that ends mid-fade advances from the new track', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 0);

  clickRow(harness, 1);
  const fade = harness.app.getCrossfadeState();
  assert.ok(fade);

  fade.incoming.ended = true;
  fade.incoming.paused = true;
  fade.incoming.emit('ended');

  // The switch completes first: track b is the settled current track, so the
  // transport advances from b (not from the track that was fading out).
  assert.equal(fade.finished, true, 'the fade completed before the transport moved on');
  assert.equal(harness.app.state.currentIndex, 2, 'the transport moves on from track b');
  const nextFade = harness.app.getCrossfadeState();
  assert.ok(nextFade, 'advancing from track b crossfades into track c');
  assert.equal(nextFade.outgoing, fade.incoming,
    'the settled incoming element hands over as the outgoing one');
  assert.equal(nextFade.incoming.src, tracks[2].url);
  assert.equal(harness.byId('now-title').textContent, 'c');
  assert.deepEqual(Array.from(harness.app.state.history), [tracks[1].id],
    'the track that ended is the one recorded in history');

  completeCrossfade(harness);
  assert.equal(primaryAudio(harness).src, tracks[2].url);
  assert.equal(harness.app.state.isPlaying, true, 'the next track is playing');
  assert.equal(harness.audios.filter((element) => element.preload === 'auto').length, 1,
    'one primary element remains');
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade: clearing the library mid-fade stops both elements and releases the URLs', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  const urls = Array.from(harness.app.state.tracks, (track) => track.url);
  clickRow(harness, 0);
  const outgoing = harness.app.getCurrentAudio();

  clickRow(harness, 1);
  const fade = harness.app.getCrossfadeState();
  assert.ok(fade, 'the switch is fading');
  runFramesAt(harness, 0);
  runFramesAt(harness, 1500);
  closeTo(fade.outgoing.volume, 0.5, 0.05, 'the outgoing element is half way down:');

  clickById(harness, 'clear');

  assert.equal(harness.app.getCrossfadeState(), null, 'the fade is torn down, not completed');
  assert.equal(fade.finished, true);
  assert.equal(fade.incoming.paused, true, 'the incoming element is paused');
  assert.equal(fade.incoming.src, '', 'the incoming source is released');
  assert.equal(fade.incoming.volume, 0, 'and it is silenced');
  assert.equal(fade.incoming.listenerCount('ended'), 0, 'the incoming element is unbound');
  assert.equal(fade.incoming.listenerCount('timeupdate'), 0);
  assert.equal(outgoing.paused, true, 'the outgoing element is paused too');
  assert.equal(outgoing.src, '', 'and releases its media');
  assert.equal(outgoing.listenerCount('timeupdate'), 1,
    'the fallback element keeps its listeners for the next track');
  assert.deepEqual(harness.revoked.slice().sort(), urls.slice().sort(),
    'every object URL is released before it could be revoked twice');
  assert.equal(harness.app.state.tracks.length, 0);
  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.app.state.currentIndex, -1);
  assert.equal(harness.byId('empty-state').hidden, false);
  assert.equal(harness.audios.filter((audio) => audio.preload === 'auto' && !audio.paused).length, 0,
    'nothing is left playing');
  assert.match(harness.byId('status').textContent, /Removed 2 tracks/);

  // No ramp frame is left behind: a stray frame must not resurrect the fade.
  const volumes = [fade.incoming.volume, fade.outgoing.volume];
  flushFrames(harness, 6, 500);
  assert.equal(harness.app.getCrossfadeState(), null);
  assert.deepEqual([fade.incoming.volume, fade.outgoing.volume], volumes,
    'no ramp frame moves a volume after the library is cleared');
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade: removing the current track mid-fade stops the incoming element', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  const incomingId = harness.app.state.tracks[1].id;
  const incomingUrl = harness.app.state.tracks[1].url;
  const keptUrl = harness.app.state.tracks[0].url;
  clickRow(harness, 0);
  const outgoing = harness.app.getCurrentAudio();

  clickRow(harness, 1);
  const fade = harness.app.getCrossfadeState();
  assert.ok(fade);
  runFramesAt(harness, 0);
  runFramesAt(harness, 1500);

  // The incoming track is the active one, so removing it must stop the fade.
  clickRow(harness, 1, '.remove-track');

  assert.equal(harness.app.getCrossfadeState(), null, 'the fade is cancelled');
  assert.equal(fade.finished, true);
  assert.equal(fade.incoming.paused, true, 'the removed track stops playing');
  assert.equal(fade.incoming.src, '', 'its revoked URL is not kept alive');
  assert.equal(fade.incoming.listenerCount('ended'), 0, 'and it is unbound');
  assert.equal(outgoing.paused, true, 'the fallback element is stopped as well');
  assert.equal(outgoing.src, '', 'and releases its media');
  assert.deepEqual(harness.revoked, [incomingUrl], 'only the removed track URL is revoked');
  assert.ok(harness.revoked.indexOf(keptUrl) < 0, 'the surviving tracks keep their URLs');
  assert.equal(harness.app.state.tracks.length, 2);
  assert.ok(!harness.app.state.tracks.some((track) => track.id === incomingId),
    'the removed track is gone');
  assert.equal(harness.app.state.isPlaying, false);
  assert.equal(harness.byId('now-title').textContent, 'Nothing playing');
  assert.match(harness.byId('status').textContent, /Removed "b"/);

  // The ramp cannot come back to life after the removal.
  const volumes = [fade.incoming.volume, fade.outgoing.volume];
  flushFrames(harness, 6, 500);
  assert.deepEqual([fade.incoming.volume, fade.outgoing.volume], volumes,
    'no ramp frame moves a volume after the track is removed');
  assert.equal(rows(harness).length, 2);
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade: clear-site-data mid-fade stops both elements and deletes the library', async () => {
  const idb = createFakeIndexedDb();
  idb.seed([
    storedTrack({ id: 'a', title: 'Alpha', order: 0, coverBlob: fakeBlob(300, 'image/png') }),
    storedTrack({ id: 'b', title: 'Beta', order: 1 })
  ]);
  const harness = createSandbox({ indexedDb: idb.indexedDB });
  await tick();

  const liveUrls = [];
  for (const track of harness.app.state.tracks) {
    if (track.url) {
      liveUrls.push(track.url);
    }
    if (track.coverUrl) {
      liveUrls.push(track.coverUrl);
    }
  }
  assert.equal(liveUrls.length, 3, 'two audio URLs and one cover URL');

  clickRow(harness, 0);
  const outgoing = harness.app.getCurrentAudio();
  clickRow(harness, 1);
  const fade = harness.app.getCrossfadeState();
  assert.ok(fade, 'the switch is fading');
  runFramesAt(harness, 0);
  runFramesAt(harness, 1500);

  clickById(harness, 'clear-site-data');
  await tick();

  assert.equal(harness.app.getCrossfadeState(), null, 'the fade is aborted, not completed');
  assert.equal(fade.finished, true);
  assert.equal(fade.incoming.paused, true, 'the incoming element is stopped');
  assert.equal(fade.incoming.src, '', 'and unloaded');
  assert.equal(fade.incoming.listenerCount('ended'), 0, 'and unbound');
  assert.equal(outgoing.paused, true, 'the fallback element is stopped too');
  assert.equal(outgoing.srcRemoved, true, 'and releases its media');
  assert.deepEqual(harness.revoked.slice().sort(), liveUrls.slice().sort(),
    'every audio and cover URL is revoked');
  assert.equal(harness.app.state.tracks.length, 0);
  assert.equal(harness.audios.filter((audio) => audio.preload === 'auto' && !audio.paused).length, 0,
    'nothing is left playing');
  assert.deepEqual(idb.state.deletes, [core.DB_NAME], 'the database is deleted');
  assert.equal(idb.dump().length, 0);
  assert.match(harness.byId('status').textContent, /Cleared 2 tracks/);

  // No ramp frame survives the teardown.
  const volumes = [fade.incoming.volume, fade.outgoing.volume];
  flushFrames(harness, 6, 500);
  assert.equal(harness.app.getCrossfadeState(), null);
  assert.deepEqual([fade.incoming.volume, fade.outgoing.volume], volumes);
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade: abortCrossfade falls back to the outgoing element at full volume', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const outgoing = harness.app.getCurrentAudio();

  clickRow(harness, 1);
  const fade = harness.app.getCrossfadeState();
  assert.ok(fade);
  assert.equal(harness.app.getUiAudio(), fade.incoming, 'the incoming element owns the UI');

  runFramesAt(harness, 0);
  runFramesAt(harness, 1500);
  closeTo(fade.outgoing.volume, 0.5, 0.05, 'the ramp already turned the fallback element down:');

  assert.equal(harness.app.abortCrossfade(), true);
  assert.equal(harness.app.abortCrossfade(), false, 'aborting twice is a no-op');
  assert.equal(harness.app.getUiAudio(), outgoing, 'the outgoing element is primary again');
  assert.equal(harness.app.getCurrentAudio(), outgoing);
  assert.equal(harness.app.getCrossfadeState(), null);
  assert.equal(outgoing.volume, 1, 'the fallback element is put back on the user volume');
  assert.equal(fade.incoming.paused, true, 'the abandoned incoming element is stopped');
  assert.equal(fade.incoming.src, '', 'and unloaded');
  assert.equal(fade.incoming.volume, 0, 'and silenced');

  // An aborted fade must not leave a ramp behind that turns the fallback down.
  flushFrames(harness, 6, 500);
  assert.equal(outgoing.volume, 1);
  assert.equal(harness.app.getCrossfadeState(), null);
  assert.deepEqual(harness.consoleErrors, []);

  // Releasing the media (clear / remove / clear-site-data) aborts a fade first,
  // so a second audible element can never outlive the library.
  const releaseBody = appSource.slice(
    appSource.indexOf('function releaseAudioSource('),
    appSource.indexOf('function clearLibrary(')
  );
  assert.match(releaseBody, /abortCrossfade\(\)/, 'releaseAudioSource() aborts an in-flight fade');
  assert.ok(releaseBody.indexOf('abortCrossfade()') < releaseBody.indexOf('currentAudio.pause()'),
    'the fade is torn down before the primary element is released');
});

test('crossfade: pausing before the incoming play() resolves reports no error', async () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);

  // The crossfade partner's play() stays pending, like a browser whose play()
  // promise is still unsettled when pause() interrupts it.
  let interrupt = null;
  harness.box.Audio = function pendingAudio() {
    const audio = new FakeAudio();
    harness.audios.push(audio);
    audio.play = () => {
      audio.playCalls += 1;
      audio.paused = false;
      return new Promise((resolve, reject) => {
        interrupt = reject;
      });
    };
    return audio;
  };

  clickRow(harness, 1);
  const fade = harness.app.getCrossfadeState();
  assert.ok(fade);

  clickById(harness, 'play-pause'); // pause settles the fade, then pauses the element
  assert.equal(harness.app.getCrossfadeState(), null);
  assert.equal(harness.app.state.isPlaying, false);

  const aborted = new Error('interrupted by pause');
  aborted.name = 'AbortError';
  interrupt(aborted);
  const rejections = await unhandledRejectionsDuring(async () => {});

  assert.deepEqual(rejections, [], 'the aborted play() is handled');
  assert.equal(harness.app.state.isPlaying, false, 'the pause sticks');
  assert.equal(harness.byId('status').classList.contains('is-error'), false,
    'a pause the user asked for is not a playback error');
  assert.doesNotMatch(harness.byId('status').textContent, /interrupted/i);
  assert.equal(harness.byId('play-pause').classList.contains('is-playing'), false);
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade uses element volume ramps only (never decoded buffers or gain nodes)', () => {
  assert.match(appSource, /var CROSSFADE_MS = 3000/, 'the fade is a fixed 3 s constant');
  assert.match(appSource, /function startCrossfadeTo\(track\)/, 'the fade has one entry point');
  assert.match(appSource, /function crossfadeFrame\(/, 'the ramp runs per animation frame');
  assert.match(appSource, /scheduleCrossfadeFrame\(/, 'the ramp is driven by rAF');
  assert.match(appSource, /x\.incoming\.volume = core\.clampVolume\(x\.targetVolume \* progress\)/,
    'the incoming volume is ramped');
  assert.match(appSource, /x\.outgoing\.volume = core\.clampVolume\(x\.outgoingStartVolume \* \(1 - progress\)\)/,
    'the outgoing volume is ramped');

  for (const forbidden of ['decodeAudioData', 'createBufferSource', 'AudioBufferSourceNode',
    'createGain', 'GainNode', 'AudioBuffer']) {
    assert.ok(!appSource.includes(forbidden), `app.js must not use ${forbidden} for the crossfade`);
  }
  const coreSource = fs.readFileSync(path.join(ROOT, 'js', 'player-core.js'), 'utf8');
  assert.ok(!coreSource.includes('decodeAudioData'), 'player-core must not decode audio either');

  // Every transport path opts in, and the same-track / single-track guards live
  // in transitionTo() so repeat-one restarts stay immediate.
  const crossfadeCalls = appSource.match(/transitionTo\([^)]*\{\s*crossfade:\s*true\s*\}\)/g) || [];
  assert.ok(crossfadeCalls.length >= 4,
    'row clicks, next, prev, queue/ended and start all crossfade');
  assert.match(appSource, /state\.tracks\.length > 1/, 'a one-track library never fades');
  assert.match(appSource, /var sameTrack = [^;]*activeTrackId === track\.id/,
    'restarting the same track never fades');
  assert.match(appSource, /function completeCrossfade\(/, 'the fade always has a completion path');
  assert.match(appSource, /releaseTemporaryAudio\(outgoing\)/, 'the outgoing element is released');
});

test('crossfade: every user-visible track change opts into the fade', () => {
  // One body per transport path, so a later refactor cannot quietly drop the
  // flag from just one of them.
  const functionBody = (name) => {
    const start = appSource.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `app.js should define ${name}()`);
    const body = appSource.slice(start + 1);
    const next = body.indexOf('\n  function ');
    return next === -1 ? body : body.slice(0, next);
  };

  for (const name of ['onPlaylistClick', 'advanceToNext', 'goToPrevious',
    'playFromUpNext', 'playFromHistory', 'startPlayback']) {
    const body = functionBody(name);
    assert.match(body, /transitionTo\(/, `${name}() must change tracks through transitionTo()`);
    assert.match(body, /\{\s*crossfade:\s*true\s*\}/, `${name}() must opt into the crossfade`);
  }

  // And no call site anywhere sneaks past the fade.
  const callLines = appSource.split('\n').filter((line) => /^\s+transitionTo\(/.test(line));
  assert.ok(callLines.length >= 6, 'the transport reaches transitionTo() from every path');
  for (const line of callLines) {
    assert.match(line, /\{\s*crossfade:\s*true\s*\}\);?/, 'every track change crosses over: ' + line.trim());
  }

  // The immediate paths stay immediate: they never call transitionTo at all.
  const reselect = functionBody('onPlaylistClick');
  assert.match(reselect, /if\s*\(activeTrackId === track\.id\)/, 're-selecting the current row is a resume');
  assert.match(functionBody('resolveNextIndex'), /allowRepeatOne/,
    'repeat-one resolution stays on the immediate path');
  assert.match(functionBody('advanceToNext'), /resolveNextIndex\(source !== 'ended'\)/,
    'only a natural end may restart the same track');
});

test('crossfade: keyboard seeking during the fade scrubs the incoming element', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const outgoing = primaryAudio(harness);
  outgoing.currentTime = 30;

  clickRow(harness, 1);
  const fade = harness.app.getCrossfadeState();
  assert.ok(fade);
  fade.incoming.duration = 100;
  fade.incoming.emit('loadedmetadata');

  pressKey(harness, 'ArrowRight');
  assert.equal(fade.incoming.currentTime, 5, 'the arrow keys seek the element that is playing');
  assert.equal(outgoing.currentTime, 30, 'the fading-out element is left alone');
  assert.equal(harness.byId('seek').value, '5', 'the slider follows the incoming element');
  assert.equal(harness.byId('current-time').textContent, '0:05');

  pressKey(harness, 'ArrowLeft');
  assert.equal(fade.incoming.currentTime, 0, 'a backward seek lands on the incoming element too');
  assert.equal(outgoing.currentTime, 30);
  assert.equal(fade.outgoing.volume, 1, 'seeking does not touch the ramp');
  assert.equal(harness.app.getCrossfadeState(), fade, 'the fade is still in flight');

  completeCrossfade(harness);
  assert.equal(fade.incoming.currentTime, 0, 'finishing the fade keeps the new position');
  assert.equal(harness.byId('seek').value, '0');
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade: a media session play mid-fade resumes the incoming element', () => {
  const harness = createSandbox({ mediaSession: true });
  const session = harness.mediaSession;
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  const outgoing = primaryAudio(harness);

  clickRow(harness, 1);
  const fade = harness.app.getCrossfadeState();
  assert.ok(fade);
  const outgoingPlayCalls = outgoing.playCalls;
  const incomingPlayCalls = fade.incoming.playCalls;

  session.invoke('play');
  assert.equal(fade.incoming.playCalls, incomingPlayCalls + 1, 'play resumes the incoming element');
  assert.equal(outgoing.playCalls, outgoingPlayCalls, 'the fading element is not restarted');

  session.invoke('pause');
  assert.equal(harness.app.getCrossfadeState(), null, 'pause settles the fade first');
  assert.equal(fade.incoming.paused, true, 'the audible element is paused');
  assert.equal(outgoing.paused, true, 'and the released one is stopped');

  session.invoke('play');
  assert.equal(fade.incoming.paused, false, 'play resumes the element the user hears');
  assert.equal(outgoing.paused, true, 'never the released element');
  assert.equal(harness.app.state.isPlaying, true);
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade: pausing mid-fade cancels the ramp and resuming stays on one element', () => {
  const harness = createSandbox();
  importTracks(harness, ['a.mp3', 'b.mp3']);
  clickRow(harness, 0);
  clickRow(harness, 1);

  const fade = harness.app.getCrossfadeState();
  assert.ok(fade);
  runFramesAt(harness, 0);
  runFramesAt(harness, 1500);
  closeTo(fade.outgoing.volume, 0.5, 0.05, 'halfway through the fade the outgoing volume is');

  clickById(harness, 'play-pause');
  assert.equal(harness.app.getCrossfadeState(), null, 'pausing settles the fade');
  assert.equal(fade.incoming.paused, true);
  assert.equal(fade.outgoing.paused, true);
  assert.equal(harness.audios.filter((element) => element.preload === 'auto').length, 1,
    'one primary element survives the pause');

  // No orphaned ramp frame may move a volume after the fade was settled.
  const incomingVolume = fade.incoming.volume;
  const outgoingVolume = fade.outgoing.volume;
  flushFrames(harness, 8, 600);
  assert.equal(fade.incoming.volume, incomingVolume, 'no orphaned ramp frame moves the incoming volume');
  assert.equal(fade.outgoing.volume, outgoingVolume, 'no orphaned ramp frame moves the outgoing volume');
  assert.equal(harness.app.getCrossfadeState(), null);

  clickById(harness, 'play-pause');
  assert.equal(fade.incoming.paused, false, 'resuming plays the element the user hears');
  assert.equal(fade.incoming.playCalls, 2);
  assert.equal(harness.app.state.isPlaying, true);
  assert.equal(harness.app.state.currentIndex, 1);
  assert.equal(harness.audios.filter((element) => element.preload === 'auto').length, 1,
    'and it is still the only primary element');
  assert.deepEqual(harness.consoleErrors, []);
});

test('crossfade: manual prev through the playlist order crossfades as well', () => {
  const harness = createSandbox();
  const tracks = importTracks(harness, ['a.mp3', 'b.mp3', 'c.mp3']);
  clickRow(harness, 2);
  const outgoing = primaryAudio(harness);
  assert.deepEqual(Array.from(harness.app.state.history), [], 'a fresh selection records no history');

  clickById(harness, 'prev');

  const fade = harness.app.getCrossfadeState();
  assert.ok(fade, 'prev without history still crosses over');
  assert.equal(fade.outgoing, outgoing, 'the playing element fades out');
  assert.equal(fade.incoming.src, tracks[1].url);
  assert.equal(harness.app.state.currentIndex, 1);

  completeCrossfade(harness);
  assert.equal(primaryAudio(harness).src, tracks[1].url);
  assert.equal(harness.app.state.isPlaying, true);
  assert.equal(harness.audios.filter((element) => element.preload === 'auto').length, 1);
  assert.deepEqual(harness.consoleErrors, []);
});

/* =========================================================================
 * Generated WAV fixtures (scripts/make-fixtures.js)
 *
 * The fixtures are the only audio the project ships with (nothing is
 * committed: test/fixtures/ is gitignored and regenerated on demand). These
 * tests cover the generator itself, the CLI contract the README documents, and
 * the app's own import path fed with the real fixture bytes.
 * ====================================================================== */

/** Parse a RIFF/WAVE file without trusting the code that wrote it. */
function readWav(buffer) {
  assert.equal(buffer.toString('ascii', 0, 4), 'RIFF', 'RIFF magic');
  assert.equal(buffer.readUInt32LE(4), buffer.length - 8, 'the RIFF size covers the rest of the file');
  assert.equal(buffer.toString('ascii', 8, 12), 'WAVE', 'WAVE form');

  const chunks = [];
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    assert.ok(body + size <= buffer.length, `chunk "${id}" fits inside the file`);
    chunks.push({ id, size, body });
    offset = body + size + (size % 2); // chunks are word aligned
  }

  const fmt = chunks.find((chunk) => chunk.id === 'fmt ');
  const data = chunks.find((chunk) => chunk.id === 'data');
  assert.ok(fmt, 'the file has a fmt chunk');
  assert.ok(data, 'the file has a data chunk');
  assert.equal(fmt.size, 16, 'a PCM fmt chunk is 16 bytes');

  const format = {
    audioFormat: buffer.readUInt16LE(fmt.body),
    channels: buffer.readUInt16LE(fmt.body + 2),
    sampleRate: buffer.readUInt32LE(fmt.body + 4),
    byteRate: buffer.readUInt32LE(fmt.body + 8),
    blockAlign: buffer.readUInt16LE(fmt.body + 12),
    bitsPerSample: buffer.readUInt16LE(fmt.body + 14),
    dataBytes: data.size,
    dataOffset: data.body
  };
  format.duration = format.dataBytes / format.byteRate;
  return { format, chunks };
}

/** Every 16-bit sample of a mono PCM WAV. */
function readSamples(buffer, format) {
  const samples = [];
  for (let offset = format.dataOffset; offset + 2 <= format.dataOffset + format.dataBytes; offset += 2) {
    samples.push(buffer.readInt16LE(offset));
  }
  return samples;
}

function fixtureDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'music-player-fixtures-'));
}

test('fixtures: the generator writes short, valid, distinct WAV files', () => {
  const dir = fixtureDir();
  try {
    const written = makeFixtures.writeFixtures(dir);
    assert.ok(written.length >= 3, 'a few fixtures are generated');
    assert.equal(written.length, makeFixtures.FIXTURES.length);

    const durations = new Set();
    let totalBytes = 0;

    for (const entry of written) {
      const target = path.join(dir, entry.file);
      assert.ok(fs.existsSync(target), `${entry.file} exists`);
      assert.deepEqual(fs.readFileSync(target), entry.bytes, 'the returned bytes are what landed on disk');
      assert.equal(entry.changed, true, 'a fresh directory gets fresh files');
      assert.ok(entry.bytes.length < 64 * 1024, `${entry.file} stays small (${entry.bytes.length} bytes)`);
      totalBytes += entry.bytes.length;

      const { format } = readWav(entry.bytes);
      assert.equal(format.audioFormat, 1, 'uncompressed PCM');
      assert.equal(format.channels, 1, 'mono');
      assert.equal(format.sampleRate, makeFixtures.SAMPLE_RATE);
      assert.equal(format.bitsPerSample, 16, '16-bit samples');
      assert.equal(format.blockAlign, (format.channels * format.bitsPerSample) / 8);
      assert.equal(format.byteRate, format.sampleRate * format.blockAlign);
      closeTo(format.duration, entry.duration, 0.001, `${entry.file} lasts its declared duration`);
      assert.ok(format.duration > 0 && format.duration <= 5, 'fixtures stay short');

      // A real tone: audible, never clipping, and faded at both edges so it
      // does not click when a browser plays it.
      const samples = readSamples(entry.bytes, format);
      const peak = samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);
      assert.ok(peak > 1000, `${entry.file} is not silence (peak ${peak})`);
      assert.ok(peak < 32767, `${entry.file} leaves headroom and never clips (peak ${peak})`);
      assert.ok(samples.every((value) => value >= -32768 && value <= 32767), 'samples stay in range');
      assert.equal(samples[0], 0, 'the tone fades in');
      assert.equal(samples[samples.length - 1], 0, 'the tone fades out at the end');

      durations.add(entry.duration);
    }

    assert.equal(durations.size, written.length, 'every fixture has a distinct duration');
    assert.ok(totalBytes < 256 * 1024, `the whole fixture set is tiny (${totalBytes} bytes)`);

    // The file names also exercise the name parser and the extension whitelist.
    const parsed = written.map((entry) => core.parseTrackName(entry.file));
    assert.deepEqual(parsed.map((name) => name.artist), ['Test Tone', 'Test Tone', 'Test Tone', 'Test Tone']);
    assert.deepEqual(parsed.map((name) => name.title),
      ['Short Blip', 'One Second', 'Two Seconds', 'Three Seconds'],
      'the track number is stripped and "Artist - Title" is split');
    for (const entry of written) {
      assert.ok(core.isSupportedAudioFile(entry.file), `the app accepts ${entry.file}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fixtures: regenerating is deterministic and leaves up-to-date files alone', () => {
  const first = fixtureDir();
  const second = fixtureDir();
  try {
    const writtenA = makeFixtures.writeFixtures(first);
    const againA = makeFixtures.writeFixtures(first);
    assert.deepEqual(againA.map((entry) => entry.changed), writtenA.map(() => false),
      'an identical fixture is not rewritten (the generator is idempotent)');

    const writtenB = makeFixtures.writeFixtures(second);
    assert.equal(writtenB.length, writtenA.length);
    for (let index = 0; index < writtenA.length; index += 1) {
      assert.deepEqual(fs.readFileSync(path.join(second, writtenB[index].file)),
        fs.readFileSync(path.join(first, writtenA[index].file)),
        `${writtenA[index].file} is byte-identical across runs`);
      assert.ok(writtenA[index].bytes.equals(makeFixtures.buildWav(makeFixtures.FIXTURES[index])),
        'buildWav() is a pure function of its spec');
    }
  } finally {
    fs.rmSync(first, { recursive: true, force: true });
    fs.rmSync(second, { recursive: true, force: true });
  }
});

test('fixtures: `node scripts/make-fixtures.js` fills test/fixtures and reports it', () => {
  const run = (args) => childProcess.execFileSync(process.execPath, [FIXTURE_SCRIPT].concat(args || []), {
    cwd: ROOT,
    encoding: 'utf8'
  });

  const output = run([]);
  for (const spec of makeFixtures.FIXTURES) {
    assert.ok(output.indexOf(spec.file) >= 0, `the CLI names ${spec.file}`);
    const target = path.join(ROOT, 'test', 'fixtures', spec.file);
    assert.ok(fs.existsSync(target), `the CLI created ${target}`);
    const { format } = readWav(fs.readFileSync(target));
    closeTo(format.duration, spec.duration, 0.001, `${spec.file} on disk lasts its duration`);
  }
  assert.match(output, /test\/fixtures/, 'the CLI reports the default output directory');

  const secondRun = run([]);
  assert.equal((secondRun.match(/unchanged/g) || []).length, makeFixtures.FIXTURES.length,
    'a second run rewrites nothing');

  const dir = fixtureDir();
  try {
    const custom = run(['--out', dir]);
    assert.ok(fs.existsSync(path.join(dir, makeFixtures.FIXTURES[0].file)), '--out writes elsewhere');
    assert.ok(custom.indexOf(path.basename(dir)) >= 0 || custom.indexOf(dir) >= 0,
      'the CLI reports the custom directory');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  assert.match(run(['--help']), /Usage: node scripts\/make-fixtures\.js/, '--help documents the CLI');

  let failure = null;
  try {
    run(['--nope']);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, 'an unknown argument exits non-zero');
  assert.match(String(failure.stderr || failure.message), /unknown argument: --nope/);
});

test('fixtures: the app imports the generated WAVs and probes their durations', async () => {
  const dir = fixtureDir();
  try {
    const written = makeFixtures.writeFixtures(dir);
    const harness = createSandbox();
    assert.equal(harness.app.state.currentIndex, -1);

    const files = written.map((entry) => {
      // Real bytes behind a File stand-in: the import path reads them for the
      // (best-effort) cover scan, exactly like a real File would.
      const file = makeBytesFile(entry.file, 'audio/wav', entry.bytes);
      file.size = entry.bytes.length;
      file.lastModified = 1700000000000;
      return file;
    });

    selectFiles(harness, files);

    assert.equal(harness.app.state.tracks.length, written.length, 'every fixture imported');
    assert.deepEqual(rowTitles(harness), ['Short Blip', 'One Second', 'Two Seconds', 'Three Seconds']);
    assert.deepEqual(rowArtists(harness), ['Test Tone', 'Test Tone', 'Test Tone', 'Test Tone']);
    assert.deepEqual(rowDurations(harness), ['--:--', '--:--', '--:--', '--:--'],
      'durations come from probing, never from the import');
    assert.equal(harness.byId('empty-state').hidden, true);
    assert.equal(harness.app.state.currentIndex, -1, 'importing fixtures never starts playback');

    // The browsers read the true length from the WAV header; here the probes are
    // told what they would report (three run at a time, so feed them in order).
    for (let index = 0; index < written.length; index += 1) {
      const probes = harness.audios.filter((element) => element.preload === 'metadata');
      const probe = probes[index];
      assert.ok(probe, `a metadata probe was started for ${written[index].file}`);
      probe.duration = written[index].duration;
      probe.emit('loadedmetadata');
      await tick();
    }

    assert.deepEqual(rowDurations(harness), ['0:00', '0:01', '0:02', '0:03'],
      'the probed durations reach the rows');
    assert.deepEqual(
      Array.from(harness.app.state.tracks, (track) => track.duration),
      [0.5, 1, 2, 3]
    );

    // WAVs carry no ID3v2/MP4 tag, so the best-effort cover scan finds nothing
    // and must not disturb the import or log an error.
    await settle();
    assert.deepEqual(Array.from(harness.app.state.tracks, (track) => track.coverUrl), [null, null, null, null]);
    assert.deepEqual(harness.consoleErrors, []);
    assert.equal(harness.byId('status').classList.contains('is-error'), false);
    assert.match(harness.byId('status').textContent, /Added 4 tracks/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fixtures: the WAV bytes carry no embedded cover art and never break the parser', () => {
  for (const spec of makeFixtures.FIXTURES) {
    const bytes = makeFixtures.buildWav(spec);
    assert.equal(core.extractCoverArtFromBytes(bytes), null,
      `${spec.file} has no ID3v2/MP4 cover to find`);
    // Truncated and header-only inputs must be rejected, not thrown on.
    assert.equal(core.extractCoverArtFromBytes(bytes.slice(0, 4)), null);
    assert.equal(core.extractCoverArtFromBytes(bytes.slice(0, 44)), null);
    assert.equal(core.extractCoverArtFromBytes(new Uint8Array(0)), null);
  }
});

test('fixtures: the generated directory is gitignored and the generator is a plain Node script', () => {
  const ignoreLines = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && line.charAt(0) !== '#')
    .map((line) => line.replace(/^\//, '').replace(/\/$/, ''));
  assert.ok(ignoreLines.indexOf('test/fixtures') >= 0,
    'test/fixtures/ must never be committed — it is regenerated on demand');

  const source = fs.readFileSync(FIXTURE_SCRIPT, 'utf8');
  assert.match(source, /require\('node:fs'\)/, 'the generator uses Node built-ins only');
  assert.ok(!/require\('(?!node:)/.test(source), 'the generator has no third-party dependency');
  assert.ok(!/^\s*(?:import|export)\b/m.test(source), 'the generator is a classic CommonJS script');
  assert.match(source, /require\.main === module/,
    'requiring the generator (as these tests do) must not write any file');

  // No randomness and no clock reads outside the comments: the fixtures are
  // byte-identical on every run.
  const code = source
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
    .join('\n');
  assert.ok(!/Math\.random/.test(code), 'the generator never uses Math.random()');
  assert.ok(!/Date\.now|new Date\(/.test(code), 'the generator never reads the clock');

  // The CLI entry point the README documents exists and is executable by Node.
  assert.ok(fs.existsSync(FIXTURE_SCRIPT));
  const printed = childProcess.execFileSync(process.execPath, [FIXTURE_SCRIPT, '--help'], {
    cwd: ROOT,
    encoding: 'utf8'
  });
  assert.match(printed, /--out DIR/, 'the CLI documents its --out flag');
});
