# Browser checks (optional)

Real-browser tests for the canvas grid: keyboard navigation, scrolling, typing, Tab, copy/paste, undo, sort, search,
and speed on 10,000 rows x 89 columns. They are not part of `npm test`.

```bash
npm i --no-save puppeteer-core @sparticuz/chromium
npm run build && npx vite preview --port 4173 &
node e2e/gen-sql.mjs 10000 89 /tmp/big.sql     # rows, columns, output file
node e2e/keyboard-and-speed.mjs /tmp/big.sql
node e2e/clipboard-undo-sort-search.mjs /tmp/big.sql
```
