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

function occurrences(haystack, id) {
  return haystack.match(new RegExp(`id="${id}"`, 'g')) || [];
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
