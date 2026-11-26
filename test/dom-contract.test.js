'use strict';

/**
 * Static contract checks for the static shell: index.html, css/styles.css and
 * the classic script wiring. These tests parse the files as text so they run on
 * plain Node (20+) with no browser and no dependencies.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'css/styles.css'), 'utf8');

const REQUIRED_IDS = [
  'file-input',
  'folder-input',
  'clear',
  'search',
  'export-m3u',
  'import-m3u',
  'playlist',
  'empty-state',
  'sort-title',
  'sort-artist',
  'sort-duration',
  'density-toggle',
  'now-title',
  'now-artist',
  'cover-art',
  'visualizer',
  'play-pause',
  'prev',
  'next',
  'shuffle',
  'repeat',
  'seek',
  'current-time',
  'duration',
  'volume',
  'mute',
  'status',
  'queue-panel',
  'up-next-list',
  'history-list',
  'clear-queue',
  'storage-meter',
  'clear-site-data'
];

/** Ids the shell may carry beyond the required list (internal helpers). */
const EXTRA_IDS = ['m3u-input', 'queue-toggle'];

/**
 * Count `id="..."` attributes. The leading whitespace anchor keeps the match on
 * a real attribute, so `aria-controls="clear"` or `data-id="clear"` can never be
 * mistaken for the element with that id.
 */
function occurrences(haystack, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return haystack.match(new RegExp(`\\sid="${escaped}"`, 'g')) || [];
}

function readSource(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

function tagFor(id) {
  return (
    html.match(new RegExp(`<[a-z]+[^>]*\\sid="${id}"[^>]*>`, 'i')) || []
  )[0];
}

test('shell files exist', () => {
  for (const file of ['index.html', 'css/styles.css', 'js/player-core.js', 'js/app.js']) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} should exist`);
  }
});

test('every required id appears exactly once', () => {
  for (const id of REQUIRED_IDS) {
    const found = occurrences(html, id);
    assert.equal(found.length, 1, `#${id} should appear exactly once, found ${found.length}`);
  }
});

test('index.html has no duplicate element ids', () => {
  const ids = Array.from(html.matchAll(/\sid="([^"]+)"/g), (match) => match[1]);
  const seen = new Set();
  for (const id of ids) {
    assert.ok(!seen.has(id), `duplicate id: ${id}`);
    seen.add(id);
  }
  assert.ok(ids.length >= REQUIRED_IDS.length);
});

