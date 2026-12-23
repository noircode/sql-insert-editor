import type { Dialect, SourcePos } from './types'

export type TokenType =
  | 'word' // bare identifier or keyword
  | 'quoted' // [bracketed] / "double quoted" / `backtick` identifier
  | 'string' // '...' (also E'...', $$...$$, MySQL "...")
  | 'unicode' // N'...' (SQL Server, MySQL)
  | 'number'
  | 'binary' // 0xABCD (SQL Server, MySQL)
  | 'punct' // ( ) , ; .  (and [ ] outside SQL Server)
  | 'op' // anything else (+ - * / = ...)

export interface Token extends SourcePos {
  type: TokenType
  /** Source text of the token. */
  text: string
  end: number
  /** string / unicode tokens: the unescaped text, according to the dialect's escaping rules. */
  value?: string
}

export class SqlSyntaxError extends Error {
  constructor(message: string, public pos: SourcePos, public hint?: string) {
    super(message)
  }
}

export interface TokenizeResult {
  tokens: Token[]
  commentCount: number
}

const isDigit = (c: string) => c >= '0' && c <= '9'

/**
 * Hand-written lexer for SQL Server, PostgreSQL and MySQL literals.
 * Strings, quoted identifiers and comments are scanned character by character, so commas, semicolons and
 * parentheses inside them can never be mistaken for syntax. Comments are skipped (and counted so the
 * caller can warn).
 *
 * Dialect differences handled here:
 *   SQL Server  [id] "id" · N'..' · '' escape · nested /* *​/ comments · 0x.. binary
 *   PostgreSQL  "id" · E'..' (backslash escapes) · $$..$$ / $tag$..$tag$ · '' escape · nested comments
 *   MySQL       `id` · '..' and ".." are strings with backslash escapes · N'..' · # and -- comments · 0x..
 */
