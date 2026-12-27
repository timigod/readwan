// Render tools/covers.html to art/covers/*.jpg. Run: npm run covers
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright'

const root = new URL('..', import.meta.url)
mkdirSync(new URL('art/covers/', root), { recursive: true })
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1700, height: 1400 }, deviceScaleFactor: 1.25 })
await page.goto(new URL('tools/covers.html', root).href)
await page.evaluate(() => document.fonts.ready)
for (const cover of await page.locator('.c').all()) {
  const id = await cover.getAttribute('id')
  await cover.screenshot({ path: new URL(`art/covers/${id}.jpg`, root).pathname, type: 'jpeg', quality: 84 })
}
await browser.close()
