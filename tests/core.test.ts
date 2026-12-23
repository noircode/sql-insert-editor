import { describe, it, expect } from 'vitest'
import { parseInserts } from '../src/core/parser'
import { serializeAll, serializeStatement, serializeValue } from '../src/core/serializer'
import { parseEditorText, editorTextFor } from '../src/core/valueEdit'
import { useSqlEditorState } from '../src/composables/useSqlEditorState'
import type { SqlValue } from '../src/core/types'

const parseOk = (sql: string) => {
  const r = parseInserts(sql)
  expect(r.errors).toEqual([])
  return r
}
const cell = (sql: string, r = 0, c = 0): SqlValue => parseOk(sql).statements[0].rows[r].cells[c]

const CUSTOMERS = `INSERT INTO dbo.Customers
    (CustomerId, CustomerName, Age, IsActive)
VALUES
    (1, 'John Doe', 28, 1),
    (2, 'Jane Smith', 32, 0),
    (3, 'Robert Brown', NULL, 1);`

describe('parser', () => {
  it('parses a single row', () => {
    const s = parseOk("INSERT INTO dbo.Users (Id, Name) VALUES (1, 'Alice');").statements[0]
    expect(s.tableRaw).toBe('dbo.Users')
    expect(s.columns).toEqual(['Id', 'Name'])
    expect(s.rows).toHaveLength(1)
  })
  it('parses multi-row (3 rows, 4 columns)', () => {
    const s = parseOk(CUSTOMERS).statements[0]
    expect(s.columns).toHaveLength(4)
    expect(s.rows).toHaveLength(3)
    expect(s.rows[2].cells[2].kind).toBe('null')
  })
  it('keeps statements separate when grouping is off, and groups them by default', () => {
    const sql = "INSERT INTO dbo.Users (Id, Name) VALUES (1, 'Alice');\n\nINSERT INTO dbo.Users (Id, Name) VALUES (2, 'Bob');\nINSERT INTO dbo.Other (Id) VALUES (1);"
    const sep = parseInserts(sql, { mergeConsecutive: false })
    expect(sep.statements.map((s) => s.rows.length)).toEqual([1, 1, 1])
    expect(parseOk(sql).statements.map((s) => [s.tableRaw, s.rows.length])).toEqual([['dbo.Users', 2], ['dbo.Other', 1]])
  })
  it('handles commas, parens and semicolons inside strings', () => {
    const v = cell("INSERT INTO t (a) VALUES ('Keyboard, (Mechanical); x');")
    expect(v).toMatchObject({ kind: 'string', value: 'Keyboard, (Mechanical); x' })
  })
  it('handles escaped quotes', () => {
    expect(cell("INSERT INTO t (a) VALUES ('O''Brien');").value).toBe("O'Brien")
  })
  it('distinguishes NULL, \'NULL\' and empty string', () => {
    const r = parseOk("INSERT INTO t (a,b,c) VALUES (NULL,'NULL','');").statements[0].rows[0].cells
    expect(r.map((c) => c.kind)).toEqual(['null', 'string', 'string'])
    expect(r[1].value).toBe('NULL')
    expect(r[2].value).toBe('')
  })
  it('parses unicode, binary, negative and decimal numbers', () => {
    const c = parseOk("INSERT INTO t (a,b,c,d,e) VALUES (N'Ünï', 0xAB12, -2.75, 125.50, +3);").statements[0].rows[0].cells
    expect(c.map((x) => x.kind)).toEqual(['unicode', 'binary', 'number', 'number', 'number'])
    expect(c[0].value).toBe('Ünï')
    expect(c[2].value).toBe('-2.75')
  })
  it('parses quoted, schema-qualified identifiers', () => {
    const s = parseOk("INSERT INTO [MyDatabase].[dbo].[Order Details] ([Order Id], [Customer Name]) VALUES (1, 'Alice');").statements[0]
    expect(s.tableRaw).toBe('[MyDatabase].[dbo].[Order Details]')
    expect(s.columns).toEqual(['Order Id', 'Customer Name'])
  })
  it('keeps expressions verbatim', () => {
    const c = parseOk("INSERT INTO t (a,b,c) VALUES (GETDATE(), NEWID(), CAST('1' AS int) + (1));").statements[0].rows[0].cells
    expect(c.map((x) => x.kind)).toEqual(['expression', 'expression', 'expression'])
    expect(c[2].value).toBe("CAST('1' AS int) + (1)")
  })
  it('supports omitted column lists', () => {
    const s = parseOk("INSERT INTO t VALUES (1,'a'),(2,'b');").statements[0]
    expect(s.columnsRaw).toBeNull()
    expect(s.columns).toEqual(['Col 1', 'Col 2'])
    expect(serializeStatement(s)).toBe("INSERT INTO t\nVALUES\n    (1, 'a'),\n    (2, 'b');")
  })
  it('skips comments but warns', () => {
    const r = parseInserts("-- hi\nINSERT INTO t (a) /* x */ VALUES (1);")
    expect(r.errors).toEqual([])
    expect(r.warnings[0].message).toMatch(/comment/)
  })
  it('reports mismatched value counts with position', () => {
    const r = parseInserts("INSERT INTO t (a,b) VALUES\n (1,2),\n (3);")
    expect(r.errors[0].message).toMatch(/Row 2 has 1 value/)
    expect(r.errors[0].line).toBe(3)
  })
  it.each([
    ['INSERT INTO t (a) SELECT 1;', /SELECT/],
    ['INSERT INTO t DEFAULT VALUES;', /DEFAULT VALUES/],
    ['UPDATE t SET a = 1;', /Unsupported statement/],
    ["INSERT INTO t (a) VALUES ('oops);", /Unterminated string/],
    ['INSERT INTO t (a) VALUES (1,,2);', /Empty value/],
  ])('rejects unsupported/invalid syntax: %s', (sql, msg) => {
    const r = parseInserts(sql)
    expect(r.statements).toHaveLength(0)
    expect(r.errors[0].message).toMatch(msg)
  })
})

