'use strict';

/**
 * Static contract checks for the static shell: index.html, the design tokens
 * (design/tokens.css), the app stylesheet (css/styles.css) and the classic
 * script wiring. These tests parse the files as text so they run on plain
 * Node (20+) with no browser and no dependencies.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'css/styles.css'), 'utf8');
const tokens = fs.readFileSync(path.join(ROOT, 'design', 'tokens.css'), 'utf8');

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

/** Strip comments so prose can never satisfy a style assertion. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Declarations of the first block whose header matches `header` (a regex that
 * stops just before the opening brace). Blocks in these stylesheets never nest.
 */
function blockFor(source, header) {
  const match = header.exec(source);
  if (!match) return null;
  const open = source.indexOf('{', match.index + match[0].length - 1);
  const close = open === -1 ? -1 : source.indexOf('}', open);
  return open === -1 || close === -1 ? null : source.slice(open + 1, close);
}

/** The `--custom-property` declarations of a block, as a Map. */
function customProps(block) {
  const props = new Map();
  for (const match of (block || '').matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    props.set(match[1].toLowerCase(), match[2].trim());
  }
  return props;
}

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True when a css url() value is a local relative path: no scheme (http:,
 * data:), no protocol-relative //, and no root-absolute / — the last still
 * resolves under http:// but points outside the app and breaks the page
 * when it is opened straight from file://.
 */
function isLocalRelativeUrl(url) {
  return !/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i.test(url);
}

