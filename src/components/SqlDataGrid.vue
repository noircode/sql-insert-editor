<script setup lang="ts">
/**
 * Spreadsheet grid drawn on a single <canvas>.
 *
 * Why canvas: a DOM grid needs one element per cell (10,000 rows x 89 columns = 890,000), which is what made
 * the old grid slow. Here only the cells on screen are painted (a few hundred per frame), the scrollbars are
 * native (a tall spacer inside a scroll container, with the canvas pinned on top), and scrolling, selection and
 * keyboard navigation are computed by us (src/grid/*), so arrow keys always move the selected cell.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Dialect, EditableRow, InsertStatement, SqlValue } from '../core/types'
import { NULL_VALUE, castParts, displayText, editorTextFor, parseEditorText } from '../core/valueEdit'
import { valuesEqual } from '../core/serializer'
import { parseTsv, toTsv } from '../core/tsv'
import type { CellEdit } from '../composables/useSqlEditorState'
import { Layout } from '../grid/layout'
import { navigate, selectionBounds, type Sel } from '../grid/navigation'

const props = defineProps<{ statement: InsertStatement; stmtIndex: number; gridRevision: number; modifiedCount: number }>()
const emit = defineEmits<{
  edit: [CellEdit[]]
  selection: [number[]]
  insertRow: [rowId: number | null, where: 'above' | 'below']
  duplicate: [number[]]
  remove: [number[]]
  findReplace: []
  error: [string]
}>()

const FAMILY = '"IBM Plex Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace'
const FONT = `12.5px ${FAMILY}`
const FONT_BOLD = `600 12.5px ${FAMILY}`
const FONT_SMALL = `italic 11.5px ${FAMILY}`

const host = ref<HTMLDivElement>()
const scroller = ref<HTMLDivElement>()
const wrapper = ref<HTMLDivElement>()
const canvas = ref<HTMLCanvasElement>()
const editorInput = ref<HTMLInputElement>()

// ---- UI state (reactive) ---------------------------------------------------------------------------------
const search = ref('')
const searchCol = ref(-1)
const sortState = ref<{ col: number; dir: 1 | -1 } | null>(null)
const shownRows = ref(0)
const selectedIds = ref<number[]>([])
const activeRowId = ref<number | null>(null)
const activeLabel = ref('')
const editing = ref(false)

// ---- grid state (plain variables: changing them must not trigger Vue) -------------------------------------
let layout = new Layout([])
let ids: number[] = [] // row ids in the order they are shown (after search / sort)
let pos = new Map<number, number>() // row id -> position in `ids`
let rowsById = new Map<number, EditableRow>()
let indexById = new Map<number, number>() // row id -> index in the statement (for the row numbers)
let mapsFor: InsertStatement | null = null
let sel: Sel = { anchor: { r: 0, c: 0 }, active: { r: 0, c: 0 } }
let viewW = 0
let viewH = 0
let dpr = 1
let charW = 7.5
let raf = 0
let typedEdit = false // the edit started by typing (arrows then commit and move, like Excel)
let drag: null | { kind: 'cells' | 'rows' | 'cols' } | { kind: 'resize'; col: number; startX: number; startW: number } = null

function maps() {
  if (mapsFor === props.statement) return
  mapsFor = props.statement
  rowsById = new Map()
  indexById = new Map()
  props.statement.rows.forEach((r, i) => (rowsById.set(r.id, r), indexById.set(r.id, i)))
}
const dialect = (): Dialect => props.statement.dialect

// display text and rendering style per value object (values are immutable, so this never goes stale)
const textCaches: Record<string, WeakMap<SqlValue, string>> = {}
function cellText(v: SqlValue): string {
  const m = (textCaches[props.statement.dialect] ??= new WeakMap())
  let t = m.get(v)
  if (t === undefined) m.set(v, (t = displayText(v, dialect())))
  return t
}
const S_TEXT = 0, S_NULL = 1, S_EMPTY = 2, S_NUM = 3, S_EXPR = 4, S_BIN = 5
const styleCache = new WeakMap<SqlValue, number>()
function styleOf(v: SqlValue): number {
  let s = styleCache.get(v)
  if (s === undefined) {
    s = v.kind === 'null' ? S_NULL
      : v.kind === 'number' ? S_NUM
      : v.kind === 'binary' ? S_BIN
      : v.kind === 'expression' ? (castParts(v, dialect())?.numeric ? S_NUM : castParts(v, dialect()) ? S_TEXT : S_EXPR)
      : v.value === '' ? S_EMPTY : S_TEXT
    styleCache.set(v, s)
  }
  return s
}

// ---- theme colours ---------------------------------------------------------------------------------------
let palCache: { key: string; p: Record<string, string> } | null = null
function palette() {
  const key = document.documentElement.className
  if (palCache?.key === key) return palCache.p
  const cs = getComputedStyle(document.documentElement)
  const rgb = (n: string, a?: number) => `rgb(${cs.getPropertyValue(n).trim()}${a === undefined ? '' : ` / ${a}`})`
  const p = {
    rowA: rgb('--row-a'), rowB: rgb('--row-b'), raised: rgb('--raised'), line: rgb('--line'), lineSoft: rgb('--line', 0.55),
    fg: rgb('--fg'), mute: rgb('--mute'), accent: rgb('--accent'), accentSel: rgb('--accent', 0.2), accentHead: rgb('--accent', 0.3),
    edit: rgb('--edit'), editWash: rgb('--edit', 0.26), chip: rgb('--mute', 0.2),
  }
  palCache = { key, p }
  return p
}

// ---- order (search + sort) -------------------------------------------------------------------------------
/** Case-insensitive "contains" without allocating a lowercase copy of every cell. */
function makeMatcher(q: string) {
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  return (r: EditableRow) => {
    if (searchCol.value >= 0) return re.test(cellText(r.cells[searchCol.value]))
    for (let c = 0; c < r.cells.length; c++) if (re.test(cellText(r.cells[c]))) return true
    return false
  }
}
const collator = new Intl.Collator(undefined, { numeric: true })
const rank = (v: SqlValue) => (v.kind === 'null' ? 0 : v.kind === 'number' ? 1 : 2)
function compare(a: SqlValue, b: SqlValue) {
  if (a.kind === 'number' && b.kind === 'number') return Number(a.value) - Number(b.value)
  return rank(a) - rank(b) || collator.compare(cellText(a), cellText(b))
}

