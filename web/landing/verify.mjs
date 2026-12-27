#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { execFileSync } from 'node:child_process'

const root = import.meta.dirname
const require = createRequire(import.meta.url)
let playwright
try {
  playwright = require(require.resolve('playwright', { paths: [root, join(root, '../design-system')] }))
} catch {
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim()
  playwright = require(join(common, '../web/design-system/node_modules/playwright'))
}

// Use the repository's own list so the public copy checks stay in step with the commit hook.
const policy = readFileSync(join(root, '../../.githooks/commit-msg'), 'utf8')
const names = policy.match(/:\.\*\(([^)]+)\)/)[1].replaceAll('[[:space:]]', '\\s')
const trailers = policy.match(/'\(([^)]+)\)\[\[:space:\]\]/)[1]
const banned = new RegExp('\\u2014|generated (with|by)|' + trailers + '|' + names, 'i')
const types = { html: 'text/html', css: 'text/css', js: 'text/javascript', jpg: 'image/jpeg', webp: 'image/webp', png: 'image/png', svg: 'image/svg+xml', woff2: 'font/woff2' }
const server = createServer((request, response) => {
  try {
    let path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
    if (path.includes('..') || path.includes('\\')) throw new Error()
    if (path.endsWith('/')) path += 'index.html'
    const file = readFileSync(join(root, path))
    response.writeHead(200, { 'Content-Type': types[extname(path).slice(1)] }).end(file)
  } catch { response.writeHead(404).end() }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const url = 'http://127.0.0.1:' + server.address().port + '/'
const themes = ['paper', 'warm', 'sepia', 'oled-dark']
const problems = []

async function inspect() {
  const errors = []
  await Promise.all([...document.fonts].map(async font => {
    await font.load()
    if (font.status !== 'loaded') errors.push('Missing font ' + font.family)
  }))
  await document.fonts.ready
  for (const family of ['Newsreader', 'Inter', 'Literata', 'Atkinson Hyperlegible']) {
    if (![...document.fonts].some(font => font.family.replaceAll('"', '') === family)) errors.push('Missing face ' + family)
  }
  for (const img of document.images) {
    await img.decode()
    if (!img.complete || !img.naturalWidth) errors.push('Broken image ' + img.src)
  }
  if (document.documentElement.scrollWidth > innerWidth) errors.push('Horizontal overflow')
  const rgb = value => value.match(/[\d.]+/g).map(Number)
  const mix = (fg, bg, alpha) => bg.map((v, i) => v + (fg[i] - v) * alpha)
  const light = color => {
    const [r, g, b] = color.map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
    return .2126 * r + .7152 * g + .0722 * b
  }
  let minimum = 21
  const copy = [document.title, document.body.innerText, document.querySelector('meta[name=description]')?.content]
  for (const el of document.body.querySelectorAll('*')) {
    for (const key of ['aria-label', 'alt', 'title', 'placeholder']) copy.push(el.getAttribute(key))
    const rect = el.getBoundingClientRect()
    if (!rect.width || !rect.height || getComputedStyle(el).visibility === 'hidden' || el.closest('.sr')) continue
    if (innerWidth <= 768 && el.matches('button, a, input, select') && (rect.width < 44 || rect.height < 44)) {
      errors.push('Small target ' + el.outerHTML.slice(0, 90))
    }
    if (![...el.childNodes].some(node => node.nodeType === 3 && node.textContent.trim())) continue
    const chain = []
    for (let node = el; node; node = node.parentElement) chain.unshift(getComputedStyle(node))
    let bg = [255, 255, 255]
    let opacity = 1
    for (const style of chain) {
      opacity *= Number(style.opacity)
      const color = rgb(style.backgroundColor)
      bg = mix(color, bg, color[3] ?? 1)
      // Darkest grain speck and lightest cloth thread in the bundled textures.
      if (style.backgroundImage.includes('grain.png')) bg = mix([82, 66, 42], bg, 10 / 255)
      if (style.backgroundImage.includes('repeating-linear-gradient')) bg = mix([255, 255, 255], bg, .045)
    }
    const ink = rgb(getComputedStyle(el).color)
    const a = light(mix(ink, bg, opacity * (ink[3] ?? 1)))
    const b = light(bg)
    const contrast = (Math.max(a, b) + .05) / (Math.min(a, b) + .05)
    if (!(contrast >= 7)) errors.push(contrast.toFixed(2) + ': ' + el.innerText.slice(0, 60))
    minimum = Math.min(minimum, contrast)
  }
  return { errors, minimum, copy: copy.join('\n') }
}

try {
  for (const engine of ['chromium', 'webkit']) {
    const browser = await playwright[engine].launch()
    try {
      for (const [width, height] of [[390, 844], [768, 1024], [1440, 900]]) {
        const page = await browser.newPage({ viewport: { width, height }, hasTouch: width <= 768, reducedMotion: 'reduce' })
        page.setDefaultTimeout(6000)
        let where = engine + ' ' + width
        const fail = message => problems.push(where + ' ' + message)
        page.on('console', msg => { if (msg.type() === 'error') fail(msg.text()) })
        page.on('pageerror', err => fail(err.message))
        page.on('response', r => { if (!r.ok()) fail(r.status() + ' ' + r.url()) })
        page.on('requestfailed', req => fail('failed ' + req.url()))
        const audit = async () => {
          const { errors, minimum, copy } = await page.evaluate(inspect)
          errors.forEach(fail)
          if (banned.test(copy)) fail('Forbidden copy ' + copy.match(banned)[0])
          return minimum
        }
        await page.goto(url)
        for (const theme of themes) {
          where = [engine, width + 'x' + height, theme].join(' ')
          await page.locator('.swatches [data-theme="' + theme + '"]').click()
          assert.equal(await page.locator('html').getAttribute('data-theme'), theme)
          assert.equal(await page.locator('[aria-pressed=true]').getAttribute('data-theme'), theme)
          const minimum = await audit()
          console.log(where, 'lowest contrast', minimum.toFixed(2))
          if (process.env.READWAN_SHOTS) {
            await page.screenshot({ path: join(process.env.READWAN_SHOTS, engine + '-' + width + '-' + theme + '.jpg'), fullPage: true })
          }
        }
        for (const title of ['Moby-Dick', 'Moonlit Laundry', 'Harbour Cat', 'Low Orbit']) {
          await page.getByLabel('Next cover').click()
          assert.equal(await page.locator('.caption strong').innerText(), title)
          await audit()
        }
        await page.locator('.actions a.line').click()
        assert.equal(new URL(page.url()).hash, '#self-host')
        await page.locator('.copy button').first().click()
        await page.locator('.copy button').filter({ hasText: /Copied|Selected/ }).first().waitFor()
        await page.locator('.actions a').first().click()
        await page.waitForURL(url + 'demo/')
        assert.equal(await page.locator('html').getAttribute('data-theme'), 'oled-dark')
        for (const format of ['comic', 'manga', 'webtoon', 'book']) {
          await page.locator('button[value="' + format + '"]').click()
          await audit()
          if (format === 'comic' || format === 'manga') {
            await page.getByLabel('Next page').click()
            await audit()
            assert.match(await page.locator('footer p').innerText(), /Page 2 of 2/)
          }
        }
        await page.close()
      }
    } finally { await browser.close() }
  }
} finally { server.close() }
assert.deepEqual(problems, [])
console.log('All 24 landing checks and sample reader flows passed.')
