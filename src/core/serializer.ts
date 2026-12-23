import type { Dialect, EditableRow, InsertStatement, SerializeOptions, SqlValue } from './types'

const NUMBER_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/
const BINARY_RE = /^0[xX][0-9a-fA-F]*$/

/** Serialize one value. Untouched parsed values keep their exact original text. */
export function serializeValue(v: SqlValue, dialect: Dialect = 'tsql'): string {
  if (v.raw !== undefined) return v.raw
  switch (v.kind) {
    case 'null':
      return 'NULL'
    case 'string':
      return quoteString(v.value, dialect)
    case 'unicode':
      return quoteString(v.value, dialect, true)
    case 'number':
      if (!NUMBER_RE.test(v.value)) throw new Error(`Invalid numeric literal: ${v.value}`)
      return v.value
    case 'binary':
      if (!BINARY_RE.test(v.value)) throw new Error(`Invalid binary literal: ${v.value}`)
      return v.value
    case 'expression':
      if (!v.value.trim()) throw new Error('Empty SQL expression')
      return v.value
  }
}

/**
 * Build a string literal from UNESCAPED text, escaping exactly once, the way each dialect reads it:
 *   SQL Server  '' for quotes, N'..' for Unicode
 *   PostgreSQL  '' for quotes; text with backslashes becomes E'..' with doubled backslashes, which reads
 *               the same whether or not standard_conforming_strings is on
 *   MySQL       '' for quotes and doubled backslashes (backslash is an escape character in MySQL strings)
 */
export function quoteString(value: string, dialect: Dialect = 'tsql', unicode = false): string {
  const q = value.replace(/'/g, "''")
  if (dialect === 'postgres') return value.includes('\\') ? `E'${q.replace(/\\/g, '\\\\')}'` : `'${q}'`
  if (dialect === 'mysql') return `${unicode ? 'N' : ''}'${q.replace(/\\/g, '\\\\')}'`
  return `${unicode ? 'N' : ''}'${q}'`
}

export function valuesEqual(a: SqlValue, b: SqlValue): boolean {
  return a === b || (a.kind === b.kind && a.value === b.value)
}

/** Generate the INSERT statement(s) for one parsed statement. Returns '' when no rows qualify. */
export function serializeStatement(s: InsertStatement, opts: SerializeOptions = {}, rowsOverride?: readonly EditableRow[]): string {
  const rows = rowsOverride ?? (opts.onlyRowIds ? s.rows.filter((r) => opts.onlyRowIds!.has(r.id)) : s.rows)
  if (rows.length === 0) return ''
  if (opts.style === 'ssms' && s.dialect === 'tsql') {
    // SSMS "Generate Scripts": one single-line INSERT per row, no INTO, no semicolon.
    const head = `INSERT ${s.tableRaw}` + (s.columnsRaw ? ` (${s.columnsRaw.join(', ')})` : '') + ' VALUES '
    return rows.map((r) => head + '(' + r.cells.map((c) => serializeValue(c, s.dialect)).join(', ') + ')' + (opts.goSeparator ? '\nGO' : '')).join('\n')
  }
  const size = opts.rowsPerInsert && opts.rowsPerInsert > 0 ? opts.rowsPerInsert : rows.length
  const head = `INSERT INTO ${s.tableRaw}` + (s.columnsRaw ? `\n    (${s.columnsRaw.join(', ')})` : '') + '\nVALUES\n'
  const out: string[] = []
  for (let i = 0; i < rows.length; i += size) {
    const body = rows
      .slice(i, i + size)
      .map((r) => '    (' + r.cells.map((c) => serializeValue(c, s.dialect)).join(', ') + ')')
      .join(',\n')
    out.push(head + body + ';')
  }
  return out.join('\n\n')
}

/** Generate all statements in their original order, separated by a blank line. */
export function serializeAll(statements: readonly InsertStatement[], opts: SerializeOptions = {}): string {
  let budget = opts.maxRows ?? Infinity
  const out: string[] = []
  for (const s of statements) {
    if (budget <= 0) break
    let rows = opts.onlyRowIds ? s.rows.filter((r) => opts.onlyRowIds!.has(r.id)) : s.rows
    if (rows.length > budget) rows = rows.slice(0, budget)
    budget -= rows.length
    const text = serializeStatement(s, opts, rows)
    if (text) out.push(text)
  }
  return out.join('\n\n')
}