/** Recompute the shown rows (search + sort) and keep the selection on the same rows. */
function buildOrder() {
  maps()
  const prevActive = ids[sel.active.r]
  const prevAnchor = ids[sel.anchor.r]
  const q = search.value.trim().toLowerCase()
  let list = q ? props.statement.rows.filter(makeMatcher(q)) : props.statement.rows.slice()
  const s = sortState.value
  if (s) list.sort((a, b) => s.dir * compare(a.cells[s.col], b.cells[s.col]))
  ids = list.map((r) => r.id)
  pos = new Map(ids.map((id, i) => [id, i]))
  const remap = (id: number | undefined, r: number) => Math.max(0, Math.min(ids.length - 1, (id !== undefined ? pos.get(id) : undefined) ?? r))
  sel = {
    active: { r: remap(prevActive, sel.active.r), c: Math.min(sel.active.c, Math.max(0, layout.cols - 1)) },
    anchor: { r: remap(prevAnchor, sel.anchor.r), c: Math.min(sel.anchor.c, Math.max(0, layout.cols - 1)) },
  }
  shownRows.value = ids.length
  updateSpacer()
  emitSelection()
  scheduleDraw()
}

function updateSpacer() {
  if (!wrapper.value) return
  wrapper.value.style.width = layout.contentWidth() + 'px'
  wrapper.value.style.height = layout.contentHeight(ids.length) + 'px'
}

// ---- drawing ---------------------------------------------------------------------------------------------
const scheduleDraw = () => { if (!raf) raf = requestAnimationFrame(draw) }

function fit(t: string, w: number) {
  const max = Math.max(1, Math.floor((w - 16) / charW))
  return t.length > max ? t.slice(0, Math.max(1, max - 1)) + '…' : t
}

