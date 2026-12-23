import chromium from '@sparticuz/chromium'
import puppeteer from 'puppeteer-core'
const browser = await puppeteer.launch({ args: [...chromium.args, '--no-sandbox'], executablePath: await chromium.executablePath(), headless: 'shell', defaultViewport: { width: 1500, height: 900 } })
const page = await browser.newPage()
page.on('pageerror', (e) => console.log('PAGE ERROR:', e.message))
page.on('console', (m) => m.type() === 'error' && console.log('console.error:', m.text()))
page.on('dialog', (d) => d.accept())
await page.goto('http://localhost:4173/')
await (await page.$('input[type=file]')).uploadFile(process.argv[2])
await page.waitForFunction(() => { const b = document.querySelector('button.btn-primary'); return b && !b.disabled }, { timeout: 120000 })
await page.click('button.btn-primary')
await page.waitForFunction(() => Number(document.querySelector('[role=grid]')?.dataset.rows) > 0, { timeout: 280000, polling: 200 })
const grid = await page.$('[role=grid]'); const box = await grid.boundingBox()
const info = (k) => page.$eval('[role=grid]', (e, k) => e.dataset[k], k)
const chord = async (mod, key) => { await page.keyboard.down(mod); await page.keyboard.press(key); await page.keyboard.up(mod) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const outText = async () => { await sleep(350); return page.$eval('.cm-content', (e) => e.textContent) }
const copyText = () => page.evaluate(() => { const dt = new DataTransfer(); document.querySelector('[role=grid]').dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true })); return dt.getData('text/plain') })
const pasteText = (text) => page.evaluate((text) => { const dt = new DataTransfer(); dt.setData('text/plain', text); document.querySelector('[role=grid]').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })) }, text)
const status = () => page.$eval('[role=status]', (e) => e.textContent.trim())
const ok = (name, cond) => console.log(cond ? 'PASS' : 'FAIL', name)

