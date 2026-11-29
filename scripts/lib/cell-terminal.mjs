#!/usr/bin/env node
/**
 * A headless terminal that measures cells the way the product does.
 *
 * `@xterm/headless` ships Unicode 6 width tables: an emoji such as 🌔 is one cell
 * wide there and two cells wide in `src/ink/stringWidth.ts`, in the layout model,
 * and in the terminal the user runs. The renderer patches a screen that only ever
 * changes cells, so replaying its byte stream into a terminal that disagrees by one
 * column shifts every subsequent cell — and the probe then reports a stale glyph at
 * a boundary the user never sees (`· 3checkpoint:` was exactly this, not a product
 * defect).
 *
 * The fix is a registered provider: `charProperties` returns the width bits xterm
 * reads back through `UnicodeService.extractWidth` (value >> 1 & 3).
 *
 * The width comes from the compiled product (`lib/types/ink/stringWidth.js`, built
 * by `pnpm compile`); a checkout without a build falls back to the same two rules —
 * emoji are wide, East Asian wide is wide — so a probe never silently drifts.
 */
import xterm from '@xterm/headless'

const VERSION = 'dsh-cells'

/**
 * The product's visible-cell measure.
 * @returns the width function the layout model uses.
 */
export async function loadProductWidth() {
  try {
    const compiled = await import('../../lib/types/ink/stringWidth.js')
    return compiled.stringWidth
  } catch {
    const emojiRegex = (await import('emoji-regex')).default
    const { eastAsianWidth } = await import('get-east-asian-width')
    const emoji = emojiRegex()
    return (text) => {
      if (text === '') return 0
      let width = 0
      for (const character of text) {
        if (emoji.test(character)) width += 2
        else width += eastAsianWidth(character.codePointAt(0), { ambiguousAsWide: false }) === 2 ? 2 : 1
      }
      return width
    }
  }
}

/**
 * Create a terminal whose cell widths match the product's measure.
 * @param options.cols - viewport width in cells.
 * @param options.rows - viewport height in rows.
 * @param options.width - product width function; loaded from the build when omitted.
 * @returns the terminal, ready to receive the renderer's byte stream.
 */
export async function createCellTerminal({ cols, rows, width }) {
 	const measure = width ?? await loadProductWidth()
 	const terminal = new xterm.Terminal({ cols, rows, scrollback: 0, allowProposedApi: true })
	// Escape hatch for proving a check can fail: the stock tables are what made
	// the probe read a shifted row in the first place.
	if (process.env.DSH_REPLAY_STOCK_WIDTH === '1') return terminal
	terminal.unicode.register({
    version: VERSION,
    charProperties: (codePoint) => ((measure(String.fromCodePoint(codePoint)) >= 2 ? 2 : 1) << 1),
  })
  terminal.unicode.activeVersion = VERSION
  return terminal
}