function draw() {
  raf = 0
  const cv = canvas.value
  const sc = scroller.value
  if (!cv || !sc || !viewW || !viewH) return
  const ctx = cv.getContext('2d')!
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  const P = palette()
  maps()
  const n = ids.length
  const sl = sc.scrollLeft
  const st = sc.scrollTop
  const { rowH: rh, headerH: hh, rowHeaderW: rw } = layout
  const [r0, r1] = layout.visibleRows(st, viewH, n)
  const [c0, c1] = layout.visibleCols(sl, viewW)
  const b = n && layout.cols ? selectionBounds(sel) : null
  const multi = !!b && (b.r1 !== b.r2 || b.c1 !== b.c2)

  ctx.clearRect(0, 0, viewW, viewH)
  ctx.fillStyle = P.rowA
  ctx.fillRect(0, 0, viewW, viewH)
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'left'
  ctx.font = FONT

  // body
  for (let r = r0; r <= r1; r++) {
    const y = hh + r * rh - st
    const row = rowsById.get(ids[r])
    if (!row) continue
    ctx.fillStyle = r % 2 ? P.rowB : P.rowA
    ctx.fillRect(rw, y, viewW - rw, rh)
    for (let c = c0; c <= c1; c++) {
      const x = rw + layout.offsets[c] - sl
      const w = layout.widths[c]
      const v = row.cells[c]
      if (!row.origin || !valuesEqual(row.origin[c], v)) { // edited cell
        ctx.fillStyle = P.editWash
        ctx.fillRect(x, y, w, rh)
        ctx.fillStyle = P.edit
        ctx.fillRect(x, y, 3, rh)
        ctx.beginPath()
        ctx.moveTo(x + w, y); ctx.lineTo(x + w - 8, y); ctx.lineTo(x + w, y + 8)
        ctx.fill()
      }
      const cy = y + rh / 2
      switch (styleOf(v)) {
        case S_NULL: {
          ctx.fillStyle = P.chip
          ctx.fillRect(x + 5, cy - 8, charW * 4 + 6, 16)
          ctx.fillStyle = P.mute
          ctx.font = FONT_SMALL
          ctx.fillText('NULL', x + 8, cy)
          ctx.font = FONT
          break
        }
        case S_EMPTY: {
          ctx.strokeStyle = P.mute
          ctx.lineWidth = 1
          ctx.strokeRect(x + 5.5, cy - 7.5, charW * 5 + 5, 15)
          ctx.fillStyle = P.mute
          ctx.font = FONT_SMALL
          ctx.fillText('empty', x + 8, cy)
          ctx.font = FONT
          break
        }
        case S_NUM:
          ctx.fillStyle = P.accent
          ctx.textAlign = 'right'
          ctx.fillText(fit(cellText(v), w), x + w - 8, cy)
          ctx.textAlign = 'left'
          break
        default:
          ctx.fillStyle = styleOf(v) === S_EXPR ? P.edit : styleOf(v) === S_BIN ? P.accent : P.fg
          ctx.fillText(fit(cellText(v), w), x + 8, cy)
      }
      ctx.fillStyle = P.lineSoft
      ctx.fillRect(x + w - 1, y, 1, rh)
    }
    ctx.fillStyle = P.lineSoft
    ctx.fillRect(rw, y + rh - 1, viewW - rw, 1)
  }

  // selection overlay + active cell, clipped to the data area
  if (b) {
    ctx.save()
    ctx.beginPath()
    ctx.rect(rw, hh, viewW - rw, viewH - hh)
    ctx.clip()
    if (multi) {
      ctx.fillStyle = P.accentSel
      ctx.fillRect(rw + layout.offsets[b.c1] - sl, hh + b.r1 * rh - st, layout.offsets[b.c2 + 1] - layout.offsets[b.c1], (b.r2 - b.r1 + 1) * rh)
    }
    ctx.strokeStyle = P.accent
    ctx.lineWidth = 2
    ctx.strokeRect(rw + layout.offsets[sel.active.c] - sl + 1, hh + sel.active.r * rh - st + 1, layout.widths[sel.active.c] - 2, rh - 2)
    ctx.restore()
  }

  // column header row
  ctx.fillStyle = P.raised
  ctx.fillRect(0, 0, viewW, hh)
  ctx.font = FONT_BOLD
  for (let c = c0; c <= c1; c++) {
    const x = rw + layout.offsets[c] - sl
    const w = layout.widths[c]
    if (b && c >= b.c1 && c <= b.c2) { ctx.fillStyle = P.accentHead; ctx.fillRect(x, 0, w, hh) }
    ctx.fillStyle = P.fg
    ctx.fillText(fit(props.statement.columns[c], w - 14), x + 8, hh / 2)
    const s = sortState.value
    ctx.fillStyle = s?.col === c ? P.accent : P.mute
    ctx.beginPath()
    const ax = x + w - 12
    if (s?.col === c) {
      if (s.dir === 1) { ctx.moveTo(ax - 4, hh / 2 + 2); ctx.lineTo(ax + 4, hh / 2 + 2); ctx.lineTo(ax, hh / 2 - 3) }
      else { ctx.moveTo(ax - 4, hh / 2 - 2); ctx.lineTo(ax + 4, hh / 2 - 2); ctx.lineTo(ax, hh / 2 + 3) }
    } else { // faint "sortable" hint
      ctx.globalAlpha = 0.35
      ctx.moveTo(ax - 3, hh / 2 - 1); ctx.lineTo(ax + 3, hh / 2 - 1); ctx.lineTo(ax, hh / 2 - 5)
      ctx.moveTo(ax - 3, hh / 2 + 1); ctx.lineTo(ax + 3, hh / 2 + 1); ctx.lineTo(ax, hh / 2 + 5)
    }
    ctx.fill()
    ctx.globalAlpha = 1
    ctx.fillStyle = P.line
    ctx.fillRect(x + w - 1, 0, 1, hh)
  }
  ctx.fillStyle = P.line
  ctx.fillRect(0, hh - 1, viewW, 1)

  // frozen row-number column
  ctx.font = FONT
  ctx.textAlign = 'right'
  for (let r = r0; r <= r1; r++) {
    const y = hh + r * rh - st
    ctx.fillStyle = P.raised
    ctx.fillRect(0, y, rw, rh)
    if (b && r >= b.r1 && r <= b.r2) { ctx.fillStyle = P.accentHead; ctx.fillRect(0, y, rw, rh) }
    ctx.fillStyle = P.mute
    ctx.fillText(String((indexById.get(ids[r]) ?? 0) + 1), rw - 8, y + rh / 2)
    ctx.fillStyle = P.lineSoft
    ctx.fillRect(0, y + rh - 1, rw, 1)
  }
  ctx.textAlign = 'left'
  ctx.fillStyle = P.raised
  ctx.fillRect(0, 0, rw, hh)
  ctx.fillStyle = P.line
  ctx.fillRect(rw - 1, 0, 1, viewH)
  ctx.fillRect(0, hh - 1, rw, 1)
}