export function tokenize(src: string, dialect: Dialect = 'tsql'): TokenizeResult {
  const tsql = dialect === 'tsql'
  const pg = dialect === 'postgres'
  const my = dialect === 'mysql'
  const wordStart = tsql ? /[\p{L}_@#$]/u : pg ? /[\p{L}_]/u : /[\p{L}_$]/u
  const wordPart = tsql ? /[\p{L}\p{N}_@#$]/u : /[\p{L}\p{N}_$]/u
  const tokens: Token[] = []
  let i = 0
  let line = 1
  let lineStart = 0
  let commentCount = 0
  const pos = (offset = i): SourcePos => ({ offset, line, column: offset - lineStart + 1 })

  // Advance over text that may contain newlines, keeping line/column tracking right.
  const advanceTo = (end: number) => {
    for (; i < end; i++) {
      if (src[i] === '\n') {
        line++
        lineStart = i + 1
      }
    }
  }

  while (i < src.length) {
    const c = src[i]

    if (c === '\n' || c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\u00a0' || c === '\ufeff') {
      if (c === '\n') (line++, (lineStart = i + 1))
      i++
      continue
    }
    const start = pos()

    // `--` comment. MySQL requires whitespace after the dashes (otherwise it is a minus sign).
    if ((c === '-' && src[i + 1] === '-' && (!my || /\s/.test(src[i + 2] ?? ' '))) || (my && c === '#')) {
      commentCount++
      let end = src.indexOf('\n', i)
      if (end < 0) end = src.length
      advanceTo(end)
      continue
    }
    if (c === '/' && src[i + 1] === '*') {
      // SQL Server and PostgreSQL block comments nest; MySQL's do not.
      let depth = 1
      let j = i + 2
      while (j < src.length && depth > 0) {
        if (!my && src[j] === '/' && src[j + 1] === '*') (depth++, (j += 2))
        else if (src[j] === '*' && src[j + 1] === '/') (depth--, (j += 2))
        else j++
      }
      if (depth > 0) throw new SqlSyntaxError('Unterminated block comment', start, 'Add the closing */')
      commentCount++
      advanceTo(j)
      continue
    }

    let type: TokenType
    let end: number
    let value: string | undefined

    if ((tsql || my) && (c === 'N' || c === 'n') && src[i + 1] === "'") {
      ;({ end, value } = scanString(src, i + 1, "'", my, dialect, start))
      type = 'unicode'
    } else if (pg && (c === 'E' || c === 'e') && src[i + 1] === "'") {
      ;({ end, value } = scanString(src, i + 1, "'", true, dialect, start))
      type = 'string'
    } else if (c === "'") {
      ;({ end, value } = scanString(src, i, "'", my, dialect, start))
      type = 'string'
    } else if (my && c === '"') {
      ;({ end, value } = scanString(src, i, '"', true, dialect, start))
      type = 'string'
    } else if (tsql && c === '[') {
      end = scanQuoted(src, i, ']', start)
      type = 'quoted'
    } else if ((tsql || pg) && c === '"') {
      end = scanQuoted(src, i, '"', start)
      type = 'quoted'
    } else if (my && c === '`') {
      end = scanQuoted(src, i, '`', start)
      type = 'quoted'
    } else if (pg && c === '$' && /^\$([\p{L}_][\p{L}\p{N}_]*)?\$/u.test(src.slice(i, i + 100))) {
      // Dollar-quoted string: $$text$$ or $tag$text$tag$ – no escapes inside.
      const delim = /^\$([\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(src.slice(i, i + 100))![0]
      const close = src.indexOf(delim, i + delim.length)
      if (close < 0) throw new SqlSyntaxError('Unterminated dollar-quoted string', start, `Add the closing ${delim}`)
      value = src.slice(i + delim.length, close)
      end = close + delim.length
      type = 'string'
    } else if ((tsql || my) && c === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
      end = i + 2
      while (/[0-9a-fA-F]/.test(src[end] ?? '')) end++
      type = 'binary'
    } else if (isDigit(c) || (c === '.' && isDigit(src[i + 1] ?? ''))) {
      end = i
      while (isDigit(src[end] ?? '')) end++
      if (src[end] === '.') {
        end++
        while (isDigit(src[end] ?? '')) end++
      }
      if ((src[end] === 'e' || src[end] === 'E') && /[+-]?\d/.test(src.slice(end + 1, end + 3))) {
        end += 2
        while (isDigit(src[end] ?? '')) end++
      }
      type = 'number'
    } else if (wordStart.test(c)) {
      end = i + 1
      while (end < src.length && wordPart.test(src[end])) end++
      type = 'word'
    } else if ('(),;.'.includes(c) || (!tsql && (c === '[' || c === ']'))) {
      end = i + 1
      type = 'punct'
    } else {
      end = i + 1
      type = 'op'
    }

    tokens.push({ offset: start.offset, line: start.line, column: start.column, type, text: src.slice(i, end), end, value })
    advanceTo(end)
  }
  return { tokens, commentCount }
}

/**
 * Scan a quoted string starting at `from` (the opening quote). Returns the index just past the closing
 * quote and the unescaped text. A doubled quote is always an escaped quote; with `backslash` set,
 * `\x` sequences are decoded as well (MySQL strings, PostgreSQL E'..').
 */
function scanString(src: string, from: number, q: string, backslash: boolean, dialect: Dialect, start: SourcePos) {
  let j = from + 1
  let out = ''
  while (j < src.length) {
    const c = src[j]
    if (c === q) {
      if (src[j + 1] === q) (out += q, (j += 2))
      else return { end: j + 1, value: out }
    } else if (backslash && c === '\\' && j + 1 < src.length) {
      const [text, next] = readEscape(src, j + 1, dialect)
      out += text
      j = next
    } else (out += c, j++)
  }
  throw new SqlSyntaxError('Unterminated string literal', start, `Add the closing ${q} (escape a quote inside the text by doubling it)`)
}

/** Decode the escape sequence whose first character (after the backslash) is at `j`. */
function readEscape(src: string, j: number, dialect: Dialect): [string, number] {
  const c = src[j]
  const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b' }
  if (c in simple) return [simple[c], j + 1]
  if (dialect === 'postgres') {
    if (c === 'f') return ['\f', j + 1]
    const hex = (len: number) => {
      const h = src.slice(j + 1, j + 1 + len)
      return new RegExp(`^[0-9a-fA-F]{1,${len}}$`).test(h) ? h : ''
    }
    if (c === 'x') { const h = hex(2); if (h) return [String.fromCharCode(parseInt(h, 16)), j + 1 + h.length] }
    if (c === 'u' || c === 'U') {
      const len = c === 'u' ? 4 : 8
      const h = src.slice(j + 1, j + 1 + len)
      if (h.length === len && /^[0-9a-fA-F]+$/.test(h)) return [String.fromCodePoint(parseInt(h, 16)), j + 1 + len]
    }
    const oct = /^[0-7]{1,3}/.exec(src.slice(j, j + 3))
    if (oct) return [String.fromCharCode(parseInt(oct[0], 8)), j + oct[0].length]
  } else {
    if (c === '0') return ['\0', j + 1]
    if (c === 'Z') return ['\x1a', j + 1]
    if (c === '%' || c === '_') return ['\\' + c, j + 1] // MySQL keeps the backslash for LIKE wildcards
  }
  return [c, j + 1] // \\  \'  \"  and any other char: the char itself
}

function scanQuoted(src: string, from: number, close: string, start: SourcePos): number {
  let j = from + 1
  while (j < src.length) {
    if (src[j] === close) {
      if (src[j + 1] === close) j += 2 // ]] / "" / `` escape
      else return j + 1
    } else j++
  }
  throw new SqlSyntaxError('Unterminated quoted identifier', start, `Add the closing ${close}`)
}

/** `[Order Details]` -> `Order Details`, `"x"` / `` `x` `` -> `x`, bare words unchanged. */
export function unquoteIdentifier(raw: string): string {
  if (raw.startsWith('[')) return raw.slice(1, -1).replace(/\]\]/g, ']')
  if (raw.startsWith('"')) return raw.slice(1, -1).replace(/""/g, '"')
  if (raw.startsWith('`')) return raw.slice(1, -1).replace(/``/g, '`')
  return raw
}
