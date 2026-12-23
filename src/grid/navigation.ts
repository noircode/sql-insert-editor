/** Spreadsheet keyboard navigation as pure functions (unit-tested). Rows are positions in the *shown* order. */
export interface Cell { r: number; c: number }
export interface Sel { anchor: Cell; active: Cell }
export interface Dims { rows: number; cols: number; page: number }

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

/**
 * New selection after `key`, or null when the key is not a navigation key.
 *   Arrows move one cell (Ctrl: to the edge), Shift extends the selection.
 *   Tab / Shift+Tab: next / previous cell, wrapping to the next / previous row.
 *   Enter / Shift+Enter: down / up.   Home / End: row start / end (Ctrl: grid corners).
 */
export function navigate(sel: Sel, key: string, k: { shift: boolean; ctrl: boolean }, d: Dims): Sel | null {
  if (d.rows === 0 || d.cols === 0) return null
  const { r, c } = sel.active
  let nr = r
  let nc = c
  let extend = k.shift
  switch (key) {
    case 'ArrowUp': nr = k.ctrl ? 0 : r - 1; break
    case 'ArrowDown': nr = k.ctrl ? d.rows - 1 : r + 1; break
    case 'ArrowLeft': nc = k.ctrl ? 0 : c - 1; break
    case 'ArrowRight': nc = k.ctrl ? d.cols - 1 : c + 1; break
    case 'Home': nc = 0; if (k.ctrl) nr = 0; break
    case 'End': nc = d.cols - 1; if (k.ctrl) nr = d.rows - 1; break
    case 'PageUp': nr = r - d.page; break
    case 'PageDown': nr = r + d.page; break
    case 'Enter': nr = k.shift ? r - 1 : r + 1; extend = false; break
    case 'Tab':
      extend = false
      if (k.shift) {
        nc = c - 1
        if (nc < 0) { nc = d.cols - 1; nr = r - 1 }
        if (nr < 0) { nr = 0; nc = 0 } // already at the very first cell
      } else {
        nc = c + 1
        if (nc >= d.cols) { nc = 0; nr = r + 1 }
        if (nr >= d.rows) { nr = d.rows - 1; nc = d.cols - 1 } // already at the very last cell
      }
      break
    default: return null
  }
  const active = { r: clamp(nr, 0, d.rows - 1), c: clamp(nc, 0, d.cols - 1) }
  return { active, anchor: extend ? sel.anchor : active }
}

export function selectionBounds(sel: Sel) {
  return {
    r1: Math.min(sel.anchor.r, sel.active.r), r2: Math.max(sel.anchor.r, sel.active.r),
    c1: Math.min(sel.anchor.c, sel.active.c), c2: Math.max(sel.anchor.c, sel.active.c),
  }
}