// ---- sizing ----------------------------------------------------------------------------------------------
function resize() {
  const sc = scroller.value
  const cv = canvas.value
  if (!sc || !cv) return
  viewW = sc.clientWidth
  viewH = sc.clientHeight
  dpr = window.devicePixelRatio || 1
  cv.width = Math.max(1, Math.round(viewW * dpr))
  cv.height = Math.max(1, Math.round(viewH * dpr))
  cv.style.width = viewW + 'px'
  cv.style.height = viewH + 'px'
  scheduleDraw()
  placeEditor()
}

function measureChar() {
  const ctx = document.createElement('canvas').getContext('2d')!
  ctx.font = FONT
  charW = ctx.measureText('MMMMMMMMMM').width / 10 || 7.5
}

function initStatement() {
  const st = props.statement
  search.value = ''
  searchCol.value = -1
  sortState.value = null
  maps()
  const sample = st.rows.slice(0, 200)
  const widths = st.columns.map((name, c) => {
    let len = name.length + 3
    for (const r of sample) len = Math.max(len, cellText(r.cells[c]).length)
    return Math.max(72, Math.min(360, Math.round(len * charW + 24)))
  })
  layout = new Layout(widths)
  sel = { anchor: { r: 0, c: 0 }, active: { r: 0, c: 0 } }
  ids = []
  if (scroller.value) { scroller.value.scrollLeft = 0; scroller.value.scrollTop = 0 }
  buildOrder()
}

// ---- selection -------------------------------------------------------------------------------------------
function emitSelection() {
  if (!ids.length || !layout.cols) { selectedIds.value = []; activeRowId.value = null; activeLabel.value = ''; emit('selection', []); return }
  const b = selectionBounds(sel)
  selectedIds.value = ids.slice(b.r1, b.r2 + 1)
  activeRowId.value = ids[sel.active.r] ?? null
  activeLabel.value = `${sel.active.r},${sel.active.c}`
  emit('selection', selectedIds.value)
}

function revealActive() {
  const sc = scroller.value
  if (!sc || !ids.length) return
  const { left, top } = layout.reveal(sel.active.r, sel.active.c, sc.scrollLeft, sc.scrollTop, viewW, viewH)
  if (left !== sc.scrollLeft) sc.scrollLeft = left
  if (top !== sc.scrollTop) sc.scrollTop = top
}

function setSel(next: Sel, reveal = true) {
  sel = next
  if (reveal) revealActive()
  emitSelection()
  scheduleDraw()
}

