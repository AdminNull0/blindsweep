// Rendered QA of the deployed site: Desktop 1440x900 + Mobile 390x844, overflow check, console errors, full-page shots.
//   node submissions/zama-s5-gaming/app/web/scripts/qa.mjs <url> <outDir>
import { createRequire } from 'node:module'
import path from 'node:path'
import { mkdirSync } from 'node:fs'
const require = createRequire(path.resolve('package.json'))
const { chromium } = require('playwright')
const [url, outDir = '.logs/browser'] = process.argv.slice(2)
mkdirSync(outDir, { recursive: true })
const browser = await chromium.launch()
const results = []
for (const [name, viewport] of [['desktop', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
  const page = await browser.newPage({ viewport })
  const errors = []
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto(url, { waitUntil: 'networkidle', timeout: 90000 })
  await page.waitForTimeout(6000) // leaderboard read from Sepolia
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  const lb = await page.locator('#lb-body').innerText()
  await page.screenshot({ path: path.join(outDir, `blindsweep-${name}.png`) })
  await page.screenshot({ path: path.join(outDir, `blindsweep-${name}-full.png`), fullPage: true })
  results.push({ name, overflow, errors, leaderboard: lb.slice(0, 300) })
  await page.close()
}
await browser.close()
console.log(JSON.stringify(results, null, 2))
