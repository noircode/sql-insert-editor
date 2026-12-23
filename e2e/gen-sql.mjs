import fs from 'fs'
const [rows, cols, out] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]]
const names = Array.from({ length: cols }, (_, i) => `[Col_${i}_Name]`).join(', ')
const lines = []
for (let r = 0; r < rows; r++) {
  const vals = Array.from({ length: cols }, (_, c) => c % 4 === 0 ? `N'ROW${r}_C${c}'` : c % 4 === 1 ? `CAST(${1000000 + r}.00 AS Numeric(28, 2))` : c % 4 === 2 ? `CAST(N'2025-12-31T00:00:00.000' AS DateTime)` : (r % 7 === 0 ? 'NULL' : String(r)))
  lines.push(`INSERT [dbo].[BigTable] (${names}) VALUES (${vals.join(', ')})`)
}
fs.writeFileSync(out, lines.join('\n'))
console.log(out, (fs.statSync(out).size / 1048576).toFixed(1), 'MB')