const dims = () => ({ rows: ids.length, cols: layout.cols, page: Math.max(1, Math.floor((viewH - layout.headerH) / layout.rowH) - 1) })

// ---- editing ---------------------------------------------------------------------------------------------
/** The editor <input> is always in the DOM and positioned imperatively, so it can take focus in the same
 *  keystroke that opened it (otherwise fast typing would lose the first characters). */
function placeEditor() {
  const el = editorInput.value
  if (!editing.value || !el || !scroller.value) return
  el.style.left = layout.rowHeaderW + layout.offsets[sel.active.c] - scroller.value.scrollLeft + 'px'
  el.style.top = layout.headerH + sel.active.r * layout.rowH - scroller.value.scrollTop + 'px'
  el.style.width = Math.max(layout.widths[sel.active.c], 60) + 'px'
  el.style.height = layout.rowH + 'px'
  el.style.display = 'block'
}

function startEdit(initial?: string) {
  const el = editorInput.value
  if (!el || !ids.length || !layout.cols || editing.value) return
  revealActive()
  const v = rowsById.get(ids[sel.active.r])?.cells[sel.active.c]
  if (!v) return
  typedEdit = initial !== undefined
  editing.value = true
  el.value = initial ?? editorTextFor(v, dialect())
  placeEditor()
  el.focus()
  el.setSelectionRange(el.value.length, el.value.length)
}

/** Commit (or cancel) the open editor. Returns false when the text was invalid and the edit was rejected. */
function finishEdit(save: boolean, then?: { key: string; shift: boolean }) {
  if (!editing.value) return
  const el = editorInput.value
  const row = rowsById.get(ids[sel.active.r])
  const col = sel.active.c
  editing.value = false
  if (el) el.style.display = 'none'
  if (save && el && row) {
    const prev = row.cells[col]
    const r = parseEditorText(el.value, prev, dialect())
    if (!r.ok) emit('error', r.error)
    else if (!valuesEqual(prev, r.value)) emit('edit', [{ stmt: props.stmtIndex, rowId: row.id, col, value: r.value }])
  }
  if (then) {
    const next = navigate(sel, then.key, { shift: then.shift, ctrl: false }, dims())
    if (next) setSel(next)
  }
  host.value?.focus({ preventScroll: true })
  scheduleDraw()
}

function onEditorKey(e: KeyboardEvent) {
  const k = e.key
  if (k === 'Enter' || k === 'Tab') { e.preventDefault(); finishEdit(true, { key: k, shift: e.shiftKey }) }
  else if (k === 'Escape') { e.preventDefault(); finishEdit(false) }
  else if (typedEdit && (k === 'ArrowUp' || k === 'ArrowDown' || k === 'ArrowLeft' || k === 'ArrowRight')) { e.preventDefault(); finishEdit(true, { key: k, shift: false }) }
  e.stopPropagation()
}

// ---- clipboard / bulk edits ------------------------------------------------------------------------------
function applyBlock(items: { id: number; col: number; value: SqlValue }[]) {
  const edits: CellEdit[] = []
  for (const it of items) {
    const prev = rowsById.get(it.id)?.cells[it.col]
    if (prev && !valuesEqual(prev, it.value)) edits.push({ stmt: props.stmtIndex, rowId: it.id, col: it.col, value: it.value })
  }
  if (edits.length) emit('edit', edits) // one undo step
}

function clearSelection() {
  if (!ids.length) return
  const b = selectionBounds(sel)
  const items: { id: number; col: number; value: SqlValue }[] = []
  for (let r = b.r1; r <= b.r2; r++) for (let c = b.c1; c <= b.c2; c++) items.push({ id: ids[r], col: c, value: NULL_VALUE })
  applyBlock(items)
}

function selectionText(): string {
  if (!ids.length) return ''
  const b = selectionBounds(sel)
  const out: string[][] = []
  for (let r = b.r1; r <= b.r2; r++) {
    const row = rowsById.get(ids[r])
    out.push(Array.from({ length: b.c2 - b.c1 + 1 }, (_, i) => (row ? editorTextFor(row.cells[b.c1 + i], dialect()) : '')))
  }
  return toTsv(out)
}