describe('serializer', () => {
  it('round-trips an unchanged statement byte-for-byte in meaning (and formatting)', () => {
    const out = serializeAll(parseOk(CUSTOMERS).statements)
    expect(out).toBe(CUSTOMERS)
    expect(parseOk(out).statements[0].rows.map((r) => r.cells.map((c) => [c.kind, c.value]))).toEqual(
      parseOk(CUSTOMERS).statements[0].rows.map((r) => r.cells.map((c) => [c.kind, c.value])),
    )
  })
  it('preserves original literal text of untouched values', () => {
    const sql = "INSERT INTO t (a,b,c)\nVALUES\n    (125.50, N'x', 0xAB);"
    expect(serializeAll(parseOk(sql).statements)).toContain("(125.50, N'x', 0xAB)")
  })
  it('escapes edited strings exactly once and never turns NULL into a string', () => {
    expect(serializeValue({ kind: 'string', value: "O'Brien" })).toBe("'O''Brien'")
    expect(serializeValue({ kind: 'unicode', value: 'x' })).toBe("N'x'")
    expect(serializeValue({ kind: 'null', value: 'NULL' })).toBe('NULL')
    expect(serializeValue({ kind: 'string', value: 'NULL' })).toBe("'NULL'")
    expect(() => serializeValue({ kind: 'number', value: '1; DROP' })).toThrow()
  })
  it('splits into several INSERTs when rowsPerInsert is set', () => {
    const out = serializeAll(parseOk(CUSTOMERS).statements, { rowsPerInsert: 2 })
    expect(out.match(/INSERT INTO/g)).toHaveLength(2)
  })
})

describe('value editing model', () => {
  const str: SqlValue = { kind: 'string', value: 'a' }
  const num: SqlValue = { kind: 'number', value: '1' }
  it('NULL typed in a cell is SQL NULL; quoted is the string', () => {
    expect(parseEditorText('NULL', str)).toEqual({ ok: true, value: { kind: 'null', value: 'NULL' } })
    expect(parseEditorText("'NULL'", num)).toEqual({ ok: true, value: { kind: 'string', value: 'NULL' } })
  })
  it('bare text keeps a string cell a string; number cells accept numbers', () => {
    expect(parseEditorText('007', str)).toMatchObject({ ok: true, value: { kind: 'string', value: '007' } })
    expect(parseEditorText('-3.5', num)).toMatchObject({ ok: true, value: { kind: 'number' } })
  })
  it('=expr creates expressions; invalid ones are rejected', () => {
    expect(parseEditorText('=GETDATE()', str)).toMatchObject({ ok: true, value: { kind: 'expression', value: 'GETDATE()' } })
    expect(parseEditorText('=GETDATE(', str).ok).toBe(false)
    expect(parseEditorText("'abc", str).ok).toBe(false)
  })
  it('editorTextFor round-trips ambiguous strings', () => {
    for (const v of ['NULL', '', "'q'", '=x', 'plain', "it's"]) {
      const orig: SqlValue = { kind: 'string', value: v }
      const r = parseEditorText(editorTextFor(orig), orig)
      expect(r.ok && r.value.value).toBe(v)
      expect(r.ok && r.value.kind).toBe('string')
    }
  })
})

