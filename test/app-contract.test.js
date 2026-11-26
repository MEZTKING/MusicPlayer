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
    return Promise.resolve();
  }

  pause() {
    this.pauseCalls += 1;
  }
}

function createSandbox() {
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
    app: box.window.MusicPlayerApp,
    byId: (id) => doc.getElementById(id),
    pendingTimers: () => Array.from(timers.values()).filter((timer) => !timer.cleared)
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