function onCopy(e: ClipboardEvent) {
  if (isTextField(e.target)) return
  e.clipboardData?.setData('text/plain', selectionText())
  e.preventDefault()
}
function onCut(e: ClipboardEvent) {
  if (isTextField(e.target)) return
  onCopy(e)
  clearSelection()
}
function onPaste(e: ClipboardEvent) {
  if (isTextField(e.target)) return
  e.preventDefault()
  const grid = parseTsv(e.clipboardData?.getData('text/plain') ?? '')
  if (!grid.length || !ids.length) return
  const b = selectionBounds(sel)
  const items: { id: number; col: number; value: SqlValue }[] = []
  const put = (r: number, c: number, text: string) => {
    if (r >= ids.length || c >= layout.cols) return
    const id = ids[r]
    const prev = rowsById.get(id)?.cells[c] ?? NULL_VALUE
    const res = parseEditorText(text, prev, dialect())
    items.push({ id, col: c, value: res.ok ? res.value : { kind: 'string', value: text } })
  }
  if (grid.length === 1 && grid[0].length === 1 && (b.r2 > b.r1 || b.c2 > b.c1)) { // one value onto a block fills the block
    for (let r = b.r1; r <= b.r2; r++) for (let c = b.c1; c <= b.c2; c++) put(r, c, grid[0][0])
  } else {
    grid.forEach((line, i) => line.forEach((text, j) => put(b.r1 + i, b.c1 + j, text)))
    const w = Math.max(...grid.map((l) => l.length))
    sel = { anchor: { r: b.r1, c: b.c1 }, active: { r: Math.min(ids.length - 1, b.r1 + grid.length - 1), c: Math.min(layout.cols - 1, b.c1 + w - 1) } }
    emitSelection()
  }
  applyBlock(items)
  scheduleDraw()
}

async function copyButton() {
  try { await navigator.clipboard.writeText(selectionText()) } catch { emit('error', 'Copy failed. Select cells and press Ctrl+C instead.') }
}

// ---- keyboard --------------------------------------------------------------------------------------------
const isTextField = (t: EventTarget | null) => !!(t as HTMLElement)?.closest?.('input, textarea, select')

function onKeyDown(e: KeyboardEvent) {
  if (isTextField(e.target) || e.isComposing || !ids.length || !layout.cols) return
  const mod = e.ctrlKey || e.metaKey
  const k = e.key
  const next = navigate(sel, k, { shift: e.shiftKey, ctrl: mod }, dims())
  if (next) { e.preventDefault(); setSel(next); return }
  const { r, c } = sel.active
  let handled = true
  switch (k) {
    case 'F2': startEdit(); break
    case 'Escape': setSel({ anchor: sel.active, active: sel.active }, false); break
    case 'Delete': case 'Backspace': clearSelection(); break
    case ' ':
      if (mod) setSel({ anchor: { r: 0, c }, active: { r: ids.length - 1, c } }, false)
      else if (e.shiftKey) setSel({ anchor: { r, c: 0 }, active: { r, c: layout.cols - 1 } }, false)
      else handled = false
      break
    default:
      if (mod && k.toLowerCase() === 'a') setSel({ anchor: { r: 0, c: 0 }, active: { r: ids.length - 1, c: layout.cols - 1 } }, false)
      else if (!mod && !e.altKey && k.length === 1) startEdit(k) // typing replaces the cell content
      else handled = false
  }
  if (handled) e.preventDefault()
}

// ---- mouse -----------------------------------------------------------------------------------------------
type Hit =
  | { kind: 'cell'; r: number; c: number }
  | { kind: 'rowhead'; r: number }
  | { kind: 'colhead'; c: number; edge: boolean; sort: boolean }
  | { kind: 'corner' }
  | { kind: 'none' }

const local = (e: MouseEvent) => {
  const rect = scroller.value!.getBoundingClientRect()
  return { x: e.clientX - rect.left, y: e.clientY - rect.top }
}

function hitTest(x: number, y: number): Hit {
  const sc = scroller.value!
  const { headerH: hh, rowHeaderW: rw, rowH } = layout
  if (x < rw && y < hh) return { kind: 'corner' }
  if (y < hh) {
    const gx = x - rw + sc.scrollLeft
    const c = layout.colAt(gx)
    if (c < 0) return { kind: 'none' }
    // closest column edge within 4px (either side of the boundary)
    const edgeCol = [c - 1, c].find((i) => i >= 0 && Math.abs(gx - layout.offsets[i + 1]) <= 4)
    if (x >= rw && edgeCol !== undefined) return { kind: 'colhead', c: edgeCol, edge: true, sort: false }
    return { kind: 'colhead', c, edge: false, sort: gx > layout.offsets[c + 1] - 22 }
  }
  const r = Math.floor((y - hh + sc.scrollTop) / rowH)
  if (r < 0 || r >= ids.length) return { kind: 'none' }
  if (x < rw) return { kind: 'rowhead', r }
  const c = layout.colAt(x - rw + sc.scrollLeft)
  return c < 0 ? { kind: 'none' } : { kind: 'cell', r, c }
}

