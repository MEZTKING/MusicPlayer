# Vendored fonts

The Record Shop Sleeve look needs two typefaces. Both are committed here as
self-hosted `.woff2` files so the player keeps its promise of **zero runtime
network requests**: no CDN, no Google Fonts link, no remote `@import`. The page
renders offline and straight from `file://`.

| File | Family | Style | Axes | Size |
| --- | --- | --- | --- | --- |
| `fraunces-latin.woff2` | Fraunces | normal | `wght` 100–900, `opsz` 9–144 | ~66 KB |
| `fraunces-latin-italic.woff2` | Fraunces | italic | `wght` 100–900, `opsz` 9–144 | ~80 KB |
| `instrument-sans-latin.woff2` | Instrument Sans | normal | `wght` 400–700 | ~29 KB |

Both families are variable fonts, so one file per style covers every weight the
design file uses (Fraunces 500/700 for display text, Instrument Sans 400/500/600
for the UI). Fraunces also ships its optical-size axis, so the browser tunes the
display type to the size it is set at (`font-optical-sizing: auto`, the default). Only the **latin** subset is shipped; a glyph outside it (for
example a Cyrillic or CJK file name) falls back to the next family in the stack
(`Georgia, serif` for display, `system-ui, sans-serif` for body), which is why
those fallbacks are part of the `--font-display` / `--font-body` tokens.

They are declared in [`design/tokens.css`](../design/tokens.css) with relative
`url("../fonts/…")` paths, `format("woff2")` and `font-display: swap`, so text is
readable immediately while the file loads.

## Provenance

- Fraunces v38, Instrument Sans v4 — fetched from the public Google Fonts
  library, latin subset.
- Licensed under the **SIL Open Font License 1.1**; the full licence texts are
  committed next to the binaries as [`OFL-Fraunces.txt`](OFL-Fraunces.txt) and
  [`OFL-Instrument-Sans.txt`](OFL-Instrument-Sans.txt).
- These are source files, not build output: keep them in version control (they
  are deliberately **not** in `.gitignore`).

## Adding a weight or a subset

Do not link a CDN. Download the `.woff2`, drop it in this directory, and add a
matching `@font-face` block in `design/tokens.css` with a relative url. The
static design contract in `test/dom-contract.test.js` fails if any font `url()`
is remote, missing, or not a real woff2 binary.