// --- select a 3x2 block and copy
await page.mouse.click(box.x + 56 + 20, box.y + 30 + 13 + 26 * 2) // row 2, col 0
await page.keyboard.down('Shift'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowRight'); await page.keyboard.up('Shift')
const tsv = await copyText()
console.log('copied TSV:', JSON.stringify(tsv))
ok('copy gives 3 rows x 2 columns', tsv.split('\n').length === 3 && tsv.split('\n')[0].split('\t').length === 2)
// --- paste it two rows lower, one column right, then undo
await page.keyboard.press('Escape'); await page.mouse.click(box.x + 56 + 20, box.y + 30 + 13 + 26 * 8)
await pasteText('A1\tB1\nA2\tB2')
let out = await outText()
ok("paste applied (A1 / A2 in output, status 'Edited')", out.includes("N'A1'") && (await status()) === 'Edited')
await chord('Control', 'z')
out = await outText()
ok('Ctrl+Z undoes the whole paste in one step', !out.includes("N'A1'") && (await status()) === 'Parsed, no edits')
await chord('Control', 'y')
ok('Ctrl+Y redoes it', (await outText()).includes("N'A1'"))
await chord('Control', 'z')
// --- single value onto a block fills the block
await page.mouse.click(box.x + 56 + 20, box.y + 30 + 13)
await page.keyboard.down('Shift'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await page.keyboard.up('Shift')
await pasteText('FILL')
ok('one value pasted onto 3 cells fills all 3', ((await outText()).match(/N'FILL'/g) || []).length === 3)
await chord('Control', 'z')
// --- Escape cancels, F2 edits in place keeping text
await page.mouse.click(box.x + 56 + 20, box.y + 30 + 13)
await page.keyboard.type('zzz'); await page.keyboard.press('Escape')
ok('Escape cancels an edit', (await status()) === 'Parsed, no edits')
await page.keyboard.press('F2'); await page.keyboard.type('X'); await page.keyboard.press('Enter')
ok("F2 appends to the existing text (ROW0_C0X)", (await outText()).includes("N'ROW0_C0X'"))
await chord('Control', 'z')
// --- column select + Delete (10,000 cells) and undo, timed
await page.mouse.click(box.x + 56 + 40, box.y + 15) // column 0 header
console.log('column selected, selection rows:', await page.$eval('[role=grid]', (e) => e.dataset.rows))
let t = Date.now(); await page.keyboard.press('Delete'); await page.waitForFunction(() => document.querySelector('[role=status]').textContent.includes('Edited')); console.log('Delete on a 10,000-cell column:', Date.now() - t, 'ms')
ok('column cleared to NULL in output', (await outText()).includes('VALUES (NULL,'))
t = Date.now(); await chord('Control', 'z'); await page.waitForFunction(() => document.querySelector('[role=status]').textContent.includes('no edits')); console.log('undo of that:', Date.now() - t, 'ms')
// --- sort descending by column 1 (click the arrow area twice), check first row value
await page.keyboard.press('Escape')
const w0 = 122, w1 = 122
const sortX = box.x + 56 + w0 + w1 - 10
t = Date.now(); await page.mouse.click(sortX, box.y + 15); await sleep(50); await page.mouse.click(sortX, box.y + 15)
await page.waitForFunction(() => document.querySelector('[role=grid]').dataset.active !== undefined)
await chord('Control', 'Home'); await page.keyboard.press('ArrowRight')
const firstVal = await copyText()
console.log('sort desc on 10,000 rows (2 clicks):', Date.now() - t, 'ms; first row col 1 =', JSON.stringify(firstVal))
ok('descending sort puts the largest first', firstVal === '1009999.00')
await page.mouse.click(sortX, box.y + 15) // third click: sort off
// --- search
const search = await page.$('input[aria-label="Search cells"]')
t = Date.now(); await search.type('ROW9999_C0'); await page.waitForFunction(() => document.querySelector('[role=grid]').dataset.rows === '1'); console.log('search over 890,000 cells:', Date.now() - t, 'ms (includes 150 ms debounce and typing)')
await search.click(); await chord('Control', 'a'); await page.keyboard.press('Backspace')
await page.waitForFunction(() => document.querySelector('[role=grid]').dataset.rows === '10000')
// --- row operations
const clickBtn = (label) => page.evaluate((label) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === label).click(), label)
await clickBtn('Add row'); await page.waitForFunction(() => document.querySelector('[role=grid]').dataset.rows === '10001')
ok('Add row -> 10,001 rows', true)
await page.evaluate(() => document.querySelector('[role=grid]').focus()); await chord('Control', 'z'); await page.waitForFunction(() => document.querySelector('[role=grid]').dataset.rows === '10000')
ok('undo of Add row -> 10,000', true)
// --- full SQL for all rows via Copy SQL (sync generation cost)
const gen = await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Copy SQL')); const t0 = performance.now(); b.click(); return performance.now() - t0 })
console.log('Copy SQL (builds the complete 35 MB output, sync part):', Math.round(gen), 'ms')
console.log('preview banner:', await page.evaluate(() => [...document.querySelectorAll('div')].find((d) => d.textContent.startsWith('Preview of the first'))?.textContent.slice(0, 120)))
// --- visuals: edit a few cells, shift-select a block, screenshot dark then light
await page.mouse.click(box.x + 56 + 20, box.y + 30 + 13)
await chord('Control', 'Home')
await page.keyboard.type('Edited!'); await page.keyboard.press('Tab'); await page.keyboard.type('250.5'); await page.keyboard.press('Tab'); await page.keyboard.type('2026-01-31T10:00:00.000'); await page.keyboard.press('Enter')
await page.mouse.click(box.x + 56 + 20, box.y + 30 + 13 + 26 * 3)
await page.keyboard.down('Shift'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight'); await page.keyboard.up('Shift')
await sleep(200); await page.screenshot({ path: '/tmp/shot_dark.png' })
await clickBtn('Light theme'); await sleep(300); await page.screenshot({ path: '/tmp/shot_light.png' })
await browser.close()
