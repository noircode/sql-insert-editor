/**
 * Geometry of the canvas grid. Pure functions, no DOM, unit-tested.
 *
 * Coordinates: data cell (r, c) lives at content x = rowHeaderW + offsets[c], y = headerH + r * rowH.
 * The row-number column and the header row are frozen, so on screen the data area starts at (rowHeaderW, headerH).
 */
export class Layout {
  widths: number[] = []
  /** offsets[i] = x of column i inside the data area; offsets[n] = total data width. */
  offsets: number[] = [0]

  constructor(widths: number[], public rowH = 26, public headerH = 30, public rowHeaderW = 56) {
    this.setWidths(widths)
  }

  setWidths(w: number[]) {
    this.widths = w.slice()
    this.recalc()
  }
  setWidth(i: number, w: number) {
    this.widths[i] = w
    this.recalc()
  }
  private recalc() {
    const o = new Array<number>(this.widths.length + 1)
    let acc = 0
    for (let i = 0; i < this.widths.length; i++) (o[i] = acc, (acc += this.widths[i]))
    o[this.widths.length] = acc
    this.offsets = o
  }

  get cols() { return this.widths.length }
  get dataWidth() { return this.offsets[this.widths.length] }
  contentWidth() { return this.rowHeaderW + this.dataWidth }
  contentHeight(rows: number) { return this.headerH + rows * this.rowH }

  /** Column containing data-area x (0 = left edge of the first column), or -1. */
  colAt(x: number): number {
    if (x < 0 || x >= this.dataWidth || this.cols === 0) return -1
    let lo = 0, hi = this.cols - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.offsets[mid] <= x) lo = mid
      else hi = mid - 1
    }
    return lo
  }

  /** Inclusive range of columns that intersect the viewport (empty range: first > last). */
  visibleCols(scrollLeft: number, viewW: number): [number, number] {
    if (this.cols === 0) return [0, -1]
    const left = scrollLeft
    const right = scrollLeft + Math.max(0, viewW - this.rowHeaderW) - 1 // last visible pixel
    const first = Math.max(0, this.colAt(Math.min(left, this.dataWidth - 1)))
    let last = this.colAt(Math.min(right, this.dataWidth - 1))
    if (last < 0) last = this.cols - 1
    return [first, last]
  }

  /** Inclusive range of rows that intersect the viewport. */
  visibleRows(scrollTop: number, viewH: number, rows: number): [number, number] {
    if (rows === 0) return [0, -1]
    const first = Math.max(0, Math.floor(scrollTop / this.rowH))
    const last = Math.min(rows - 1, Math.floor((scrollTop + Math.max(0, viewH - this.headerH) - 1) / this.rowH))
    return [first, last]
  }

  /** Minimal scroll position that shows cell (r, c) completely. Never scrolls more than needed. */
  reveal(r: number, c: number, scrollLeft: number, scrollTop: number, viewW: number, viewH: number) {
    const dataW = Math.max(0, viewW - this.rowHeaderW)
    const dataH = Math.max(0, viewH - this.headerH)
    let left = scrollLeft
    let top = scrollTop
    const L = this.offsets[c]
    const R = L + this.widths[c]
    if (L < left) left = L
    else if (R > left + dataW) left = Math.min(L, R - dataW)
    const T = r * this.rowH
    const B = T + this.rowH
    if (T < top) top = T
    else if (B > top + dataH) top = B - dataH
    return { left: Math.max(0, left), top: Math.max(0, top) }
  }
}