function cycleSort(col: number) {
  const s = sortState.value
  sortState.value = !s || s.col !== col ? { col, dir: 1 } : s.dir === 1 ? { col, dir: -1 } : null
  buildOrder()
}

function onMouseDown(e: MouseEvent) {
  if (e.button !== 0) return
  if (editing.value) finishEdit(true)
  host.value?.focus({ preventScroll: true })
  e.preventDefault() // no text selection while dragging
  const { x, y } = local(e)
  const h = hitTest(x, y)
  const lastR = ids.length - 1
  const lastC = layout.cols - 1
  if (h.kind === 'cell') {
    const active = { r: h.r, c: h.c }
    setSel({ active, anchor: e.shiftKey ? sel.anchor : active }, false)
    drag = { kind: 'cells' }
  } else if (h.kind === 'rowhead') {
    setSel({ anchor: { r: e.shiftKey ? sel.anchor.r : h.r, c: 0 }, active: { r: h.r, c: lastC } }, false)
    drag = { kind: 'rows' }
  } else if (h.kind === 'colhead') {
    if (h.edge) drag = { kind: 'resize', col: h.c, startX: e.clientX, startW: layout.widths[h.c] }
    else if (h.sort) cycleSort(h.c)
    else {
      setSel({ anchor: { r: 0, c: e.shiftKey ? sel.anchor.c : h.c }, active: { r: lastR, c: h.c } }, false)
      drag = { kind: 'cols' }
    }
  } else if (h.kind === 'corner' && lastR >= 0) {
    setSel({ anchor: { r: 0, c: 0 }, active: { r: lastR, c: lastC } }, false)
  }
}

function onWindowMove(e: MouseEvent) {
  if (!drag) return
  if (drag.kind === 'resize') {
    layout.setWidth(drag.col, Math.max(40, Math.min(800, drag.startW + e.clientX - drag.startX)))
    updateSpacer()
    placeEditor()
    scheduleDraw()
    return
  }
  const { x, y } = local(e)
  const sc = scroller.value!
  const r = Math.max(0, Math.min(ids.length - 1, Math.floor((y - layout.headerH + sc.scrollTop) / layout.rowH)))
  const c = Math.max(0, Math.min(layout.cols - 1, layout.colAt(Math.max(0, Math.min(layout.dataWidth - 1, x - layout.rowHeaderW + sc.scrollLeft)))))
  if (drag.kind === 'cells') setSel({ anchor: sel.anchor, active: { r, c } })
  else if (drag.kind === 'rows') setSel({ anchor: sel.anchor, active: { r, c: layout.cols - 1 } }, false)
  else if (drag.kind === 'cols') setSel({ anchor: sel.anchor, active: { r: ids.length - 1, c } }, false)
}
const onWindowUp = () => { drag = null }

function onHover(e: MouseEvent) {
  if (drag || !scroller.value) return
  const { x, y } = local(e)
  const h = hitTest(x, y)
  host.value!.style.cursor = h.kind === 'colhead' ? (h.edge ? 'col-resize' : 'pointer') : h.kind === 'cell' ? 'cell' : 'default'
}

function onDblClick(e: MouseEvent) {
  const { x, y } = local(e)
  const h = hitTest(x, y)
  if (h.kind === 'cell') startEdit()
  else if (h.kind === 'colhead' && h.edge) { // fit the column to its content
    let len = props.statement.columns[h.c].length + 3
    for (let i = 0; i < Math.min(ids.length, 500); i++) len = Math.max(len, cellText(rowsById.get(ids[i])!.cells[h.c]).length)
    layout.setWidth(h.c, Math.max(72, Math.min(600, Math.round(len * charW + 24))))
    updateSpacer()
    scheduleDraw()
  }
}

// ---- lifecycle -------------------------------------------------------------------------------------------
let ro: ResizeObserver | undefined
let mo: MutationObserver | undefined
let searchTimer: ReturnType<typeof setTimeout> | undefined