describe('editor state (edit / undo / redo / reset)', () => {
  let ROW = (_i: number) => 0
  const load = () => {
    const st = useSqlEditorState()
    st.inputSql.value = CUSTOMERS
    st.parse()
    ROW = (i) => st.items.value[0].rows[i].id
    return st
  }
  it('editing one cell changes only that value', () => {
    const st = load()
    st.setCells([{ stmt: 0, rowId: ROW(1), col: 2, text: '33' }])
    expect(st.generate()).toBe(CUSTOMERS.replace('32', '33'))
    expect(st.isModified(0, st.items.value[0].rows[1].id, 2)).toBe(true)
    expect(st.isModified(0, st.items.value[0].rows[0].id, 2)).toBe(false)
  })
  it('undo, redo and reset', () => {
    const st = load()
    st.setCells([{ stmt: 0, rowId: ROW(0), col: 1, text: 'Zed' }])
    st.setCells([{ stmt: 0, rowId: ROW(2), col: 2, text: '41' }])
    st.undo()
    expect(st.generate()).toContain('NULL')
    st.redo()
    expect(st.generate()).toContain("'Zed'")
    expect(st.generate()).toContain('41')
    st.reset()
    expect(st.generate()).toBe(CUSTOMERS)
    st.undo() // reset is undoable
    expect(st.generate()).toContain("'Zed'")
  })
  it('row operations keep SQL valid', () => {
    const st = load()
    st.duplicateRows(0, [st.items.value[0].rows[0].id])
    st.deleteRows(0, [st.items.value[0].rows[1].id])
    expect(parseOk(st.generate()).statements[0].rows).toHaveLength(3)
  })
  it('bulk find & replace only touches text cells', () => {
    const st = load()
    expect(st.findReplace('o', '0', { matchCase: false, column: -1 })).toBe(2)
    expect(st.generate()).toContain("'J0hn D0e'")
  })
})

import { parseTsv, toTsv } from '../src/core/tsv'
describe('clipboard TSV', () => {
  it('parses a block and ignores the trailing newline', () => {
    expect(parseTsv('a\tb\nc\td\n')).toEqual([['a', 'b'], ['c', 'd']])
    expect(parseTsv('x')).toEqual([['x']])
    expect(parseTsv('a\t\tc')).toEqual([['a', '', 'c']])
  })
  it('round-trips tabs, newlines and quotes', () => {
    const rows = [['he said "hi"', 'line1\nline2', 'a\tb'], ['', 'NULL', "it's"]]
    expect(parseTsv(toTsv(rows))).toEqual(rows)
  })
})