test('scripts are classic (no modules) and player-core loads before app', () => {
  const scriptTags = Array.from(html.matchAll(/<script\b([^>]*)>/gi), (match) => match[1]);
  assert.ok(scriptTags.length >= 2, 'expected at least two script tags');
  for (const attrs of scriptTags) {
    assert.ok(!/type\s*=\s*["']?module/i.test(attrs), `script must not be a module: <script${attrs}>`);
  }

  const srcs = Array.from(html.matchAll(/<script\b[^>]*\bsrc\s*=\s*"([^"]+)"/gi), (match) => match[1]);
  assert.ok(srcs.includes('js/player-core.js'), 'js/player-core.js should be loaded');
  assert.ok(srcs.includes('js/app.js'), 'js/app.js should be loaded');
  assert.ok(
    srcs.indexOf('js/player-core.js') < srcs.indexOf('js/app.js'),
    'js/player-core.js must be loaded before js/app.js'
  );

  // Defer/async would break the "core before app" guarantee.
  for (const attrs of scriptTags) {
    assert.ok(!/\basync\b/i.test(attrs), 'scripts must not be async');
    assert.ok(!/\sdefer\b/i.test(attrs), 'scripts must not be deferred');
  }
});

test('every local asset referenced by index.html exists', () => {
  const refs = Array.from(html.matchAll(/\s(?:src|href)="([^"]+)"/gi), (match) => match[1]);
  const localRefs = refs.filter((ref) => !/^(?:[a-z]+:|\/\/|#)/i.test(ref));
  assert.ok(localRefs.length >= 1, 'index.html should reference local assets');
  for (const ref of localRefs) {
    const target = path.join(ROOT, ref.split(/[?#]/)[0]);
    assert.ok(fs.existsSync(target), `missing local asset: ${ref}`);
  }
});

test('stylesheet defines flat light + dark themes with custom properties', () => {
  assert.match(css, /:root\s*\{[\s\S]*?--accent:/, ':root should declare custom properties');
  assert.match(css, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[\s\S]*?--bg:/,
    'a prefers-color-scheme: dark block should override the palette');
});

test('playlist scrolls while the player bar stays fixed', () => {
  assert.match(css, /\.player-bar\s*\{[^}]*position:\s*fixed/, '.player-bar should be position: fixed');
  assert.match(css, /\.player-bar\s*\{[^}]*bottom:\s*0/, '.player-bar should sit at the bottom');
  assert.match(css, /\.playlist-scroll\s*\{[^}]*overflow-y:\s*auto/,
    '.playlist-scroll should scroll vertically');
});

test('#empty-state is present and visible on load', () => {
  const tag = (html.match(/<p[^>]*\sid="empty-state"[^>]*>/i) || [])[0];
  assert.ok(tag, '#empty-state should be a <p> element');
  assert.ok(!/\shidden(\s|>|=)/.test(tag), '#empty-state must not start hidden');
  assert.ok(!/#empty-state\s*\{[^}]*display:\s*none/.test(css), '#empty-state must not be display: none');
});

test('queue panel starts collapsed and is controlled by a toggle', () => {
  const panelTag = (html.match(/<section[^>]*\sid="queue-panel"[^>]*>/i) || [])[0];
  assert.ok(panelTag, '#queue-panel should be a <section> element');
  assert.match(panelTag, /\shidden(\s|>)/, '#queue-panel should start collapsed');

  const toggleTag = (html.match(/<button[^>]*id="queue-toggle"[^>]*>/i) || [])[0];
  assert.ok(toggleTag, 'a queue toggle button should exist');
  assert.match(toggleTag, /aria-controls="queue-panel"/);
  assert.match(toggleTag, /aria-expanded="false"/);
});

test('visualizer canvas has explicit dimensions', () => {
  const canvasTag = (html.match(/<canvas[^>]*\sid="visualizer"[^>]*>/i) || [])[0];
  assert.ok(canvasTag, '#visualizer should be a <canvas>');
  assert.match(canvasTag, /\swidth="\d+"/);
  assert.match(canvasTag, /\sheight="\d+"/);
});

test('#cover-art starts empty so the placeholder shows until a track has art', () => {
  const imgTag = (html.match(/<img[^>]*\sid="cover-art"[^>]*>/i) || [])[0];
  assert.ok(imgTag, '#cover-art should be an <img> element');
  assert.match(imgTag, /\salt=""/, 'the empty cover is decorative');
  assert.ok(!/\ssrc\s*=/i.test(imgTag), '#cover-art must not ship with a src');
  assert.match(html, /<div class="cover-frame">\s*<img id="cover-art"/,
    'the image should sit inside the cover frame');

  // No src: the <img> hides and the frame's ::after glyph is the placeholder.
  assert.match(css, /\.cover-art:not\(\[src\]\)\s*\{[^}]*visibility:\s*hidden/,
    'an image without a src must not draw a broken-image icon');
  assert.match(css, /\.cover-frame::after\s*\{[^}]*content:/,
    'the cover frame should draw a placeholder glyph');
});

test('js/player-core.js is a UMD helper usable as a Node module', () => {
  const core = require(path.join(ROOT, 'js', 'player-core.js'));
  assert.equal(typeof core, 'object');
  assert.equal(core.SETTINGS_KEY, 'music-player-settings.v1');
  assert.equal(core.DB_NAME, 'music-player-library');
  assert.equal(core.DB_VERSION, 1);
  assert.deepEqual(core.REPEAT_MODES, ['off', 'all', 'one']);
});

test('#search, #export-m3u, #import-m3u and the hidden .m3u picker are wired in the shell', () => {
  const search = (html.match(/<input[^>]*\sid="search"[^>]*>/i) || [])[0];
  assert.ok(search, '#search should be an <input>');
  assert.match(search, /type="search"/);
  assert.match(search, /aria-label="Search playlist"/, 'the search box needs an accessible name');

  assert.match(html, /<button[^>]*id="export-m3u"[^>]*>/, '#export-m3u should be a button');
  assert.match(html, /<button[^>]*id="import-m3u"[^>]*>/, '#import-m3u should be a button');

  const picker = (html.match(/<input[^>]*\sid="m3u-input"[^>]*>/i) || [])[0];
  assert.ok(picker, 'a hidden .m3u file input should exist for the importer');
  assert.match(picker, /type="file"/);
  assert.match(picker, /accept="[^"]*\.m3u/, 'the picker only offers .m3u files');
});

test('the stylesheet carries the playlist-editing hooks (filter, drag, row actions)', () => {
  // Filtered rows must actually disappear, and .track-row's display: grid would
  // otherwise beat the [hidden] UA rule.
  assert.match(css, /\.track-row\.is-filtered\s*\{[^}]*display:\s*none/,
    '.is-filtered rows must be hidden');
  assert.match(css, /\.track-row\[draggable="true"\][^{]*\{[^}]*cursor:\s*grab/,
    'draggable rows should look draggable');
  assert.match(css, /\.track-row\.is-dragging\s*\{/, 'the dragged row needs a visual state');
  assert.match(css, /\.row-action\s*\{/, 'row actions (remove, later play-next) are styled');
  assert.match(css, /\.remove-track:hover\s*\{[^}]*color:\s*var\(--danger\)/,
    'the remove action should read as destructive');
});

test('the sortable column headers and the density toggle exist as buttons', () => {
  for (const key of ['title', 'artist', 'duration']) {
    const tag = (html.match(new RegExp(`<button[^>]*\\sid="sort-${key}"[^>]*>`, 'i')) || [])[0];
    assert.ok(tag, `#sort-${key} should be a <button>`);
    assert.match(tag, /type="button"/);
    assert.match(tag, new RegExp(`data-sort-key="${key}"`), `#sort-${key} names its column`);
    assert.match(tag, /aria-pressed="false"/, 'no column starts sorted');
    assert.match(tag, /title="Sort by /, `#sort-${key} explains itself`);
  }
  assert.match(html, /class="toolbar-label"[^>]*>Sort</, 'the toolbar labels the sort controls');
  assert.match(html, /<button[^>]*\sid="sort-title"[^>]*>\s*Title\s*<\/button>/,
    'the title header is labelled like a column');

  const densityTag = (html.match(/<button[^>]*\sid="density-toggle"[^>]*>/i) || [])[0];
  assert.ok(densityTag, '#density-toggle should be a <button>');
  assert.match(densityTag, /type="button"/);
  assert.match(densityTag, /aria-pressed="false"/, 'the list starts comfortable');
  assert.match(html, /<button[^>]*id="density-toggle"[^>]*>\s*Compact\s*<\/button>/,
    'the toggle is labelled');
});

test('the sort controls sit in the playlist toolbar above the tracks', () => {
  const toolbar = (html.match(/<div class="playlist-toolbar">[\s\S]*?<\/div>/) || [])[0];
  assert.ok(toolbar, 'a .playlist-toolbar should exist');
  for (const id of ['sort-title', 'sort-artist', 'sort-duration', 'density-toggle']) {
    assert.ok(toolbar.includes(`id="${id}"`), `#${id} belongs to the sort toolbar`);
  }
  assert.ok(
    html.indexOf('id="sort-title"') < html.indexOf('id="playlist"'),
    'the headers come before the list they sort'
  );
});

test('the stylesheet compacts the rows when #playlist has .compact', () => {
  const basePadding = Number((/\.track-row\s*\{[^}]*padding:\s*(\d+)px/.exec(css) || [])[1]);
  const compactPadding = Number(
    (/\.playlist\.compact\s+\.track-row\s*\{[^}]*padding:\s*(\d+)px/.exec(css) || [])[1]
  );
  assert.ok(basePadding > 0, '.track-row has a base padding');
  assert.ok(compactPadding > 0, '.playlist.compact .track-row has its own padding');
  assert.ok(compactPadding < basePadding, 'compact rows are shorter than comfortable ones');

  assert.match(css, /\.playlist\.compact\s+\.track-title\s*\{[^}]*font-size:/,
    'compact mode tightens the title type');
  assert.match(css, /\.playlist\.compact\s+\.track-artist\s*\{[^}]*font-size:/,
    'compact mode tightens the artist type');

  // The sort direction is drawn by CSS from the data-direction the app sets,
  // and the active header is visually distinct.
  assert.match(css, /\.sort-button\.is-active\s*\{/, 'the active column is highlighted');
  assert.match(css, /\.sort-button\[data-direction="asc"\]::after\s*\{[^}]*content:/,
    'ascending shows an arrow');
  assert.match(css, /\.sort-button\[data-direction="desc"\]::after\s*\{[^}]*content:/,
    'descending shows an arrow');
  assert.match(css, /\.button\.is-active\s*\{/, 'the density toggle reuses the active button style');
});

test('app.js wires the sort headers to the pure helper and the compact class to #playlist', () => {
  const app = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');

  assert.match(app, /core\.sortTracks\(/, 'sorting goes through PlayerCore.sortTracks');
  for (const id of ['sort-title', 'sort-artist', 'sort-duration', 'density-toggle']) {
    assert.ok(app.includes(`'${id}'`), `app.js should reference #${id}`);
  }
  assert.match(app, /toggleClass\(refs\.playlist,\s*'compact'/, '.compact is set on #playlist');
  assert.match(app, /aria-sort/, 'the headers expose aria-sort');
  assert.match(app, /data-direction/, 'the headers expose the arrow direction');
});

/* =========================================================================
 * The rest of the static shell contract: exactly the ids we expect, classic
 * scripts only (no modules, no bundler, no network), and the markup/CSS hooks
 * js/app.js drives at runtime.
 * ====================================================================== */

test('the shell carries no ids beyond the required set and its two helpers', () => {
  const ids = Array.from(html.matchAll(/\sid="([^"]+)"/g), (match) => match[1]);
  const allowed = new Set([...REQUIRED_IDS, ...EXTRA_IDS]);

  for (const id of ids) {
    assert.ok(allowed.has(id), `unexpected id #${id} in index.html`);
  }
  for (const id of REQUIRED_IDS) {
    assert.ok(ids.includes(id), `#${id} is missing from index.html`);
  }
  assert.equal(
    ids.length,
    REQUIRED_IDS.length + EXTRA_IDS.length,
    'every id is accounted for exactly once'
  );
});

test('the shell loads one stylesheet and exactly the two classic scripts, in order', () => {
  const stylesheets = Array.from(html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/gi),
    (match) => match[0]);
  assert.equal(stylesheets.length, 1, 'exactly one stylesheet');
  assert.match(stylesheets[0], /href="css\/styles\.css"/);

  const srcs = Array.from(html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi), (match) => match[1]);
  assert.deepEqual(srcs, ['js/player-core.js', 'js/app.js'],
    'the shell loads only the two app scripts, core first');
  assert.equal((html.match(/<script\b/gi) || []).length, 2, 'no extra script tags');

  // The scripts live at the end of <body>, after the markup they bind to.
  assert.ok(html.indexOf('id="playlist"') < html.indexOf('js/player-core.js'),
    'the markup comes before the scripts');
  assert.match(html, /<\/footer>[\s\S]*<script src="js\/player-core\.js">/,
    'both scripts load after the player bar');
});

test('the app scripts are classic scripts: no ES module syntax, no bundler', () => {
  for (const file of ['js/player-core.js', 'js/app.js']) {
    const source = readSource(file);
    assert.ok(!/^\s*(?:import|export)\b/m.test(source),
      `${file} must not use import/export statements`);
    assert.ok(!/\bimport\s*\(/.test(source), `${file} must not use dynamic import()`);
    assert.ok(!/\brequire\s*\(/.test(source), `${file} must not require() at runtime`);
  }

  // player-core is UMD: it exposes a browser global and a Node module export.
  const core = readSource('js/player-core.js');
  assert.match(core, /typeof module === 'object'/, 'player-core detects CommonJS');
  assert.match(core, /module\.exports =/, 'player-core exports for the Node tests');
  assert.match(core, /root\.PlayerCore = factory\(\)/, 'player-core hangs its API off the window');
  assert.match(readSource('js/app.js'), /window\.MusicPlayerApp\s*=/, 'app.js exposes its API on window');
});

test('the app makes no runtime network calls', () => {
  for (const file of ['js/player-core.js', 'js/app.js']) {
    const source = readSource(file);
    for (const forbidden of [/\bfetch\s*\(/, /\bXMLHttpRequest\b/, /\bWebSocket\b/,
      /\bEventSource\b/, /sendBeacon/]) {
      assert.ok(!forbidden.test(source), `${file} must not reference ${forbidden}`);
    }
  }

  const refs = Array.from(html.matchAll(/\s(?:src|href)="([^"]+)"/gi), (match) => match[1]);
  for (const ref of refs) {
    assert.ok(!/^(?:https?:)?\/\//i.test(ref), `index.html must not load remote assets: ${ref}`);
  }
});

test('the storage panel exposes a meter with its fill and text hooks', () => {
  const meter = tagFor('storage-meter');
  assert.ok(meter, '#storage-meter should exist');
  assert.match(meter, /role="meter"/, 'the meter is announced as a meter');
  assert.match(meter, /aria-valuemin="0"/);
  assert.match(meter, /aria-valuemax="100"/);
  assert.match(meter, /aria-valuenow="0"/, 'it starts empty');
  assert.match(meter, /aria-label="[^"]+"/, 'the meter needs a label');

  assert.match(html, /id="storage-meter"[\s\S]*?data-meter-fill[\s\S]*?<\/div>/,
    'the fill element sits inside the meter');
  assert.match(html, /data-meter-text/, 'the meter has a text readout');
  assert.match(css, /\.meter-fill\s*\{[^}]*background:\s*var\(--accent\)/,
    'the meter fill uses the accent colour');

  const clearButton = tagFor('clear-site-data');
  assert.ok(clearButton, '#clear-site-data should exist');
  assert.match(clearButton, /<button/, 'it is a real button');
  assert.match(clearButton, /type="button"/);
});

test('the player bar exposes the transport, seek, volume and status contract', () => {
  const seek = tagFor('seek');
  assert.ok(seek, '#seek should exist');
  assert.match(seek, /type="range"/);
  assert.match(seek, /min="0"/);
  assert.match(seek, /max="100"/, 'the seek bar works in percent of the duration');
  assert.match(seek, /aria-label="[^"]+"/, '#seek needs an accessible name');
  assert.match(html, /class="seek-row"[\s\S]*?id="current-time"[\s\S]*?id="seek"[\s\S]*?id="duration"/,
    'the times sit either side of the seek bar');

  const volume = tagFor('volume');
  assert.ok(volume, '#volume should exist');
  assert.match(volume, /type="range"/);
  assert.match(volume, /min="0"/);
  assert.match(volume, /max="1"/);
  assert.match(volume, /step="0\.01"/, 'volume moves in 1% steps');
  assert.match(volume, /aria-label="[^"]+"/);

  const playPause = tagFor('play-pause');
  assert.match(playPause, /aria-pressed="false"/, 'play/pause reports its state');
  assert.match(html, /id="play-pause"[\s\S]*?class="icon[^"]*icon-play"[\s\S]*?class="icon[^"]*icon-pause"/,
    'play/pause ships both glyphs; CSS swaps them');

  for (const id of ['prev', 'next', 'shuffle', 'repeat', 'mute', 'play-pause']) {
    const tag = tagFor(id);
    assert.ok(tag, `#${id} should exist`);
    assert.match(tag, /<button/, `#${id} is a button`);
    assert.match(tag, /type="button"/, `#${id} must not submit a form`);
    assert.match(tag, /aria-label="[^"]+"/, `#${id} needs an accessible name`);
  }
  assert.match(tagFor('shuffle'), /aria-pressed="false"/, 'shuffle starts off');
  assert.match(tagFor('repeat'), /aria-pressed="false"/, 'repeat starts off');
  assert.match(tagFor('mute'), /aria-pressed="false"/, 'sound starts on');

  const status = tagFor('status');
  assert.ok(status, '#status should exist');
  assert.match(status, /role="status"/, '#status is a live region');
  assert.match(status, /aria-live="polite"/);
  assert.match(css, /\.status\.is-error\s*\{[^}]*var\(--danger\)/,
    'errors are styled distinctly');
});

test('the queue panel lists up-next and history with their own placeholders', () => {
  const panel = tagFor('queue-panel');
  assert.ok(panel, '#queue-panel should exist');
  assert.match(panel, /aria-label="[^"]+"/, 'the panel is a labelled region');

  for (const id of ['up-next-list', 'history-list']) {
    const tag = tagFor(id);
    assert.ok(tag, `#${id} should exist`);
    assert.match(tag, /^<ul/, `#${id} is a list`);
  }
  assert.match(html, /id="up-next-list"[\s\S]*?data-queue-empty="up-next"/,
    'up next has its "nothing queued" note');
  assert.match(html, /id="history-list"[\s\S]*?data-queue-empty="history"/,
    'history has its "nothing played" note');
  for (const which of ['up-next', 'history']) {
    const note = (html.match(
      new RegExp(`<p[^>]*data-queue-empty="${which}"[^>]*>`, 'i')) || [])[0];
    assert.ok(note, `the ${which} placeholder is a paragraph`);
    assert.ok(!/\shidden(\s|>|=)/.test(note), `the ${which} placeholder starts visible`);
  }

  const clearQueue = tagFor('clear-queue');
  assert.ok(clearQueue, '#clear-queue should exist');
  assert.match(clearQueue, /<button/);
  assert.match(clearQueue, /type="button"/);
  assert.match(html, /class="queue-panel-header"[\s\S]*?id="clear-queue"/,
    'clear queue belongs to the panel header');
  assert.ok(html.indexOf('id="clear-queue"') < html.indexOf('id="up-next-list"'),
    'the header comes before the lists it clears');

  assert.match(css, /\.queue-panel\s*\{[^}]*bottom:\s*calc\(var\(--player-height\)/,
    'the queue panel stacks above the fixed player bar');
  assert.match(css, /\.queue-empty\[hidden\]\s*\{[^}]*display:\s*none/,
    'a placeholder with content hides itself');
});

test('#playlist is an ordered list beside the empty-state note inside the scroll area', () => {
  const list = tagFor('playlist');
  assert.ok(list, '#playlist should exist');
  assert.match(list, /^<ul/, '#playlist is a <ul>');
  assert.match(list, /aria-label="[^"]+"/, '#playlist is labelled for screen readers');
  assert.match(html, /class="playlist-scroll"[\s\S]*?id="playlist"[\s\S]*?id="empty-state"[\s\S]*?<\/div>/,
    '#empty-state is a sibling of the list, inside the scroll container');
  assert.match(css, /\.playlist\s*\{[^}]*list-style:\s*none/, 'the list drops its bullets');
});

test('the stylesheet carries every playback and queue state hook the app toggles', () => {
  // Row states.
  assert.match(css, /\.track-row\.is-current\s*\{[^}]*background:\s*var\(--accent-soft\)/,
    'the playing row is highlighted');
  assert.match(css, /\.track-row\.is-failed[^{]*\{[^}]*var\(--danger\)/,
    'a failed row is marked in the danger colour');
  assert.match(css, /\.track-row\.is-drop-target\s*\{/, 'drag-over rows get a drop target state');

  // Transport states: pure CSS icon swapping.
  assert.match(css, /\.is-playing \.icon-play,\s*\.is-muted \.icon-volume\s*\{[^}]*display:\s*none/,
    'the playing state hides the play glyph');
  assert.match(css, /\.is-playing \.icon-pause,\s*\.is-muted \.icon-muted\s*\{[^}]*display:\s*block/,
    'the playing state shows the pause glyph');
  assert.match(css, /\.transport-button\.toggle\.is-active/,
    'shuffle/repeat show their on state');
  assert.match(css, /\.transport-button\.is-repeat-one::after\s*\{[^}]*content:/,
    'repeat-one is distinguishable from repeat-all');

  // Row actions and queue items.
  assert.match(css, /\.play-next:hover\s*\{[^}]*color:\s*var\(--accent\)/,
    'play-next reads as an action');
  assert.match(css, /\.queue-item-title\s*\{/, 'queue entries render a title line');
  assert.match(css, /\.queue-item-artist\s*\{/, 'queue entries render an artist line');

  // Player bar pieces.
  assert.match(css, /\.visualizer\s*\{[^}]*height:/, 'the visualizer canvas is sized by CSS');
  assert.match(css, /\.seek,\s*\.volume\s*\{/, 'the sliders share one style');
  assert.match(css, /\.cover-frame::after\s*\{[^}]*content:/, 'the cover frame has a placeholder');
});

test('the shell ships the no-script note and stays a single document', () => {
  assert.match(html, /<noscript>[\s\S]*<\/noscript>/, 'a <noscript> note explains the requirement');
  assert.match(html, /<html lang="[^"]+">/, 'the document declares its language');
  assert.match(html, /<meta name="viewport"/, 'the shell is mobile ready');
  assert.match(html, /<meta name="color-scheme" content="light dark"/,
    'the browser is told both themes are supported');
  assert.equal((html.match(/<h1\b/gi) || []).length, 1, 'exactly one <h1>');
});

test('the import controls take audio files and folders, and the label drives the picker', () => {
  const fileInput = tagFor('file-input');
  assert.ok(fileInput, '#file-input should exist');
  assert.match(fileInput, /type="file"/);
  assert.match(fileInput, /\smultiple/, '#file-input accepts several files at once');
  assert.match(fileInput, /accept="[^"]*audio\/\*/, 'the picker offers audio files');
  assert.match(fileInput, /\.wav/, 'the generated .wav fixtures can be picked');
  assert.match(html, /<label[^>]*\sfor="file-input"/, 'the hidden picker has a visible label');

  const folderInput = tagFor('folder-input');
  assert.ok(folderInput, '#folder-input should exist');
  assert.match(folderInput, /type="file"/);
  assert.match(folderInput, /\smultiple/);
  assert.match(folderInput, /\swebkitdirectory/, 'a whole folder can be added');
  assert.match(html, /<label[^>]*\sfor="folder-input"/, 'the folder picker has a visible label');

  // Both pickers are visually hidden but still operable (the labels are the UI).
  assert.match(fileInput, /class="visually-hidden"/);
  assert.match(css, /\.visually-hidden\s*\{/, 'the utility class that hides the pickers exists');

  const clearButton = tagFor('clear');
  assert.ok(clearButton, '#clear should exist');
  assert.match(clearButton, /<button/);
  assert.match(clearButton, /type="button"/, '#clear must not submit a form');
});