test('the shell files include the design tokens', () => {
  for (const file of ['index.html', 'css/styles.css', 'design/tokens.css', 'design/DESIGN.md',
    'js/player-core.js', 'js/app.js']) {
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

test('design/tokens.css defines the Record Shop Sleeve palette for both themes', () => {
  const light = customProps(blockFor(tokens, /:root\s*/));
  const dark = customProps(
    blockFor(tokens, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*/)
  );
  assert.ok(light.size > 0, 'design/tokens.css should declare the light palette on :root');
  assert.ok(dark.size > 0, 'design/tokens.css should override the palette for prefers-color-scheme: dark');

  // The eight palette colours, straight from design/DESIGN.md.
  const palette = {
    '--color-background': ['#f4ede0', '#1c1713'],
    '--color-surface': ['#fbf7ee', '#262019'],
    '--color-text': ['#231b15', '#f1e7d6'],
    '--color-muted': ['#6b5e52', '#a89a89'],
    '--color-accent': ['#c23b22', '#e8694f'],
    '--color-accent-text': ['#ffffff', '#1c1713'],
    '--color-groove-line': ['#d9cdb9', '#3a3128'],
    '--color-vinyl-black': ['#0e0b09', '#0e0b09']
  };
  for (const [name, [lightValue, darkValue]] of Object.entries(palette)) {
    assert.equal(light.get(name), lightValue, `${name} in the light theme`);
    assert.equal(dark.get(name), darkValue, `${name} in the dark theme`);
  }

  // Type and corner tokens live here too: no other file names a font or radius.
  assert.equal(light.get('--font-display'), 'Fraunces, Georgia, serif');
  assert.equal(light.get('--font-body'), '"Instrument Sans", system-ui, sans-serif');
  assert.equal(light.get('--radius'), '4px');
});

test('css/styles.css aliases the design tokens onto the custom properties the app and tests use', () => {
  const root = blockFor(css, /:root\s*/);
  const props = customProps(root);
  assert.ok(props.size > 0, 'css/styles.css should declare custom properties on :root');

  // Every colour the component rules reference resolves to a design token.
  const aliases = {
    '--bg': '--color-background',
    '--surface': '--color-surface',
    '--border': '--color-groove-line',
    '--text': '--color-text',
    '--text-muted': '--color-muted',
    '--accent': '--color-accent',
    '--accent-soft': '--color-accent-soft',
    '--accent-text': '--color-accent-text',
    '--danger': '--color-danger',
    '--danger-soft': '--color-danger-soft',
    '--focus': '--color-focus'
  };
  for (const [name, token] of Object.entries(aliases)) {
    assert.equal(props.get(name), `var(${token})`, `${name} should come from ${token}`);
  }

  // The visualizer resolves its bar colour from --accent at runtime, so that
  // name must stay a real custom property in the cascade (js/app.js ~3448).
  assert.match(stripComments(css), /var\(--accent\)/, 'component rules still use --accent');

  // Layout values the design system does not define stay in the app sheet, and
  // body padding-bottom + .queue-panel bottom both derive from --player-height.
  assert.equal(props.get('--gap'), '12px');
  assert.equal(props.get('--player-height'), '132px', 'desktop player height');
  assert.match(props.get('--transition') || '', /\d+m?s/, '--transition stays a real duration');
  assert.equal(props.get('--font-sans'), 'var(--font-body)', 'body type is Instrument Sans');

  // The tabular stack is type, so it is a design token too: no stylesheet
  // outside design/tokens.css names a font.
  assert.match(tokens, /--font-mono:\s*[^;]+monospace/, 'tabular durations keep the mono stack');
  assert.doesNotMatch(css, /--font-mono:/, 'the mono stack is declared in design/tokens.css');

  const mobile = customProps(blockFor(css, /@media\s*\(max-width:\s*820px\)\s*/));
  assert.equal(mobile.get('--player-height'), '210px', 'the small-screen player height is kept');

  // One 4px corner token for the whole app: nothing rounds beyond it.
  assert.match(props.get('--radius-sm') || '', /var\(--radius\)/, '--radius-sm derives from --radius');
  assert.match(props.get('--radius-pill') || '', /var\(--radius\)/, 'no pill corners in this look');
});

test('css/styles.css writes no colour of its own', () => {
  const declarations = stripComments(css);
  assert.doesNotMatch(declarations, /#[0-9a-f]{3,8}\b/i, 'no hex colour literals in css/styles.css');
  assert.doesNotMatch(declarations, /\b(?:rgba?|hsla?)\s*\(/i,
    'no rgb()/hsl() colour literals in css/styles.css');
});

test('the design fonts are self-hosted: local .woff2 files, no remote font loading', () => {
  // Every @font-face in BOTH stylesheets is inspected. css/styles.css declares
  // none of its own today, but if one ever appears there its sources are held
  // to exactly the same rule as the token faces: a scheme, a protocol-relative
  // //, or a root-absolute / would fetch something remote or outside the app
  // and break both the offline promise and a file:// load.
  const stylesheets = [
    { file: 'design/tokens.css', dir: path.join(ROOT, 'design'), text: tokens },
    { file: 'css/styles.css', dir: path.join(ROOT, 'css'), text: css }
  ];
  const faces = [];
  for (const sheet of stylesheets) {
    for (const match of stripComments(sheet.text).matchAll(/@font-face\s*\{([^}]*)\}/g)) {
      faces.push({ file: sheet.file, dir: sheet.dir, body: match[1] });
    }
  }
  assert.ok(faces.length >= 3, 'Fraunces (roman + italic) and Instrument Sans should be declared');

  const families = new Set();
  const styles = new Set();
  for (const face of faces) {
    assert.match(face.body, /font-display:\s*swap/,
      `${face.file}: every face swaps in while it loads`);
    assert.match(face.body, /font-weight:\s*\d+/,
      `${face.file}: every face declares the weights it covers`);

    const urls = Array.from(face.body.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g), (match) => match[1]);
    assert.equal(urls.length, 1, `${face.file}: one source per face`);
    const url = urls[0];
    assert.ok(isLocalRelativeUrl(url),
      `${face.file}: the font url must be a local relative file: ${url}`);
    assert.match(url, /^\.\.?\/[\w\-./]+\.woff2$/i,
      `${face.file}: the font url must be a local relative file: ${url}`);
    assert.match(face.body, /format\(\s*["']?woff2["']?\s*\)/,
      `${face.file}: the face declares the woff2 format: ${url}`);

    // Resolve the url the way the browser would: relative to the stylesheet
    // that declares the face (design/ for tokens.css, css/ for styles.css).
    const file = path.resolve(face.dir, url);
    assert.ok(fs.existsSync(file), `${face.file}: missing font binary: ${url}`);
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.toString('latin1', 0, 4), 'wOF2', `${url} should be a real woff2 file`);

    families.add((/font-family:\s*["']?([^"';]+)/.exec(face.body) || [])[1].trim());
    styles.add(((/font-style:\s*([a-z]+)/.exec(face.body) || [])[1] || '').trim());
  }

  assert.ok(families.has('Fraunces'), 'Fraunces is the display face');
  assert.ok(families.has('Instrument Sans'), 'Instrument Sans is the body face');
  assert.ok(styles.has('italic'), 'the italic Fraunces face draws the track numbers');
  assert.ok(styles.has('normal'));

  // Regular and bold Fraunces ship in one variable file, Instrument Sans 400-600.
  const weights = faces.map((face) => (/\s+font-weight:\s*([^;]+);/.exec(`\n${face.body}`) || [])[1]);
  assert.ok(weights.some((value) => /100\s+900/.test(value || '')), 'Fraunces covers regular and bold');
  assert.ok(weights.some((value) => /400\s+700/.test(value || '')), 'Instrument Sans covers 400-600');

  // The binaries are committed source, not generated output.
  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.ok(!/^\s*\/?fonts\/?\s*$/m.test(gitignore), 'fonts/ must not be gitignored');
});

test('no stylesheet loads anything remote', () => {
  for (const file of ['design/tokens.css', 'css/styles.css']) {
    const source = stripComments(readSource(file));
    assert.doesNotMatch(source, /@import/i, `${file} must not @import (fonts are local)`);
    assert.doesNotMatch(source, /https?:\/\//i, `${file} must not reference a remote url`);
    for (const match of source.matchAll(/url\(\s*["']?([^"')]+)/g)) {
      assert.ok(isLocalRelativeUrl(match[1]),
        `${file} must only load local relative files: ${match[1]}`);
    }
  }
});

test('the app applies Fraunces to display text and Instrument Sans to the UI', () => {
  assert.match(css, /body\s*\{[^}]*font-family:\s*var\(--font-sans\)/,
    'body text uses the Instrument Sans stack');
  assert.match(css, /h1,\s*h2,\s*h3\s*\{[^}]*font-family:\s*var\(--font-display\)/,
    'headings use the display face');
  assert.match(html, /class="app-title"/, 'the app title is a heading');
  assert.match(html, /class="panel-title"/, 'the queue panel title is a heading');

  // Display copy that is not a heading opts in explicitly.
  for (const selector of ['.now-title', '.empty-state']) {
    assert.match(css, new RegExp(`${escapeRe(selector)}\\s*\\{[^}]*font-family:\\s*var\\(--font-display\\)`),
      `${selector} is set in the display face`);
  }
  assert.match(css, /\.track-duration\s*\{[^}]*font-family:\s*var\(--font-mono\)/,
    'durations stay tabular in the mono stack');
});

test('playlist scrolls while the player bar stays fixed', () => {
  assert.match(css, /\.player-bar\s*\{[^}]*position:\s*fixed/, '.player-bar should be position: fixed');
  assert.match(css, /\.player-bar\s*\{[^}]*bottom:\s*0/, '.player-bar should sit at the bottom');
  assert.match(css, /\.playlist-scroll\s*\{[^}]*overflow-y:\s*auto/,
    '.playlist-scroll should scroll vertically');
});

/* =========================================================================
 * The look's signature and its discipline:
 *   - the cover art sits in a paper sleeve with a vinyl disc behind it,
 *   - the playing row gets a vermilion edge and an italic serif number,
 *   - every colour, typeface and corner comes from design/tokens.css.
 * ====================================================================== */

/** Declarations of the first rule whose selector matches `header`. */
function ruleFor(source, header) {
  return blockFor(source, header);
}

/** The selector that encloses the declaration at `index` (flat rules only). */
function selectorAt(source, index) {
  const before = source.slice(0, index);
  return before.slice(before.lastIndexOf('}') + 1, before.lastIndexOf('{')).trim();
}

const DECLARATIONS = stripComments(css);

test('the signature: the cover art sits in a paper sleeve with a vinyl disc behind it', () => {
  const frame = ruleFor(css, /\.cover-frame\s*\{/);
  assert.ok(frame, '.cover-frame is the sleeve');
  assert.match(frame, /position:\s*relative/, 'the sleeve anchors the disc and the note');
  assert.match(frame, /border:\s*1px\s+solid\s+var\(--border\)/, 'the sleeve has a hairline paper edge');
  assert.match(frame, /background:\s*var\(--surface-2\)/, 'the sleeve is paper');
  assert.doesNotMatch(frame, /overflow:\s*hidden/, 'the sleeve must not clip the disc');

  // The disc itself: a black platter with grooves, an accent label and a hole.
  const disc = ruleFor(css, /\.cover-frame::before\s*\{/);
  assert.ok(disc, '.cover-frame::before draws the vinyl disc');
  assert.match(disc, /content:/, 'the disc is a pseudo element (no new markup)');
  assert.match(disc, /position:\s*absolute/);
  assert.match(disc, /border-radius:\s*50%/, 'the disc is the look\'s one circle');
  assert.match(disc, /repeating-radial-gradient/, 'the disc has grooves');
  assert.match(disc, /radial-gradient[^;]*var\(--color-accent\)/s, 'the disc has an accent label');
  assert.match(disc, /var\(--color-vinyl-black\)/, 'the disc is vinyl black');
  assert.match(disc, /var\(--color-groove-line\)/, 'the grooves are cut in the warm rule colour');
  assert.match(disc, /right:\s*-\d+px/, 'the disc peeks out past the sleeve');
  assert.match(disc, /animation-play-state:\s*paused/, 'the disc is still until the music starts');

  // It turns while playing, driven by the transport's own class: no new JS.
  const spin = ruleFor(css, /\.player-bar:has\(#play-pause\.is-playing\) \.cover-frame::before\s*\{/);
  assert.ok(spin, 'the disc is started by the .is-playing class the app already toggles');
  assert.match(spin, /animation-play-state:\s*running/);
  const animation = (/animation:\s*([a-z0-9-]+)/.exec(disc) || [])[1];
  assert.ok(animation, 'the disc names its keyframes');
  assert.match(DECLARATIONS, new RegExp(`@keyframes\\s+${escapeRe(animation)}\\s*\\{[\\s\\S]*?rotate\\(360deg\\)`),
    `@keyframes ${animation} turns the disc a full circle`);

  // The sleeve's note placeholder still shows when a track has no art, and the
  // art itself paints above both pseudo elements.
  const note = ruleFor(css, /\.cover-frame::after\s*\{/);
  assert.match(note, /content:/, 'the placeholder glyph is kept');
  const zIndex = (body, prop = 'z-index') =>
    Number((new RegExp(`${prop}:\\s*(-?\\d+)`).exec(body || '') || [])[1] ?? NaN);
  assert.ok(zIndex(disc) < zIndex(note), 'the disc sits behind the sleeve note');
  assert.ok(zIndex(note) < zIndex(ruleFor(css, /\.cover-art\s*\{/)),
    'the cover art paints over both');
});

test('the signature: the playing row gets a vermilion edge and an italic serif number', () => {
  // The edge: a pseudo element, so the row's grid never shifts.
  assert.match(ruleFor(css, /\.track-row\s*\{/), /position:\s*relative/,
    'rows anchor their own edge');
  const edge = ruleFor(css, /\.track-row\.is-current::before\s*\{/);
  assert.ok(edge, '.track-row.is-current::before draws the vermilion edge');
  assert.match(edge, /content:/);
  assert.match(edge, /position:\s*absolute/);
  assert.match(edge, /inset-inline-start:\s*0|left:\s*0/, 'the edge hugs the left side');
  assert.match(edge, /width:\s*\d+px/);
  assert.match(edge, /background:\s*var\(--accent\)/, 'the edge is the one accent colour');

  // The highlight is kept, and fades in gently (200ms, per the design note).
  assert.match(ruleFor(css, /\.track-row\.is-current\s*\{/), /background:\s*var\(--accent-soft\)/);
  assert.match(customProps(blockFor(css, /:root\s*\{/)).get('--transition-row') || '', /^200ms/,
    'rows fade their highlight in over 200ms');
  assert.match(ruleFor(css, /\.track-row\s*\{/), /transition:\s*background-color\s+var\(--transition-row\)/);

  // Numbers are always set in the display face; the playing one is italic and
  // in the accent — never a sans numeral.
  assert.match(ruleFor(css, /\.track-index\s*\{/), /font-family:\s*var\(--font-display\)/);
  const currentIndex = ruleFor(css, /\.track-row\.is-current\s+\.track-index\s*\{/);
  assert.ok(currentIndex, 'the playing row styles its number');
  assert.match(currentIndex, /font-style:\s*italic/);
  assert.match(currentIndex, /color:\s*var\(--accent\)/);
});

test('every colour in the app comes from design/tokens.css', () => {
  // No app file writes a colour of its own (css/styles.css is covered above).
  for (const file of ['index.html', 'js/app.js', 'js/player-core.js']) {
    const source = stripComments(readSource(file));
    assert.doesNotMatch(source, /#[0-9a-f]{3,8}\b/i, `${file} must not hard-code a hex colour`);
    assert.doesNotMatch(source, /\b(?:rgba?|hsla?|oklch|lab)\s*\(/i,
      `${file} must not hard-code a colour function`);
  }

  // Every colour custom property the component rules reference is a token.
  const lightTokens = customProps(blockFor(tokens, /:root\s*\{/));
  let referenced = 0;
  for (const match of DECLARATIONS.matchAll(/var\((--color-[a-z0-9-]+)\)/g)) {
    referenced += 1;
    assert.ok(lightTokens.has(match[1]),
      `${match[1]} must be declared in design/tokens.css`);
  }
  assert.ok(referenced > 10, 'the components really are painted from the tokens');
});

test('every typeface and corner in the app comes from design/tokens.css', () => {
  // Only token font stacks: no family is named outside the design file.
  for (const match of DECLARATIONS.matchAll(/font-family:\s*([^;]+);/g)) {
    assert.match(match[1].trim(), /^var\(--font-[a-z-]+\)$/,
      `font-family must come from a token, got ${match[1].trim()}`);
  }
  const typefaces = /(fraunces|instrument\s*sans|georgia|ui-monospace|sfmono|menlo|consolas|system-ui|sans-serif|\bserif\b|\bmonospace\b)/i;
  for (const file of ['index.html', 'css/styles.css', 'js/app.js', 'js/player-core.js']) {
    assert.doesNotMatch(stripComments(readSource(file)), typefaces,
      `${file} must not name a typeface (design/tokens.css owns the fonts)`);
  }
  assert.match(tokens, /--font-mono:/, 'the tabular stack is a type token too');

  // One 4px corner, and nothing rounds further except the vinyl disc.
  for (const match of DECLARATIONS.matchAll(/border-radius:\s*([^;]+);/g)) {
    const value = match[1].trim();
    if (/^var\(--radius(?:-sm|-pill)?\)$/.test(value) || value === 'inherit') continue;
    assert.equal(value, '50%', `only the vinyl disc may round past 4px (got ${value})`);
    assert.match(selectorAt(DECLARATIONS, match.index), /\.cover-frame::before/,
      'the 50% circle belongs to the vinyl disc');
  }
});

test('the look keeps its discipline: no shadows, no chrome gradients, gentle motion', () => {
  assert.doesNotMatch(DECLARATIONS, /box-shadow|text-shadow/, 'the look never uses shadows');
  assert.doesNotMatch(DECLARATIONS, /transform:\s*scale/, 'nothing bounces');

  // Gradients belong to the cover art; everything else is flat paper and ink.
  for (const match of DECLARATIONS.matchAll(/gradient\(/g)) {
    assert.match(selectorAt(DECLARATIONS, match.index), /\.cover-frame::before/,
      'only the cover art may use a gradient');
  }

  // Both themes come from the token file, so no palette override lives here.
  assert.doesNotMatch(DECLARATIONS, /prefers-color-scheme/,
    'design/tokens.css owns every colour, in both themes');

  // Reduced motion is respected, and the disc is stopped (not stepped to a blur).
  assert.match(DECLARATIONS, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(DECLARATIONS, /animation-iteration-count:\s*1\s*!important/);
  assert.match(DECLARATIONS, /\.cover-frame::before\s*\{[^}]*animation:\s*none/);
});

test('every screen is dressed in the look: paper surfaces, one accent, hairlines', () => {
  for (const selector of ['.app-header', '.playlist-panel', '.playlist-toolbar',
    '.storage-panel', '.queue-panel', '.player-bar']) {
    const rule = ruleFor(css, new RegExp(`${escapeRe(selector)}\\s*\\{`));
    assert.ok(rule, `${selector} is styled`);
    assert.match(rule, /var\(--surface\)/, `${selector} is a paper surface`);
  }

  // The 2px ink rule above the player bar is the only heavy line in the app.
  assert.match(ruleFor(css, /\.player-bar\s*\{/), /border-top:\s*2px\s+solid\s+var\(--text\)/);
  for (const selector of ['.app-header', '.playlist-panel', '.playlist-toolbar',
    '.storage-panel', '.queue-panel']) {
    const rule = ruleFor(css, new RegExp(`${escapeRe(selector)}\\s*\\{`));
    assert.match(rule, /border(?:-top|-bottom)?:\s*1px\s+solid\s+var\(--border\)/,
      `${selector} keeps a hairline border`);
  }

  // Buttons, inputs and the meter share the one 4px corner.
  for (const selector of ['.button', '.search-input', '.storage-panel', '.playlist-panel']) {
    assert.match(ruleFor(css, new RegExp(`${escapeRe(selector)}\\s*\\{`)),
      /border-radius:\s*var\(--radius\)/, `${selector} uses the 4px corner`);
  }

  // The sliders are themed rather than left to the browser default.
  assert.match(ruleFor(css, /\.seek::-webkit-slider-thumb,\s*\.volume::-webkit-slider-thumb\s*\{/),
    /background:\s*var\(--accent\)/, 'the slider knob is vermilion (WebKit)');
  assert.match(ruleFor(css, /\.seek::-moz-range-thumb,\s*\.volume::-moz-range-thumb\s*\{/),
    /background:\s*var\(--accent\)/, 'the slider knob is vermilion (Gecko)');
  assert.match(ruleFor(css, /\.seek::-moz-range-progress,\s*\.volume::-moz-range-progress\s*\{/),
    /background:\s*var\(--accent\)/, 'the played part of the groove is vermilion');

  // The transport's play button is the one accent-filled control.
  assert.match(ruleFor(css, /\.transport-button\.primary\s*\{/),
    /background:\s*var\(--accent\)[^}]*color:\s*var\(--accent-text\)/s);

  // The empty state, the status line and the drop-zone hint are dressed too.
  assert.match(ruleFor(css, /\.empty-state\s*\{/), /font-family:\s*var\(--font-display\)/);
  assert.match(css, /\.status\.is-error\s*\{[^}]*var\(--danger\)/);
  assert.match(css, /html\.is-dragging-files \.playlist-scroll\s*\{[^}]*var\(--accent\)/);
});

/* =========================================================================
 * Record Shop Sleeve design contract — the pass-level lock.
 *
 * The component-by-component depth of the look is pinned in the tests above
 * (palette, aliases, vendored fonts, signature rules, the look's discipline).
 * This block is the contract the owner signed off as one checklist: the
 * tokens are linked first, every font source stays local, --accent is the
 * look's vermilion in both themes with the app variables still named, the
 * sleeve + disc and the playing-row edge with its italic serif number are
 * pinned, the dark theme and the responsive --player-height survive, and the
 * design sources are committed while only the generated fixtures stay
 * ignored. A future restyle cannot silently regress the pass without failing
 * one of these.
 * ====================================================================== */

/** The .gitignore patterns as git reads them: comments and blanks dropped. */
function gitignorePatterns() {
  return fs
    .readFileSync(path.join(ROOT, '.gitignore'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|\s)#.*$/, '').trim())
    .filter(Boolean);
}

/**
 * Would a repo-relative `relativePath` (forward slashes) be ignored? A
 * deliberately small evaluator for the simple patterns this repo's
 * .gitignore uses: `!` negation with last-match-wins, a slash inside the
 * pattern anchoring it to the root, and `*`, `**`, `?` globs. It reads no
 * git binary, so it still runs from an exported tree.
 */
function isGitIgnored(relativePath) {
  let ignored = false;
  for (const raw of gitignorePatterns()) {
    const negated = raw.startsWith('!');
    let pattern = negated ? raw.slice(1) : raw;
    if (pattern.endsWith('/')) pattern = pattern.slice(0, -1);
    if (!pattern) continue;
    const anchored = pattern.includes('/');
    if (pattern.startsWith('/')) pattern = pattern.slice(1);
    const body = pattern
      .replace(/[.+^$(){}[\]|\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]');
    const prefix = anchored ? '^' : '(?:^|/)';
    if (new RegExp(`${prefix}${body}(?:/|$)`).test(relativePath)) {
      ignored = !negated;
    }
  }
  return ignored;
}

test('design contract: index.html links design/tokens.css before css/styles.css', () => {
  const links = Array.from(html.matchAll(/<link\b[^>]*>/gi), (match) => match[0]);
  const stylesheets = links.filter((tag) => /rel\s*=\s*["']?stylesheet/i.test(tag));
  assert.equal(stylesheets.length, 2, 'the app loads exactly its two stylesheets');
  assert.match(stylesheets[0], /href="design\/tokens\.css"/, 'the design tokens load first');
  assert.match(stylesheets[1], /href="css\/styles\.css"/, 'the component stylesheet loads second');
  assert.ok(
    html.indexOf('href="design/tokens.css"') < html.indexOf('href="css/styles.css"'),
    'the tokens must be linked before the app stylesheet so the app can consume them'
  );

  // Both in <head>: nothing renders unstyled and nothing is fetched late.
  const head = html.slice(0, html.indexOf('</head>'));
  for (const sheet of ['design/tokens.css', 'css/styles.css']) {
    assert.ok(head.includes(`href="${sheet}"`), `${sheet} is linked in <head>`);
  }
});

test("design contract: --accent is the look's vermilion in both themes, and the app variables stay named", () => {
  const light = customProps(blockFor(tokens, /:root\s*\{/));
  const dark = customProps(
    blockFor(tokens, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{/)
  );
  assert.ok(light.size > 0, 'the light palette is declared on :root');
  assert.ok(dark.size > 0, 'the dark palette is declared in the media block');

  // The vermilion the owner picked: #c23b22 on paper, #e8694f on warm ink.
  assert.equal(light.get('--color-accent'), '#c23b22', 'the light accent is vermilion');
  assert.equal(dark.get('--color-accent'), '#e8694f', 'the dark accent stays vermilion');

  // The :root that consumes the tokens still names the variables the app and
  // the runtime visualizer (which resolves --accent from the cascade) depend
  // on — and --accent resolves through the token instead of redefining a colour.
  const appRoot = customProps(blockFor(css, /:root\s*\{/));
  assert.equal(appRoot.get('--accent'), 'var(--color-accent)',
    '--accent resolves through the token');
  for (const name of ['--accent-soft', '--danger', '--player-height']) {
    assert.ok(appRoot.has(name), `${name} must stay a named custom property`);
  }
});

test('design contract: every @font-face url() in the stylesheets is a local relative path', () => {
  const sheets = [
    { file: 'design/tokens.css', text: tokens },
    { file: 'css/styles.css', text: css }
  ];
  let urls = 0;
  for (const sheet of sheets) {
    for (const face of stripComments(sheet.text).matchAll(/@font-face\s*\{([^}]*)\}/g)) {
      for (const match of face[1].matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) {
        urls += 1;
        assert.ok(isLocalRelativeUrl(match[1]),
          `${sheet.file}: font sources stay local and relative, got ${match[1]}`);
      }
    }
  }
  assert.ok(urls >= 3, 'the vendored faces declare their sources');
});

test('design contract: the signature rules are pinned (sleeve + disc, edge, italic number, placeholder)', () => {
  // The sleeve anchors the disc; the disc is a pseudo element (no new markup).
  const sleeve = ruleFor(css, /\.cover-frame\s*\{/);
  assert.ok(sleeve, '.cover-frame is the sleeve');
  assert.match(sleeve, /position:\s*relative/, 'the sleeve anchors the disc');
  const disc = ruleFor(css, /\.cover-frame::before\s*\{/);
  assert.ok(disc, '.cover-frame::before is the vinyl disc');
  assert.match(disc, /content:/);
  assert.match(disc, /var\(--color-vinyl-black\)/, 'the disc is vinyl black');

  // The sleeve's placeholder is preserved and an artless cover stays hidden.
  assert.match(ruleFor(css, /\.cover-frame::after\s*\{/), /content:/,
    'the sleeve keeps its note placeholder');
  assert.match(css, /\.cover-art:not\(\[src\]\)\s*\{[^}]*visibility:\s*hidden/,
    'a cover without a src hides instead of breaking');

  // The playing row: a vermilion left edge carried by var(--accent)...
  const edge = ruleFor(css, /\.track-row\.is-current::before\s*\{/);
  assert.ok(edge, '.track-row.is-current::before is the playing edge');
  assert.match(edge, /content:/);
  assert.match(edge, /background:\s*var\(--accent\)/, 'the edge is the one accent');
  assert.match(edge, /(?:inset-inline-start|left):\s*0/, 'the edge hugs the left side');

  // ...and its number goes italic in the display face (never a sans numeral).
  const currentIndex = ruleFor(css, /\.track-row\.is-current\s+\.track-index\s*\{/);
  assert.ok(currentIndex, '.is-current .track-index is styled apart');
  assert.match(currentIndex, /font-style:\s*italic/, 'the playing number is italic');
  assert.match(ruleFor(css, /\.track-index\s*\{/), /font-family:\s*var\(--font-display\)/,
    'track numbers are set in the display face');
});

test('design contract: the dark theme and the responsive --player-height survive the pass', () => {
  // The dark theme is one media block over the same tokens: no manual toggle.
  assert.match(tokens, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{/,
    'the dark palette is a prefers-color-scheme override');
  const light = customProps(blockFor(tokens, /:root\s*\{/));
  const dark = customProps(
    blockFor(tokens, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{/)
  );
  assert.notEqual(light.get('--color-background'), dark.get('--color-background'),
    'the dark block really overrides the palette');
  assert.notEqual(light.get('--color-accent'), dark.get('--color-accent'),
    'the accent shifts to its dark value');

  // The reserved space above the fixed bar: the desktop default plus the
  // narrow-viewport override that the queue panel and body padding derive from.
  const appRoot = customProps(blockFor(css, /:root\s*\{/));
  assert.equal(appRoot.get('--player-height'), '132px', 'the desktop player height');
  const narrow = customProps(blockFor(css, /@media\s*\(max-width:\s*820px\)\s*\{\s*:root\s*\{/));
  assert.equal(narrow.get('--player-height'), '210px',
    'the narrow viewport overrides --player-height');
});

test('design contract: the design sources are committed and only test/fixtures/ stays ignored', () => {
  // The generated fixtures stay un-committable: they are regenerated on demand.
  const { FIXTURES } = require(path.join(ROOT, 'scripts', 'make-fixtures.js'));
  assert.ok(FIXTURES.length > 0, 'the generator ships its fixture set');
  for (const spec of FIXTURES) {
    assert.ok(isGitIgnored(`test/fixtures/${spec.file}`),
      `test/fixtures/${spec.file} must stay gitignored`);
  }
  assert.ok(isGitIgnored('test/fixtures'), 'the fixtures directory itself is ignored');

  // Everything the look needs is committed source, not ignored output.
  const designFiles = ['design/DESIGN.md', 'design/tokens.css'];
  const fontFiles = fs
    .readdirSync(path.join(ROOT, 'fonts'))
    .map((file) => `fonts/${file}`);
  assert.ok(fontFiles.length >= 4, 'the vendored faces and their licences ship in fonts/');
  for (const file of [...designFiles, ...fontFiles]) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), `${file} exists`);
    assert.ok(!isGitIgnored(file),
      `${file} must not be gitignored — the design sources are committed`);
  }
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

test('the shell loads the design tokens before the app stylesheet, then the two classic scripts', () => {
  const stylesheets = Array.from(html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/gi),
    (match) => match[0]);
  assert.equal(stylesheets.length, 2, 'exactly two stylesheets');
  assert.match(stylesheets[0], /href="design\/tokens\.css"/,
    'the design tokens are the first stylesheet');
  assert.match(stylesheets[1], /href="css\/styles\.css"/, 'the app stylesheet comes second');
  assert.ok(
    html.indexOf('href="design/tokens.css"') < html.indexOf('href="css/styles.css"'),
    'tokens must load before the component styles so the app can override them'
  );

  // Both are local files in <head>, before any script: no render-blocking fetch
  // of anything remote, and no FOUC-restyling script.
  assert.ok(html.indexOf('href="css/styles.css"') < html.indexOf('<body'),
    'stylesheets load in <head>');
  assert.ok(html.indexOf('href="design/tokens.css"') < html.indexOf('id="playlist"'),
    'the stylesheets come before the markup they style');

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