describe('SSMS Generate Scripts format', () => {
  const row = (t: string, id: string, ts: string) =>
    `INSERT [dbo].[${t}] ([Id], [Name], [Amount], [Created]) VALUES (N'${id}', N'XX', CAST(1009640.00 AS Numeric(28, 2)), CAST(N'${ts}' AS DateTime))`
  const SSMS = [row('A', '1', '2025-12-31T00:00:00.000'), row('A', '2', '2025-12-31T00:00:00.000'), '', row('B', '9', '2026-01-01T00:00:00.000'), row('A', '3', '2025-12-31T00:00:00.000')].join('\n')

  it('parses statements without semicolons or INTO and detects the style', () => {
    const r = parseInserts(SSMS)
    expect(r.errors).toEqual([])
    expect(r.sourceStyle).toBe('ssms')
  })
  it('groups same-table INSERTs into one tab (even when not adjacent)', () => {
    const r = parseOk(SSMS)
    expect(r.statements.map((s) => [s.tableRaw, s.rows.length])).toEqual([['[dbo].[A]', 3], ['[dbo].[B]', 1]])
    expect(parseInserts(SSMS, { mergeConsecutive: false }).statements).toHaveLength(4)
  })
  it('regenerates the SSMS style exactly (one line per row, no semicolon)', () => {
    const oneTable = [row('A', '1', '2025-12-31T00:00:00.000'), row('A', '2', '2025-12-31T00:00:00.000')].join('\n')
    expect(serializeAll(parseOk(oneTable).statements, { style: 'ssms' })).toBe(oneTable)
    expect(serializeAll(parseOk(oneTable).statements, { style: 'ssms', goSeparator: true })).toContain('\nGO\n')
  })
  it('accepts GO separators', () => {
    const r = parseOk(row('A', '1', '2025-12-31T00:00:00.000') + '\nGO\n' + row('A', '2', '2025-12-31T00:00:00.000') + '\nGO')
    expect(r.sawGo).toBe(true)
    expect(r.statements[0].rows).toHaveLength(2)
  })
  it('edits the inside of CAST(literal AS type) and keeps the wrapper', () => {
    const [date, , amount] = [3, 0, 2].map((i) => i) && [parseOk(row('A', '1', '2025-12-31T00:00:00.000')).statements[0].rows[0].cells[3], null, parseOk(row('A', '1', '2025-12-31T00:00:00.000')).statements[0].rows[0].cells[2]]
    expect(editorTextFor(date!)).toBe('2025-12-31T00:00:00.000')
    const d = parseEditorText('2026-02-01T00:00:00.000', date!)
    expect(d.ok && serializeValue(d.value)).toBe("CAST(N'2026-02-01T00:00:00.000' AS DateTime)")
    const a = parseEditorText('250.5', amount!)
    expect(a.ok && serializeValue(a.value)).toBe('CAST(250.5 AS Numeric(28, 2))')
    expect(parseEditorText('abc', amount!).ok).toBe(false)
    const e = parseEditorText('=GETDATE()', date!)
    expect(e.ok && e.value.value).toBe('GETDATE()')
  })
})

import { parseWithDialect } from '../src/core/parser'
import { quoteString } from '../src/core/serializer'
import type { Dialect } from '../src/core/types'

const parseD = (sql: string, d: Dialect) => {
  const r = parseInserts(sql, { dialect: d })
  expect(r.errors).toEqual([])
  return r
}

describe('PostgreSQL', () => {
  it('parses quoted identifiers, ::casts, arrays and dollar-quoted strings', () => {
    const r = parseD(`INSERT INTO "public"."Users" ("Id", "Tags", "Bio", "Born") VALUES (1, ARRAY['a','b'], $$it's, ok$$, '2020-01-01'::date);`, 'postgres')
    const s = r.statements[0]
    expect(s.columns).toEqual(['Id', 'Tags', 'Bio', 'Born'])
    expect(s.rows[0].cells.map((c) => c.kind)).toEqual(['number', 'expression', 'string', 'expression'])
    expect(s.rows[0].cells[2].value).toBe("it's, ok")
  })
  it('reads E\'..\' backslash escapes and writes backslashes safely', () => {
    const c = parseD("INSERT INTO t (a) VALUES (E'line1\\nline2 \\\\ it''s');", 'postgres').statements[0].rows[0].cells[0]
    expect(c.value).toBe("line1\nline2 \\ it's")
    expect(quoteString('C:\\temp', 'postgres')).toBe("E'C:\\\\temp'")
    expect(quoteString("it's", 'postgres')).toBe("'it''s'")
  })
  it('does not treat N\'..\' or 0x.. specially and rejects ON CONFLICT / RETURNING', () => {
    expect(parseD("INSERT INTO t (a) VALUES (0xAB);", 'postgres').statements[0].rows[0].cells[0].kind).toBe('expression')
    const r = parseInserts("INSERT INTO t (a) VALUES (1) ON CONFLICT DO NOTHING;", { dialect: 'postgres' })
    expect(r.errors[0].message).toMatch(/ON CONFLICT/)
  })
  it('round-trips unchanged and ignores the SSMS style', () => {
    const sql = `INSERT INTO "public"."t"\n    ("a", "b")\nVALUES\n    (1, E'x\\ny'),\n    (2, $$z$$);`
    const st = parseD(sql, 'postgres').statements
    expect(serializeAll(st)).toBe(sql)
    expect(serializeAll(st, { style: 'ssms' })).toBe(sql)
  })
  it('edit rules: backslash text is stored and written as E\'..\'', () => {
    const prev: SqlValue = { kind: 'string', value: 'a' }
    const r = parseEditorText('C:\\temp\\x', prev, 'postgres')
    expect(r.ok && serializeValue(r.value, 'postgres')).toBe("E'C:\\\\temp\\\\x'")
    expect(parseEditorText('0xAB', { kind: 'number', value: '1' }, 'postgres')).toMatchObject({ ok: true, value: { kind: 'string' } })
  })
})

