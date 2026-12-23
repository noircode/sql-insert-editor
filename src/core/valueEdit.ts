import { tokenize } from './tokenizer'
import { quoteString } from './serializer'
import type { Dialect, SqlValue } from './types'

/**
 * Cell editing model (what the user types in a cell):
 *
 *   NULL / null          -> SQL NULL
 *   'text' / N'text'     -> string / unicode string ('' inside text = one quote)
 *   =<sql>               -> raw SQL expression, e.g. =GETDATE()
 *   anything else        -> depends on the cell's current type:
 *        string / unicode cell : stays a string (so 007 or 12 never silently becomes a number)
 *        other cells           : number (12, -3.5), binary (0xAB), function call shape
 *                                (GETDATE(), NEWID()) or CURRENT_TIMESTAMP-style keyword
 *                                -> expression; otherwise a string.
 *
 * `editorTextFor` is the inverse: it shows text that would parse back to the same value.
 */
const NUMBER_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/
const BINARY_RE = /^0[xX][0-9a-fA-F]*$/
const KEYWORD_EXPR = /^(CURRENT_TIMESTAMP|CURRENT_USER|SESSION_USER|SYSTEM_USER|USER|DEFAULT)$/i
const CALL_RE = /^[A-Za-z_][\w$#@.]*\s*\(/

export type EditResult = { ok: true; value: SqlValue } | { ok: false; error: string }

export const NULL_VALUE: SqlValue = Object.freeze({ kind: 'null', value: 'NULL' })

/**
 * `CAST(N'2025-12-31T00:00:00.000' AS DateTime)` / `CAST(1009640.00 AS Numeric(28, 2))` – the shape SSMS
 * "Generate Scripts" uses for dates and decimals. Shown and edited as the inner value; the CAST wrapper is kept.
 */
const CAST_RE = /^CAST\s*\(\s*(N?'(?:[^']|'')*'|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s+AS\s+([A-Za-z_]\w*(?:\s*\([^()]*\))?)\s*\)$/is
export interface CastParts { text: string; numeric: boolean; unicode: boolean; type: string }
export function castParts(v: SqlValue, dialect: Dialect = 'tsql'): CastParts | null {
  if (v.kind !== 'expression') return null
  const m = CAST_RE.exec(v.value.trim())
  if (!m) return null
  const lit = m[1]
  // Backslashes mean different things per dialect; leave such values as plain expressions.
  if (dialect !== 'tsql' && lit.includes('\\')) return null
  const isStr = /^N?'/i.test(lit)
  return {
    text: isStr ? lit.replace(/^N/i, '').slice(1, -1).replace(/''/g, "'") : lit,
    numeric: !isStr,
    unicode: /^N'/i.test(lit),
    type: m[2],
  }
}

export function displayText(v: SqlValue, dialect: Dialect = 'tsql'): string {
  if (v.kind === 'null') return 'NULL'
  return castParts(v, dialect)?.text ?? v.value
}

export function editorTextFor(v: SqlValue, dialect: Dialect = 'tsql'): string {
  switch (v.kind) {
    case 'null':
      return 'NULL'
    case 'string':
    case 'unicode': {
      // Show quotes whenever bare text would be re-read as something else.
      const ambiguous = v.value === '' || /^(=|'|[NnEe]')/.test(v.value) || v.value.trim().toUpperCase() === 'NULL'
      return ambiguous ? quoteString(v.value, dialect, v.kind === 'unicode') : v.value
    }
    default:
      return castParts(v, dialect)?.text ?? v.value
  }
}

export function parseEditorText(input: string, prev: SqlValue, dialect: Dialect = 'tsql'): EditResult {
  const t = input.trim()
  const prevIsText = prev.kind === 'string' || prev.kind === 'unicode'
  const textKind = prev.kind === 'unicode' ? 'unicode' : 'string'

  if (/^null$/i.test(t)) return ok({ kind: 'null', value: 'NULL' })

  if (t.startsWith('=')) {
    const expr = t.slice(1).trim()
    const err = checkExpression(expr, dialect)
    return err ? { ok: false, error: err } : ok({ kind: 'expression', value: expr })
  }

  // Explicit string literal: exactly one 'string' or N'string' token.
  if ((dialect === 'postgres' ? /^[Ee]?'/ : /^[Nn]?'/).test(t)) {
    try {
      const { tokens } = tokenize(t, dialect)
      if (tokens.length === 1 && (tokens[0].type === 'string' || tokens[0].type === 'unicode')) {
        return ok({ kind: tokens[0].type, value: tokens[0].value ?? '' })
      }
    } catch {
      /* fall through to the error below */
    }
    return { ok: false, error: "Text starting with ' must be a complete SQL string, e.g. 'it''s'. Escape quotes as ''." }
  }

  // Editing the inside of a CAST(literal AS type): keep the wrapper, replace the literal.
  const cast = castParts(prev, dialect)
  if (cast && !KEYWORD_EXPR.test(t) && !(CALL_RE.test(t) && checkExpression(t, dialect) === null)) {
    const m = CAST_RE.exec(prev.value.trim())!
    if (cast.numeric) {
      if (!NUMBER_RE.test(t)) return { ok: false, error: `This value is CAST(… AS ${cast.type}), so it needs a number such as 1009640.00. Use =expression to replace the whole value.` }
      return ok({ kind: 'expression', value: `CAST(${t} AS ${m[2]})` })
    }
    return ok({ kind: 'expression', value: `CAST(${quoteString(input, dialect, cast.unicode)} AS ${m[2]})` })
  }

  if (prevIsText) return ok({ kind: textKind, value: input })
  if (t === '') return ok({ kind: 'string', value: '' })
  if (NUMBER_RE.test(t)) return ok({ kind: 'number', value: t })
  if (dialect !== 'postgres' && BINARY_RE.test(t)) return ok({ kind: 'binary', value: t })
  if (KEYWORD_EXPR.test(t) || (CALL_RE.test(t) && checkExpression(t, dialect) === null)) return ok({ kind: 'expression', value: t })
  return ok({ kind: 'string', value: input })
}

const ok = (value: SqlValue): EditResult => ({ ok: true, value })

/** Light safety check: it must tokenize and have balanced parentheses. It is never evaluated. */
function checkExpression(expr: string, dialect: Dialect): string | null {
  if (!expr) return 'Expression is empty. Example: =GETDATE()'
  try {
    let depth = 0
    for (const tok of tokenize(expr, dialect).tokens) {
      if (tok.text === ';') return 'An expression cannot contain ";".'
      if (tok.type === 'punct' && tok.text === '(') depth++
      if (tok.type === 'punct' && tok.text === ')' && --depth < 0) return 'Unbalanced ")" in expression.'
    }
    return depth === 0 ? null : 'Unbalanced "(" in expression.'
  } catch (e) {
    return (e as Error).message
  }
}