onMounted(() => {
  measureChar()
  ro = new ResizeObserver(resize)
  ro.observe(scroller.value!)
  mo = new MutationObserver(() => { palCache = null; scheduleDraw() })
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  window.addEventListener('mousemove', onWindowMove)
  window.addEventListener('mouseup', onWindowUp)
  resize()
  initStatement()
  document.fonts?.ready.then(() => { measureChar(); scheduleDraw() })
})
onBeforeUnmount(() => {
  ro?.disconnect()
  mo?.disconnect()
  window.removeEventListener('mousemove', onWindowMove)
  window.removeEventListener('mouseup', onWindowUp)
  cancelAnimationFrame(raf)
})

watch(() => props.statement.id, initStatement, { flush: 'post' })
watch(() => props.statement, () => { if (!editing.value) scheduleDraw() }, { flush: 'post' })
watch(() => props.gridRevision, buildOrder, { flush: 'post' })
watch([search, searchCol], () => { clearTimeout(searchTimer); searchTimer = setTimeout(buildOrder, 150) })

const columnCount = computed(() => props.statement.columns.length)
</script>

<template>
  <section class="flex h-full min-h-0 flex-col bg-panel">
    <header class="flex flex-wrap items-center gap-1.5 border-b border-line px-3 py-1.5">
      <span class="panel-title">Data</span>
      <span class="font-mono text-mute">{{ statement.tableRaw }}</span>
      <span class="text-mute">{{ shownRows === statement.rows.length ? statement.rows.length.toLocaleString() : shownRows.toLocaleString() + ' of ' + statement.rows.length.toLocaleString() }} rows × {{ columnCount }} columns<template v-if="modifiedCount"> · <span class="text-edit">{{ modifiedCount.toLocaleString() }} edited</span></template></span>
      <span class="flex-1" />
      <input v-model="search" class="field w-40" placeholder="Search" aria-label="Search cells" />
      <select v-model.number="searchCol" class="field max-w-[9rem]" aria-label="Search in column">
        <option :value="-1">All columns</option>
        <option v-for="(c, i) in statement.columns" :key="i" :value="i">{{ c }}</option>
      </select>
      <span class="mx-1 h-4 w-px bg-line" />
      <button class="btn" @click="emit('insertRow', null, 'below')">Add row</button>
      <button class="btn" :disabled="activeRowId === null" @click="emit('insertRow', activeRowId, 'above')">Insert above</button>
      <button class="btn" :disabled="activeRowId === null" @click="emit('insertRow', activeRowId, 'below')">Insert below</button>
      <button class="btn" :disabled="!selectedIds.length" @click="emit('duplicate', selectedIds)">Duplicate</button>
      <button class="btn" :disabled="!selectedIds.length" @click="emit('remove', selectedIds)">Delete rows</button>
      <button class="btn" :disabled="!selectedIds.length" @click="copyButton">Copy selection</button>
      <button class="btn" @click="emit('findReplace')">Find &amp; replace</button>
    </header>

    <div
      ref="host" class="sheet relative min-h-0 flex-1 overflow-hidden outline-none" tabindex="0" role="grid"
      :aria-label="'Data grid for ' + statement.tableRaw" :data-active="activeLabel" :data-rows="shownRows"
      @keydown="onKeyDown" @mousedown="onMouseDown" @mousemove="onHover" @dblclick="onDblClick"
      @copy="onCopy" @cut="onCut" @paste="onPaste"
    >
      <div ref="scroller" class="absolute inset-0 overflow-auto" @scroll="scheduleDraw(); placeEditor()">
        <div ref="wrapper" class="relative">
          <canvas ref="canvas" class="sticky left-0 top-0 block" />
        </div>
      </div>
      <div v-if="!shownRows" class="pointer-events-none absolute inset-x-0 top-16 text-center text-mute">
        {{ statement.rows.length ? 'No rows match the search.' : 'This statement has no rows. Use “Add row”.' }}
      </div>
      <input ref="editorInput" class="cell-editor" style="display: none" spellcheck="false" aria-label="Cell value" @keydown="onEditorKey" @blur="finishEdit(true)" />
    </div>

    <footer class="shrink-0 border-t border-line px-3 py-1 text-[11px] text-mute">
      Arrows move · type to replace · F2 edit in place · Tab / Enter commit and move · Shift+arrows select · Ctrl+C / V copy and paste · Delete sets NULL · header arrow sorts · drag header edge to resize
    </footer>
  </section>
</template>