describe('MySQL', () => {
  it('parses backtick identifiers, backslash escapes and double-quoted strings', () => {
    const r = parseD("INSERT INTO `shop`.`order items` (`id`, `note`, `tag`) VALUES (1, 'it\\'s a \\\\ test\\n', \"dq \"\"x\"\"\");", 'mysql')
    const s = r.statements[0]
    expect(s.tableRaw).toBe('`shop`.`order items`')
    expect(s.columns).toEqual(['id', 'note', 'tag'])
    expect(s.rows[0].cells[1].value).toBe("it's a \\ test\n")
    expect(s.rows[0].cells[2].value).toBe('dq "x"')
  })
  it('handles # and -- comments, VALUE, hex and unsupported modifiers', () => {
    const r = parseD("# c\n-- c2\nINSERT INTO t (a, b) VALUE (0xAB, X'4D');", 'mysql')
    expect(r.warnings[0].message).toMatch(/2 SQL comment/)
    expect(r.statements[0].rows[0].cells.map((c) => c.kind)).toEqual(['binary', 'expression'])
    expect(parseInserts('INSERT IGNORE INTO t (a) VALUES (1);', { dialect: 'mysql' }).errors[0].message).toMatch(/IGNORE/)
    expect(parseInserts('INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2;', { dialect: 'mysql' }).errors[0].message).toMatch(/ON DUPLICATE/)
  })
  it('writes edited strings with doubled backslashes and quotes, and round-trips', () => {
    expect(quoteString("a\\b'c", 'mysql')).toBe("'a\\\\b''c'")
    const sql = "INSERT INTO `t`\n    (`a`)\nVALUES\n    ('x\\'y'),\n    (N'z');"
    expect(serializeAll(parseD(sql, 'mysql').statements)).toBe(sql)
    const r = parseEditorText("it's\\ok", { kind: 'string', value: '' }, 'mysql')
    const out = r.ok ? serializeValue(r.value, 'mysql') : ''
    expect(parseD(`INSERT INTO t (a) VALUES (${out});`, 'mysql').statements[0].rows[0].cells[0].value).toBe("it's\\ok")
  })
})

describe('dialect auto-detection', () => {
  it('picks the dialect from the syntax', () => {
    expect(parseWithDialect('INSERT INTO `t` (`a`) VALUES (1);', 'auto').dialect).toBe('mysql')
    expect(parseWithDialect('INSERT INTO [dbo].[t] ([a]) VALUES (N\'x\')', 'auto').dialect).toBe('tsql')
    expect(parseWithDialect("INSERT INTO t (a) VALUES (E'x\\n');", 'auto').dialect).toBe('postgres')
    expect(parseWithDialect("INSERT INTO t (a) VALUES ('2020-01-01'::date);", 'auto').dialect).toBe('postgres')
  })
  it('falls back to SQL Server with a warning for plain SQL, and honours an explicit choice', () => {
    const r = parseWithDialect("INSERT INTO t (a) VALUES (1);", 'auto')
    expect(r.dialect).toBe('tsql')
    expect(r.warnings.some((w) => /assumed/.test(w.message))).toBe(true)
    expect(parseWithDialect("INSERT INTO t (a) VALUES ('a\\\\b');", 'mysql').statements[0].rows[0].cells[0].value).toBe('a\\b')
  })
  it('reports errors from the best attempt when nothing parses', () => {
    expect(parseWithDialect("INSERT INTO t (a) VALUES (1,,2);", 'auto').errors[0].message).toMatch(/Empty value/)
  })
})

import { Layout } from '../src/grid/layout'
import { navigate, type Sel } from '../src/grid/navigation'

