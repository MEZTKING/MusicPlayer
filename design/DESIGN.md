# The look: Record Shop Sleeve

Warm, unhurried and tactile, like flipping through a crate in a well-loved record shop.

**Use only these tokens.** Every colour, font and corner in the app comes from `design/tokens.css` (for example `var(--color-accent)`, `var(--font-display)`, `var(--radius)`). Never write a colour code or a font name anywhere else. Not a web app? Copy the same values into the platform's theme once, and use the theme everywhere.

## Colours

| Colour | Token | Light | Dark |
|---|---|---|---|
| Background | `--color-background` | #f4ede0 | #1c1713 |
| Surface (cards, panels) | `--color-surface` | #fbf7ee | #262019 |
| Text | `--color-text` | #231b15 | #f1e7d6 |
| Muted text | `--color-muted` | #6b5e52 | #a89a89 |
| Accent | `--color-accent` | #c23b22 | #e8694f |
| Text on the accent | `--color-accent-text` | #ffffff | #1c1713 |
| Groove line | `--color-groove-line` | #d9cdb9 | #3a3128 |
| Vinyl black | `--color-vinyl-black` | #0e0b09 | #0e0b09 |

## Fonts

- Headings and display: Fraunces, Georgia, serif (`var(--font-display)`)
- Body text: "Instrument Sans", system-ui, sans-serif (`var(--font-body)`)

## Shapes

- Corners: 4px (`var(--radius)`)
- Borders: hairline 1px warm lines, 2px ink rule above the player bar
- Density: comfortable

## Motion

Slow and gentle: the vinyl disc behind the cover turns while playing, rows fade their highlight in over 200ms, nothing bounces.

## The signature detail

The cover art sits in a paper sleeve with a vinyl disc peeking out from behind it; the playing row gets a vermilion left edge and an italic serif track number.

## Never

- Never use cool greys or blue; every neutral stays warm paper or ink
- Never use sans-serif for headings or track titles' numerals
- Never add drop shadows or gradients to UI chrome (only the cover art may have a gradient)
- Never use more than one accent colour
- Never round corners beyond 4px except the vinyl disc
