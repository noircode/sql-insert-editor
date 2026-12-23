import chromium from '@sparticuz/chromium'
import puppeteer from 'puppeteer-core'
const file = process.argv[2]
const browser = await puppeteer.launch({ args: [...chromium.args, '--no-sandbox'], executablePath: await chromium.executablePath(), headless: 'shell', defaultViewport: { width: 1500, height: 900 } })
const page = await browser.newPage()
page.on('pageerror', (e) => console.log('PAGE ERROR:', e.message))
page.on('console', (m) => m.type() === 'error' && console.log('console.error:', m.text()))
page.on('dialog', (d) => d.accept())
await page.goto('http://localhost:4173/')
await (await page.$('input[type=file]')).uploadFile(file)
await page.waitForFunction(() => { const b = document.querySelector('button.btn-primary'); return b && !b.disabled }, { timeout: 120000 })
let t = Date.now()
await page.click('button.btn-primary')
await page.waitForFunction(() => Number(document.querySelector('[role=grid]')?.dataset.rows) > 0, { timeout: 280000, polling: 200 })
console.log('PARSE+RENDER', Date.now() - t, 'ms; rows =', await page.$eval('[role=grid]', (e) => e.dataset.rows))
const grid = await page.$('[role=grid]')
const box = await grid.boundingBox()
const chord = async (mod, key) => { await page.keyboard.down(mod); await page.keyboard.press(key); await page.keyboard.up(mod) }
const active = () => page.$eval('[role=grid]', (e) => e.dataset.active)
const scrolls = () => page.evaluate(() => { const s = document.querySelector('[role=grid] > div'); return { left: s.scrollLeft, top: s.scrollTop } })
// click the first data cell
await page.mouse.click(box.x + 56 + 20, box.y + 30 + 13)
console.log('after click        active =', await active())
for (let i = 0; i < 40; i++) await page.keyboard.press('ArrowDown')
console.log('40x ArrowDown      active =', await active(), 'scroll =', JSON.stringify(await scrolls()), '(expected top = (41*26) - dataH, one row per press)')
for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowRight')
console.log('12x ArrowRight     active =', await active(), 'scroll =', JSON.stringify(await scrolls()))
for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowUp')
console.log('3x ArrowUp         active =', await active(), 'scroll =', JSON.stringify(await scrolls()), '(selection moves, grid must not scroll)')
await page.keyboard.press('Home'); await page.keyboard.press('ArrowUp'); await page.keyboard.press('Home')
// wheel far away, then arrow: must come back to the selection and move ONE cell
const before = await active()
await page.mouse.move(box.x + 400, box.y + 200)
await page.mouse.wheel({ deltaY: 6000 })
await new Promise((r) => setTimeout(r, 300))
console.log('wheel-scrolled to', JSON.stringify(await scrolls()), 'active still =', await active(), '(was', before + ')')
await page.keyboard.press('ArrowDown')
console.log('ArrowDown after wheel active =', await active(), 'scroll =', JSON.stringify(await scrolls()))
// typing + Tab
await page.keyboard.press('Home'); await chord('Control', 'Home')
console.log('Ctrl+Home          active =', await active(), 'scroll =', JSON.stringify(await scrolls()))
await page.keyboard.type('hello')
await page.keyboard.press('Tab')
await page.keyboard.type('77')
await page.keyboard.press('Tab')
await page.keyboard.press('Enter')
console.log('typed hello,Tab,77,Tab,Enter -> active =', await active())
await new Promise((r) => setTimeout(r, 400))
const out = await page.$eval('.cm-content', (e) => e.textContent.slice(0, 20000))
console.log('output contains N\'hello\':', out.includes("N'hello'"), '| CAST(77 AS Numeric(28, 2)):', out.includes('CAST(77 AS Numeric(28, 2))'), '| status:', await page.$eval('[role=status]', (e) => e.textContent.trim()))
console.log('edited label:', await page.$eval('header span.text-mute', (e) => e.textContent).catch(() => ''))
await chord('Control', 'End')
console.log('Ctrl+End           active =', await active(), 'scroll =', JSON.stringify(await scrolls()))
await chord('Control', 'Home')
// per-key cost: 300 ArrowDown, one frame each
const perKey = await page.evaluate(async () => {
  const g = document.querySelector('[role=grid]'); const t0 = performance.now(); const times = []
  for (let i = 0; i < 300; i++) { const a = performance.now(); g.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })); const b = performance.now(); await new Promise((r) => requestAnimationFrame(r)); times.push([b - a, performance.now() - a]) }
  const h = times.map((x) => x[0]), f = times.map((x) => x[1])
  return { handlerAvgMs: +(h.reduce((x, y) => x + y) / h.length).toFixed(2), handlerMaxMs: +Math.max(...h).toFixed(2), frameAvgMs: +(f.reduce((x, y) => x + y) / f.length).toFixed(2), frameMaxMs: +Math.max(...f).toFixed(1) }
})
console.log('300 ArrowDown (handler + next frame):', JSON.stringify(perKey))
// scrolling speed
const scrollCost = await page.evaluate(async () => {
  const s = document.querySelector('[role=grid] > div'); const ts = []
  for (let i = 0; i < 200; i++) { const a = performance.now(); s.scrollTop += 700; s.scrollLeft = (i * 97) % 5000; await new Promise((r) => requestAnimationFrame(r)); ts.push(performance.now() - a) }
  return { avgMs: +(ts.reduce((x, y) => x + y) / ts.length).toFixed(2), maxMs: +Math.max(...ts).toFixed(1) }
})
console.log('200 big scroll jumps, frame time:', JSON.stringify(scrollCost))
await page.screenshot({ path: '/tmp/shot2.png' })
const mem = await page.evaluate(() => performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : -1)
console.log('JS heap MB:', mem)
await browser.close()