describe('grid layout', () => {
  const L = new Layout([100, 50, 200, 80], 26, 30, 56)
  it('finds columns and visible ranges', () => {
    expect([0, 99, 100, 149, 150, 349, 350, 429].map((x) => L.colAt(x))).toEqual([0, 0, 1, 1, 2, 2, 3, 3])
    expect(L.colAt(-1)).toBe(-1)
    expect(L.colAt(430)).toBe(-1)
    expect(L.visibleCols(0, 56 + 150)).toEqual([0, 1])
    expect(L.visibleCols(0, 56 + 160)).toEqual([0, 2]) // column 2 is partly visible
    expect(L.visibleCols(120, 56 + 200)).toEqual([1, 2])
    expect(L.visibleRows(0, 30 + 26 * 4, 100)).toEqual([0, 3])
    expect(L.visibleRows(52, 30 + 26 * 4, 100)).toEqual([2, 5])
    expect(L.visibleRows(0, 300, 0)).toEqual([0, -1])
  })
  it('reveals a cell with the smallest possible scroll', () => {
    // viewport shows data x 0..200 and rows 0..3 (4 rows)
    const v = [56 + 200, 30 + 26 * 4] as const
    expect(L.reveal(0, 1, 0, 0, ...v)).toEqual({ left: 0, top: 0 }) // already visible
    expect(L.reveal(0, 2, 0, 0, ...v)).toEqual({ left: 150, top: 0 }) // wider than view: align left edge
    expect(L.reveal(3, 0, 0, 0, ...v)).toEqual({ left: 0, top: 0 }) // last fully visible row
    expect(L.reveal(4, 0, 0, 0, ...v)).toEqual({ left: 0, top: 26 }) // one row down = scroll ONE row
    expect(L.reveal(0, 0, 150, 78, ...v)).toEqual({ left: 0, top: 0 })
  })
})

describe('grid navigation', () => {
  const d = { rows: 5, cols: 3, page: 2 }
  const at = (r: number, c: number): Sel => ({ active: { r, c }, anchor: { r, c } })
  const k = (shift = false, ctrl = false) => ({ shift, ctrl })
  it('moves with arrows and clamps at the edges', () => {
    expect(navigate(at(1, 1), 'ArrowDown', k(), d)!.active).toEqual({ r: 2, c: 1 })
    expect(navigate(at(0, 0), 'ArrowUp', k(), d)!.active).toEqual({ r: 0, c: 0 })
    expect(navigate(at(4, 2), 'ArrowRight', k(), d)!.active).toEqual({ r: 4, c: 2 })
  })
  it('Tab walks across the row, wraps to the next row, Shift+Tab goes back', () => {
    expect(navigate(at(0, 2), 'Tab', k(), d)!.active).toEqual({ r: 1, c: 0 })
    expect(navigate(at(1, 0), 'Tab', k(true), d)!.active).toEqual({ r: 0, c: 2 })
    expect(navigate(at(4, 2), 'Tab', k(), d)!.active).toEqual({ r: 4, c: 2 })
  })
  it('Enter goes down, Shift+Enter up; Shift+arrows extend and keep the anchor', () => {
    expect(navigate(at(1, 1), 'Enter', k(), d)!.active).toEqual({ r: 2, c: 1 })
    expect(navigate(at(1, 1), 'Enter', k(true), d)!.active).toEqual({ r: 0, c: 1 })
    const s = navigate(navigate(at(1, 1), 'ArrowDown', k(true), d)!, 'ArrowRight', k(true), d)!
    expect(s.anchor).toEqual({ r: 1, c: 1 })
    expect(s.active).toEqual({ r: 2, c: 2 })
  })
  it('Ctrl/Home/End/Page keys jump, other keys are ignored', () => {
    expect(navigate(at(2, 1), 'ArrowDown', k(false, true), d)!.active).toEqual({ r: 4, c: 1 })
    expect(navigate(at(2, 1), 'Home', k(false, true), d)!.active).toEqual({ r: 0, c: 0 })
    expect(navigate(at(2, 1), 'End', k(), d)!.active).toEqual({ r: 2, c: 2 })
    expect(navigate(at(0, 0), 'PageDown', k(), d)!.active).toEqual({ r: 2, c: 0 })
    expect(navigate(at(0, 0), 'a', k(), d)).toBeNull()
  })
})
