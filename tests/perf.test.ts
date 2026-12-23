import { describe, it, expect } from 'vitest'
import { parseInserts } from '../src/core/parser'
import { serializeAll } from '../src/core/serializer'
import { useSqlEditorState } from '../src/composables/useSqlEditorState'

/** Builds SSMS-style SQL like a real wide table: `cols` columns, `rows` INSERTs. */
function makeSql(rows: number, cols: number) {
  const names = Array.from({ length: cols }, (_, i) => `[Column_Name_${i}]`).join(', ')
  const out: string[] = []
  for (let r = 0; r < rows; r++) {
    const vals = Array.from({ length: cols }, (_, c) => (c % 3 === 0 ? `N'XXXX${r}'` : c % 3 === 1 ? `CAST(${1000000 + r}.00 AS Numeric(28, 2))` : `CAST(N'2025-12-31T00:00:00.000' AS DateTime)`))
    out.push(`INSERT [dbo].[T] (${names}) VALUES (${vals.join(', ')})`)
  }
  return out.join('\n')
}
const time = <T>(f: () => T): [T, number] => { const t = performance.now(); const r = f(); return [r, performance.now() - t] }

describe('performance guard (pure logic, no DOM)', () => {
  for (const [rows, cols] of [[100, 90], [5000, 50]] as const) {
    it(`${rows} rows x ${cols} cols: parse, edit, regenerate`, () => {
      const sql = makeSql(rows, cols)
      const [r, tParse] = time(() => parseInserts(sql))
      expect(r.errors).toEqual([])
      const [, tGen] = time(() => serializeAll(r.statements, { style: 'ssms' }))
      const st = useSqlEditorState()
      st.inputSql.value = sql
      st.parse()
      const id = st.items.value[0].rows[rows - 1].id
      const [, tEdit] = time(() => st.setCells([{ stmt: 0, rowId: id, col: 3, text: 'edited' }], true))
      console.log(`${rows}x${cols} (${(sql.length / 1024).toFixed(0)} KB): parse ${tParse.toFixed(1)} ms, generate ${tGen.toFixed(1)} ms, one edit ${tEdit.toFixed(2)} ms`)
      expect(tParse).toBeLessThan(3000)
      expect(tGen).toBeLessThan(1500)
      expect(tEdit).toBeLessThan(200)
    })
  }
})
