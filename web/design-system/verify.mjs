// Checks every screen of the showcase in real browsers. Run: npm run verify  (Node 22.18 or later)
// While designing, one engine is quicker: node verify.mjs chromium. So is one family of screens: node verify.mjs chromium margin
//
// Every state x 4 sizes x Chromium and WebKit: script errors, sideways overflow, clipped labels, 44px touch
// targets, banned words, and measured text contrast in all 4 themes. Then the behaviour: gestures against
// packages/core/interaction-contract.ts, the pinned nav, the silent sign-in page, and the main flows.
// Writes screenshots/ with a report beside them; exits 1 on any failure.
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, webkit } from 'playwright'
import { checkFriendCopyForBannedJargon, resolveFitPolicy, resolveGesture, resolveNightInkMode } from '../../packages/core/interaction-contract.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const shots = `${here}screenshots/`, family = process.argv[3]
const THEMES = ['paper', 'warm', 'sepia', 'oled-dark']
const SIZES = [['phone', 390, 844], ['tablet-portrait', 768, 1024], ['tablet-landscape', 1024, 768], ['desktop', 1440, 900]]
const reader = (format, state = '', extra = '') => [`${extra ? 'demo-' : ''}${format}${state ? `-${state}` : ''}`, `reader.html?format=${format}${state ? `&state=${state}` : ''}${extra}`]
const MARGIN = ['', 'word', 'word-ask', 'name', 'passage', 'ask', 'waiting', 'thread', 'aside', 'saved', 'reopen', 'offline', 'failed', 'controls', 'ask-page', 'panel', 'panel-ask', 'sound', 'panel-saved', 'page', 'comic', 'webtoon', 'return', 'contents', 'so-far', 'ahead', 'spoilers', 'allowed', 'margin', 'margin-manga', 'unset', 'account', 'shared', 'connect', 'signin', 'key', 'local', 'model', 'owner', 'friends', 'friends-model']
const STATES = [
  ['index', 'index.html'],
  ['home', 'home.html'], ['home-manga', 'home.html?filter=manga'], ['home-offline', 'home.html?offline=1'], ['home-empty', 'home.html?empty=1'],
  ['library', 'home.html?view=library'], ['library-offline', 'home.html?view=library&offline=1'],
  ...['book', 'manga', 'webtoon', 'comic'].flatMap(format => ['', 'controls', 'appearance', 'contents', 'jump'].map(state => reader(format, state))),
  reader('book', 'footnote'), reader('book', 'highlight'), reader('book', 'note'), reader('manga', 'guided'), reader('comic', 'guided'),
  ...['book', 'manga', 'webtoon', 'comic'].map(format => reader(format, '', '&demo=1')),
  reader('manga', 'controls', '&demo=1'), reader('manga', 'drop', '&demo=1'), reader('manga', 'dropped', '&demo=1'), reader('manga', 'refused', '&demo=1'), reader('manga', 'qr', '&demo=1'),
  ['signin', 'signin.html'], ['signin-waiting', 'signin.html?state=waiting'], ['signin-failed', 'signin.html?state=failed'],
  ['invite', 'invite.html'], ['invite-created', 'invite.html?state=created'], ['invite-expired', 'invite.html?state=expired'],
  ...MARGIN.map(id => [`margin-${id || 'index'}`, `companion.html?${id ? `go=${id}&` : ''}bare=1`]),
  ['margin-model-key', 'companion.html?go=model&via=key&bare=1'], ['margin-model-local', 'companion.html?go=model&via=local&bare=1'],
  ['connect', 'connect.html'], ...['kindle', 'kobo', 'apple-books', 'app', 'computer'].map(id => [`connect-${id}`, `connect.html?device=${id}`])
]

const failures = [], tally = { pages: 0, readings: 0, targets: 0, copyChecked: 0, appLabels: 0, gestures: 0 }
const lowest = Object.fromEntries(THEMES.map(theme => [theme, { ratio: 99 }]))
const fail = (where, what) => failures.push(`${where}: ${what}`)

const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.png': 'image/png', '.woff2': 'font/woff2' }
const server = createServer((request, response) => {
  const path = decodeURIComponent(new URL(request.url, 'http://x').pathname)
  try {
    if (path.includes('..')) throw new Error('outside')
    const file = readFileSync(here + path)
    response.writeHead(200, { 'content-type': MIME[extname(path)] ?? 'application/octet-stream', 'cache-control': 'max-age=600' }).end(file)
  } catch { response.writeHead(404).end() }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/`

/* Runs in the page. */
function inspect({ themes, touch }) {
  const out = { problems: [], contrast: {}, readings: 0, targets: 0 }
  const rgba = text => { const n = text.startsWith('color(srgb') ? text.match(/[\d.]+/g).map((v, i) => i < 3 ? v * 255 : +v) : (text.match(/[\d.]+/g) ?? [0, 0, 0, 0]).map(Number); return [n[0], n[1], n[2], n[3] ?? 1] }
  const over = (top, under) => top.slice(0, 3).map((v, i) => v * top[3] + under[i] * (1 - top[3])).concat(1)
  const light = c => { const [r, g, b] = c.slice(0, 3).map(v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
  const ratio = (a, b) => { const x = light(a), y = light(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
  const name = el => `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? `.${el.className.split(' ')[0]}` : ''} "${(el.getAttribute('aria-label') || el.textContent).trim().slice(0, 32)}"`
  const chain = el => { const list = []; for (let e = el; e; e = e.parentElement) list.push(e); return list }
  const visible = el => { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && !el.closest('.sr, .reveal, [hidden]') && r.right > 0 && r.left < innerWidth }

  // Sideways overflow. Book columns and panel zoom live inside clipped boxes on purpose.
  if (document.scrollingElement.scrollWidth > innerWidth) out.problems.push(`document is ${document.scrollingElement.scrollWidth}px wide`)
  for (const box of document.querySelectorAll('.scroll, .strip, .panel, .pop')) if (visible(box) && box.scrollWidth > box.clientWidth + 1) out.problems.push(`${name(box)} scrolls sideways`)
  // What a finger gets around a small control is wider than the control. Only what is in it can be clipped.
  const inside = el => { const range = document.createRange(); range.selectNodeContents(el); return range.getBoundingClientRect().width }
  for (const el of document.body.querySelectorAll('*')) {
    if (el.closest('.flow, .spread, .frame, svg') || !visible(el)) continue
    const r = el.getBoundingClientRect()
    if (r.right > innerWidth + 1 || r.left < -1) out.problems.push(`${name(el)} leaves the screen`)
    if (el.matches('button, .button, .tab, .chip, .title > *, .stamp, h1, h2, h3, small') && el.scrollWidth > el.clientWidth + 1 && inside(el) > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline') out.problems.push(`${name(el)} is clipped`)
  }

  // Touch: try the four points of a 44px target.
  if (touch) for (const el of document.querySelectorAll('button, a, input, label[tabindex], textarea')) {
    if (!visible(el) || el.closest('[aria-hidden="true"], [inert], .flow') || el.matches('.sr')) continue
    out.targets++
    const r = el.getBoundingClientRect()
    if (r.width >= 43.5 && r.height >= 43.5) continue
    el.scrollIntoView({ block: 'center' })
    const q = el.getBoundingClientRect(), x = q.left + q.width / 2, y = q.top + q.height / 2
    const hit = [[0, -21], [0, 21], [-21, 0], [21, 0]].every(([dx, dy]) => el.contains(document.elementFromPoint(x + dx, y + dy)))
    if (!hit) out.problems.push(`${name(el)} is a ${Math.round(r.width)}x${Math.round(r.height)} target`)
  }

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), texts = new Set()
  while (walker.nextNode()) { const el = walker.currentNode.parentElement; if (walker.currentNode.data.trim() && !el.closest('script, style') && visible(el)) texts.add(el) }
  const before = document.documentElement.dataset.theme
  for (const theme of themes) {
    document.documentElement.dataset.theme = theme
    let worst = { ratio: 99 }
    for (const el of texts) {
      if (el.closest('[data-theme]') !== document.documentElement && el.closest('[data-theme]').dataset.theme !== theme) continue
      const parents = chain(el)
      let ground = [255, 255, 255, 1]
      for (const e of [...parents].reverse()) ground = over(rgba(getComputedStyle(e).backgroundColor), ground)
      const ink = rgba(getComputedStyle(el).color)
      ink[3] *= parents.reduce((a, e) => a * (e.matches('.hud') ? 1 : +getComputedStyle(e).opacity), 1)
      const value = ratio(over(ink, ground), ground)
      out.readings++
      if (value < worst.ratio) worst = { ratio: value, at: name(el) }
      if (value < 7) out.problems.push(`${theme} contrast ${value.toFixed(2)} on ${name(el)}`)
    }
    out.contrast[theme] = worst
  }
  document.documentElement.dataset.theme = before

  const clone = document.body.cloneNode(true)
  clone.querySelectorAll('script, style').forEach(el => el.remove())
  const labels = [...clone.querySelectorAll('[data-app-label]')]
  out.labels = labels.map(el => ({ text: el.textContent, ok: el.matches('.steps strong') }))
  labels.forEach(el => el.remove())
  out.copy = [document.title, clone.textContent, ...[...clone.querySelectorAll('*')].flatMap(el => ['aria-label', 'placeholder', 'alt', 'title', 'value', 'data-copy', 'aria-valuetext'].map(key => el.getAttribute(key)))].filter(Boolean).join('\n')
  return out
}

async function pool(jobs, width) {
  const queue = [...jobs]
  await Promise.all(Array.from({ length: width }, async (_, worker) => { while (queue.length) await queue.shift()(worker) }))
}

async function visit(context, where, url, requests) {
  const page = await context.newPage()
  page.on('pageerror', error => fail(where, `script error: ${error.message}`))
  page.on('response', response => { if (response.status() >= 400) fail(where, `${response.status()} ${response.url()}`) })
  if (requests) page.on('request', request => requests.push(request.url().replace(base, '')))
  await load(page, url)
  return page
}
async function load(page, url) {
  await page.goto(base + url)
  await page.evaluate(() => document.fonts.ready)
  if (url.startsWith('reader')) await page.waitForSelector('body[data-ready]')
  if (url.startsWith('companion')) await page.waitForSelector('body[data-companion]')
}

async function everyScreen(browser, engine) {
  await Promise.all(SIZES.map(async ([size, width, height]) => {
    const touch = size !== 'desktop'
    // Reduced motion: every state is final as soon as it is drawn, so nothing has to wait.
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: touch, reducedMotion: 'reduce' })
    const pages = []
    await pool(STATES.filter(([id]) => !family || id.startsWith(family)).filter(([id]) => !id.endsWith('-qr') || width >= 1000).map(([id, url]) => async worker => {
      const seat = pages[worker] ??= { page: await context.newPage() }, { page } = seat
      if (!seat.where) {
        page.on('pageerror', error => fail(seat.where, `script error: ${error.message}`))
        page.on('response', response => { if (response.status() >= 400) fail(seat.where, `${response.status()} ${response.url()}`) })
      }
      const where = seat.where = `${engine} ${size} ${id}`
      await load(page, `${url}${url.includes('?') ? '&' : '?'}theme=paper`)
      const shoot = suffix => page.screenshot({ path: `${shots}${engine}/${size}/${id}${suffix}.jpg`, type: 'jpeg', quality: 72 })
      await shoot('')
      const result = await page.evaluate(inspect, { themes: THEMES, touch })
      result.problems.forEach(problem => fail(where, problem))
      for (const theme of THEMES) if (result.contrast[theme].ratio < lowest[theme].ratio) lowest[theme] = { ...result.contrast[theme], on: `${size} ${id}` }
      const hits = checkFriendCopyForBannedJargon(result.copy)
      if (hits.length) fail(where, `banned words: ${hits.join(', ')}`)
      // Asking is a thing you do to a book. No screen says "AI", and no page you read on mentions a model.
      if (/\bAI\b/.test(String(result.copy))) fail(where, 'says "AI"')
      if (/\bmodels?\b|reader-(max|plus|mini)/i.test(String(result.copy)) && await page.evaluate(() => document.body.classList.contains('reader'))) fail(where, 'names a model beside the page')
      for (const label of result.labels) {
        tally.appLabels++
        if (!label.ok || label.text !== 'OPDS' || id !== 'connect-app') fail(where, `"${label.text}" used outside another app's setup step`)
      }
      tally.pages++
      tally.readings += result.readings
      tally.targets += result.targets
      tally.copyChecked++
      // Contrast above already covers every theme; these are for looking at.
      if (engine === 'chromium' && size === 'phone' && /^(home|library|book|manga|webtoon|comic|manga-appearance|book-highlight|book-footnote|signin|invite|connect-kindle)$/.test(id)) {
        await page.evaluate(() => { document.documentElement.dataset.theme = 'oled-dark'; if (typeof lay === 'function') { lay(); if (!panel.hidden) showAppearance() } })
        await shoot('-dark')
      }
    }), 3)
    await context.close()
  }))
}

// The grain and the cloth are textures, so measure real pixels: ink against the least helpful pixel.
async function textures(browser, engine) {
  const page = await visit(await browser.newContext({ viewport: { width: 768, height: 700 } }), `${engine} texture`, 'home.html?empty=1')
  for (const theme of THEMES) {
    await page.evaluate(name => { document.documentElement.dataset.theme = name }, theme)
    for (const [ground, inks, clip] of [['page', ['ink', 'ink-2'], { x: 300, y: 480, width: 200, height: 160 }], ['cloth', ['on-cloth'], { x: 8, y: 260, width: 64, height: 120 }]]) {
      const png = (await page.screenshot({ clip })).toString('base64')
      const worst = await page.evaluate(async ({ png, inks }) => {
        const image = new Image()
        image.src = `data:image/png;base64,${png}`
        await image.decode()
        const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height }), draw = canvas.getContext('2d', { willReadFrequently: true })
        draw.drawImage(image, 0, 0)
        const light = (r, g, b) => { const f = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b) }
        const data = draw.getImageData(0, 0, image.width, image.height).data, style = getComputedStyle(document.documentElement)
        let low = 1, high = 0
        for (let i = 0; i < data.length; i += 4) { const l = light(data[i], data[i + 1], data[i + 2]); low = Math.min(low, l); high = Math.max(high, l) }
        return Math.min(...inks.flatMap(name => { const hex = style.getPropertyValue(`--${name}`).trim(), l = light(...[1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))); return [low, high].map(g => (Math.max(l, g) + 0.05) / (Math.min(l, g) + 0.05)) }))
      }, { png, inks })
      if (worst < 7) fail(`${engine} ${theme}`, `text on textured ${ground} falls to ${worst.toFixed(2)}`)
    }
    // Marks that carry meaning without words need 3:1; words on every highlight colour need 7:1.
    const marks = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement), hex = name => style.getPropertyValue(`--${name}`).trim()
      const light = name => { const f = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }, [r, g, b] = [1, 3, 5].map(i => f(parseInt(hex(name).slice(i, i + 2), 16))); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
      return [['ribbon', 'page'], ['ribbon', 'sheet'], ['rule-strong', 'page'], ['rule-strong', 'sheet'], ['ink', 'hl-straw'], ['ink', 'hl-sage'], ['ink', 'hl-slate'], ['ink', 'hl-rose']].map(([mark, ground]) => { const [a, b] = [light(mark), light(ground)].sort((x, y) => y - x); return [`${mark} on ${ground}`, (a + 0.05) / (b + 0.05)] })
    })
    for (const [what, value] of marks) if (value < (what.startsWith('ink') ? 7 : 3)) fail(`${engine} ${theme}`, `${what} is ${value.toFixed(2)}`)
  }
  await page.context().close()
}

// Every tap, swipe and key the showcase answers must be what the shared contract says.
async function gestures(browser, engine) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
  const cases = [['book', 'epub', 'paged', 'ltr'], ['manga', 'manga', 'paged', 'rtl'], ['comic', 'comic', 'paged', 'ltr'], ['webtoon', 'webtoon', 'scroll', 'ltr'], ['manga-guided', 'manga', 'guided', 'rtl'], ['comic-guided', 'comic', 'guided', 'ltr'],
    ['book-margin', 'epub', 'paged', 'ltr'], ['manga-margin', 'manga', 'paged', 'rtl'], ['comic-margin', 'comic', 'paged', 'ltr'], ['webtoon-margin', 'webtoon', 'scroll', 'ltr']]
  const taps = [['left', 80], ['center', 195], ['right', 310], ['left', 8, true], ['right', 383, true]]
  await pool(cases.map(([id, format, mode, direction]) => async () => {
    const [showcase, extra] = id.split('-'), guided = extra === 'guided', where = `${engine} gestures ${id}`
    const page = await visit(context, where, extra === 'margin' ? `companion.html?go=${{ book: 'saved', manga: 'panel-saved' }[showcase] ?? showcase}&bare=1` : `reader.html?format=${showcase}${guided ? '&state=guided' : ''}`)
    if (extra === 'margin') await page.evaluate(() => closeSlip())
    const ctx = { format, mode, direction, deviceClass: 'phone', isZoomed: false, isFlinging: false, hasTextSelection: false, footnoteOpen: false, hasConfidentPanels: Boolean(guided) }
    const read = () => page.evaluate('({ at, focus, on: document.body.classList.contains("controls") })')
    const check = async (label, gesture, act) => {
      await page.evaluate(() => { controls(false); at = file.page + 2; focus = 1; lay() })
      const before = await read()
      await act()
      const after = await read(), want = resolveGesture(ctx, gesture)
      const got = after.on !== before.on ? 'toggle_chrome' : after.at !== before.at ? mode === 'scroll' ? 'native_scroll' : (after.at > before.at ? 'turn_next' : 'turn_prev') : after.focus !== before.focus ? (after.focus > before.focus ? 'panel_next' : 'panel_prev') : 'noop'
      tally.gestures++
      if (got !== want && !(want === 'native_scroll' && got === 'noop')) fail(where, `${label}: contract says ${want}, showcase does ${got}`)
    }
    for (const [zone, x, inInertEdgeGutter] of taps) await check(`tap ${zone}${inInertEdgeGutter ? ' edge' : ''}`, { kind: 'tap', zone, inInertEdgeGutter }, () => page.mouse.click(x, 700))
    // A mouse drag over a book selects words, so swipes are sent as touches without a selection.
    for (const [delta, from, startedInInertEdgeGutter] of [[-120, 260], [120, 130], [120, 6, true]]) await check(`swipe ${delta}${startedInInertEdgeGutter ? ' from edge' : ''}`, { kind: 'swipe', axis: 'horizontal', delta, startedInInertEdgeGutter }, () => page.evaluate(([from, delta]) => {
      const send = (type, clientX) => document.querySelector('#stage').firstElementChild.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, clientY: 700, pointerType: 'touch' }))
      send('pointerdown', from)
      send('pointerup', from + delta)
    }, [from, delta]))
    for (const key of ['ArrowLeft', 'ArrowRight', 'Space', 'Escape']) await check(`key ${key}`, { kind: 'key', key }, () => page.keyboard.press(key))
    await page.close()
  }), 3)
  await context.close()
}

async function behaviour(browser, engine) {
  const where = `${engine} flow`
  const expect = (ok, what) => { if (!ok) fail(where, what) }
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })

  await pool([
    async () => { // The nav never moves while the library scrolls.
      const page = await visit(phone, where, 'home.html?theme=paper')
      const nav = () => page.evaluate(() => { const r = document.querySelector('nav').getBoundingClientRect(); return [r.top, r.bottom, scrollY, document.querySelector('.scroll').scrollTop] })
      const before = await nav()
      await page.mouse.move(195, 400)
      await page.mouse.wheel(0, 500)
      await page.waitForFunction(() => document.querySelector('.scroll').scrollTop > 300, null, { polling: 100 })
      const after = await nav()
      expect(before[1] === 844 && after[0] === before[0] && after[1] === before[1] && after[2] === 0, `nav moved: ${before} to ${after}`)
      expect(await page.evaluate(() => { for (let e = document.querySelector('nav'); e; e = e.parentElement) { const s = getComputedStyle(e); if (s.position === 'fixed' || s.transform !== 'none' || s.filter !== 'none') return false } return true }), 'nav is fixed or inside a transformed box')
      await page.click('.filters [value="comic"]')
      expect(await page.locator('.shelf li').count() === 2, 'the Comics filter shows the wrong shelf')
      await load(page, 'home.html?offline=1')
      const promised = await page.evaluate(() => [...document.querySelectorAll('a[href^="reader"] img')].map(img => img.src.match(/([\w-]+)\.jpg/)[1]).filter(id => !SHELF.find(item => item.id === id).saved))
      expect(!promised.length, `offline still offers ${promised}`)
      await page.close()
    },
    async () => { // Signed out: two phrases, and no request that hints at a library.
      const requests = [], page = await visit(phone, where, 'signin.html?theme=paper', requests)
      const words = (await page.innerText('body')).replace(/\s+/g, ' ').trim()
      expect(words === 'Readwan Sign in with Passkey', `sign-in page says: ${words}`)
      const extra = requests.filter(url => !/^(signin\.html|tokens\.css|typography\.css|components\.css|gate\.css|grain\.png|art\/icon\.svg|favicon\.ico|fonts\/)/.test(url) && !url.startsWith('data:'))
      expect(!extra.length, `sign-in page asked for ${extra}`)
      await page.close()
    },
    async () => { // An invite becomes a library.
      const page = await visit(phone, where, 'invite.html?theme=paper')
      const words = await page.innerText('body')
      expect(words.includes('Maya invited you to Readwan') && words.includes('There is no password.') && await page.inputValue('#name') === 'Theo' && await page.locator('button').count() === 1, 'invite is missing a required part')
      await page.fill('#name', '<b>Zoë</b>')
      await page.click('button')
      expect(await page.innerText('h1') === 'Welcome, <b>Zoë</b>', 'the name is not shown as typed')
      await page.click('text=Start reading')
      await page.waitForURL(/home\.html/)
      await page.goto(base + 'invite.html?state=expired')
      expect(!(await page.innerText('body')).includes('Maya'), 'an expired invite names its owner')
      await page.close()
    },
    async () => { // One-tap copy.
      const page = await visit(phone, where, 'connect.html?device=app')
      const buttons = page.locator('[data-copy]')
      expect(await buttons.count() === 3, 'expected three things to copy')
      const said = page.evaluate(() => new Promise(resolve => new MutationObserver((_, watch) => { watch.disconnect(); resolve(document.querySelector('[data-copy]').textContent) }).observe(document.querySelector('[data-copy]'), { childList: true })))
      await buttons.first().click()
      expect(await said === 'Copied', 'Copy does not say it worked')
      await page.close()
    },
    async () => { // Look something up and come back.
      const page = await visit(phone, where, 'reader.html?format=book&theme=paper')
      await page.mouse.click(195, 500)
      await page.click('[data-do="contents"]')
      await page.click('.toc [data-page="247"]')
      expect(await page.innerText('.chip') === 'Back to p. 112', 'no way back to p. 112')
      await page.click('.chip')
      expect(await page.evaluate('at') === 112 && await page.locator('.chip').count() === 0, 'the way back did not return to p. 112')
      await page.click('[data-do="contents"]')
      await page.click('.toc [data-page="70"]')
      await page.click('[data-do="contents"]')
      await page.click('.toc [data-page="408"]')
      expect(await page.innerText('.chip') === 'Back to p. 112', 'a second jump forgot the reading place')
      for (let i = 0; i < 3; i++) await page.evaluate('turn(true)')
      expect(await page.locator('.chip').count() === 0, 'the way back never leaves')
      await page.evaluate('go(112)')
      await page.click('[data-do="appearance"]')
      const anchorShown = () => page.evaluate(() => { const r = document.querySelector('#anchor').getClientRects()[0]; return r.left >= 0 && r.left < innerWidth })
      for (let i = 0; i < 6; i++) await page.click('[data-do="larger"]')
      await page.click('[data-set-face="newsreader"]')
      expect(await anchorShown(), 'larger type lost the place')
      await page.click('[data-set-theme="sepia"]')
      await page.goto(base + 'home.html')
      expect(await page.evaluate(() => document.documentElement.dataset.theme) === 'sepia', 'the theme was not kept')
      await page.close()
    },
    async () => { // Footnote, then highlight with a note.
      const page = await visit(phone, where, 'reader.html?format=book&state=footnote&theme=paper')
      expect((await page.innerText('#pop')).includes('Kingdom of Cetology'), 'footnote text missing')
      await page.mouse.click(300, 60)
      expect(await page.locator('#pop').isHidden(), 'a tap did not put the footnote away')
      await page.goto(base + 'reader.html?format=book&state=highlight&theme=paper')
      await page.waitForSelector('.ink')
      expect(await page.locator('.ink').count() === 4, 'expected four highlight colours')
      await page.click('[data-ink="rose"]')
      expect(await page.locator('mark[data-hl="rose"]').innerText().then(text => text.replace(/\s+/g, ' ')) === 'a spouting fish with a horizontal tail', 'highlight covers the wrong words')
      await page.click('mark')
      await page.click('[data-do="note"]')
      await page.fill('#note', 'Best definition in the book')
      await page.click('.bar form button')
      expect(await page.locator('mark.noted').count() === 1, 'note was not kept')
      await page.close()
    },
    async () => { // The scrubber runs from the right in manga, and night ink follows the contract.
      const page = await visit(phone, where, 'reader.html?format=manga&state=controls&theme=oled-dark')
      const sides = await page.evaluate(() => { const r = document.querySelector('.scrub .edge > b').getBoundingClientRect(); return r.left / innerWidth })
      expect(sides > 0.6, 'manga scrubber is not mirrored')
      expect(await page.locator('.spread.night').count() === Number(resolveNightInkMode('manga', true, 'oled-dark') === 'invert'), 'night ink differs from the contract for manga')
      await page.goto(base + 'reader.html?format=comic&theme=oled-dark')
      expect(await page.locator('.spread.dim').count() === Number(resolveNightInkMode('comic', false, 'oled-dark') === 'dim'), 'night ink differs from the contract for comics')
      await page.close()
    },
    async () => { // Switch format in place.
      const page = await visit(phone, where, 'reader.html?format=manga&demo=1&theme=paper')
      for (const [format, selector] of [['webtoon', '.strip'], ['comic', '.spread'], ['book', '.flow'], ['manga', '.spread']]) {
        await page.click(`[data-format="${format}"]`)
        expect(await page.locator(`.is-${format} ${selector}`).count() === 1, `demo did not switch to ${format}`)
      }
      await page.setInputFiles('.narrow [data-file]', { name: 'Persuasion.epub', mimeType: 'application/epub+zip', buffer: Buffer.from('x') })
      expect((await page.innerText('.drop')).includes('Persuasion.epub'), 'chosen file is not named')
      await page.close()
    }
  ], 4)
  await phone.close()

  for (const [size, width, height] of SIZES) {
    const context = await browser.newContext({ viewport: { width, height } }), device = size.split('-')[0]
    const page = await visit(context, where, 'reader.html?format=webtoon')
    const strip = await page.evaluate(() => document.querySelector('.strip > div').offsetWidth), fit = resolveFitPolicy('webtoon', device, width, height).stripWidthPx
    expect(Math.abs(strip - fit) <= 1, `${size} webtoon is ${strip}px, contract says ${fit}px`)
    for (const format of ['manga', 'comic']) {
      await page.goto(`${base}reader.html?format=${format}`)
      await page.waitForSelector('.leaf')
      const leaves = await page.locator('.leaf').count(), layout = resolveFitPolicy(format, device, width, height).layout
      expect((leaves === 2) === (layout === 'spread'), `${size} ${format} shows ${leaves} pages, contract says ${layout}`)
    }
    await context.close()
  }
}

// The margin: holding, asking, the mark it leaves, and finding it again. Page turns must not notice any of it.
async function companion(browser, engine) {
  const where = `${engine} margin`
  const expect = (ok, what) => { if (!ok) fail(where, what) }
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
  const open = id => visit(context, where, `companion.html?go=${id}&theme=paper&bare=1`)
  const hold = async (page, x, y, ms = 600) => { await page.mouse.move(x, y); await page.mouse.down(); await page.waitForTimeout(ms); await page.mouse.up() }
  const answered = page => page.waitForFunction(() => document.querySelector('.turn .a') && !document.querySelector('.looking'))
  await pool([
    async () => { // A word: the meaning, then the question, then the mark.
      const page = await open('word')
      expect((await page.innerText('#pop')).includes('Convincing'), 'no meaning on the word card')
      await page.click('[data-first]')
      await answered(page)
      expect(await page.locator('.turn').count() === 1, 'the question on the card was not asked')
      await page.click('[data-do="unslip"]')
      expect(await page.locator('.brace.kept').count() === 1, 'no brace beside the word')
      await page.close()
    },
    async () => { // A passage: ask, keep a note, close, open again, follow a page and come back.
      const page = await open('passage')
      await page.click('[data-do="ask"]')
      expect(await page.locator('.brace.kept').count() === 0, 'a brace before anything was written')
      await page.click('[data-ask="Is he being serious?"]')
      await answered(page)
      await page.fill('#line', '<b>mine</b>')
      await page.click('[data-do="jot"]')
      expect(await page.innerText('.turn.own') === '<b>mine</b>', 'the note is not shown as typed')
      await page.mouse.click(195, 30)
      expect(await page.locator('#slip').isHidden() && await page.evaluate('at') === 112 && !await page.evaluate(() => document.body.classList.contains('controls')), 'a tap on the page did more than put the slip away')
      await page.click('mark')
      expect(await page.locator('.turn').count() === 2, 'the conversation was not kept')
      await page.click('.cite')
      expect(await page.evaluate('at') === 111 && await page.locator('#slip').isHidden(), 'the page link did not open page 111')
      await page.click('.chip[data-do="back"]')
      expect(await page.evaluate('at') === 112 && await page.locator('#slip').isVisible(), 'the way back did not return to the conversation')
      await page.click('[data-do="discard"]')
      expect(await page.locator('mark').count() === 0 && await page.locator('.brace.kept').count() === 0, 'Remove left something behind')
      await page.close()
    },
    async () => { // The colours and Remove are whole at every size, however long the conversation is.
      for (const [width, height] of [[320, 568], [390, 844], [768, 1024], [1024, 768], [1280, 820]]) for (const id of ['thread', 'reopen', 'offline', 'aside', 'panel-ask', 'so-far', 'spoilers']) {
        const page = await open(id)
        await page.setViewportSize({ width, height })
        await page.waitForTimeout(50)
        const whole = await page.evaluate(() => [...document.querySelectorAll('.keep button')].every(button => {
          const r = button.getBoundingClientRect(), x = r.left + r.width / 2
          return [r.top + 2, r.bottom - 2].every(y => button.contains(document.elementFromPoint(x, y)))
        }) && document.querySelectorAll('.keep button').length > 0)
        expect(whole, `the colours and Remove are cut off or missing: ${id} at ${width}x${height}`)
        await page.close()
      }
    },
    async () => { // Changing your mind leaves the page clean.
      const page = await open('passage')
      await page.click('[data-do="ask"]')
      await page.click('[data-do="unslip"]')
      expect(await page.locator('mark').count() === 0, 'an unused question left a highlight')
      await page.close()
    },
    async () => { // Holding a panel, and everything that must not count as holding.
      const page = await open('panel-saved')
      const state = () => page.evaluate('({ at, pick: Boolean(pick), slip: !slip.hidden, on: document.body.classList.contains("controls") })')
      await page.evaluate("Object.assign(window, { was: at }); entries.length = 0; drawBraces()")
      await hold(page, 80, 420)
      let now = await state()
      expect(now.pick && now.at === 48 && !now.on, 'holding a side panel turned the page or did nothing')
      await page.mouse.click(300, 420)
      now = await state()
      expect(now.pick && now.at === 48 && await page.evaluate('pick.box[0]') > 0.4, 'a tap did not move to the next panel')
      await page.mouse.move(209, 322); await page.mouse.down(); await page.mouse.move(150, 300, { steps: 4 }); await page.mouse.up()
      expect(await page.evaluate('pick.box[0]') < 0.45, 'a corner did not move')
      await page.keyboard.press('Escape')
      expect(!(await state()).pick, 'Escape did not let go of the panel')
      await hold(page, 8, 420)
      expect(!(await state()).pick, 'a hold in the edge gutter chose a panel')
      // Sent in one go, so a busy machine cannot stretch the moment between the press and the move.
      await page.evaluate(() => { for (const [type, clientX] of [['pointerdown', 80], ['pointermove', 110]]) document.querySelector('.leaf').dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, clientY: 420, pointerType: 'touch' })) })
      await page.waitForTimeout(600)
      expect(!(await state()).pick, 'a moving finger chose a panel')
      await page.close()
    },
    async () => { // A saved panel still turns pages; holding it opens what was kept.
      const page = await open('panel-saved')
      expect(await page.locator('.brace.kept').count() === 2, 'expected two braces on the manga page')
      await page.mouse.click(80, 230)
      expect(await page.evaluate('at') === 49, 'a tap on a saved panel did not turn the page')
      await page.mouse.click(310, 230)
      await hold(page, 310, 420)
      expect((await page.innerText('.slip .talk')).includes('other ear'), 'holding a saved panel did not open it')
      await page.close()
    },
    async () => { // Without holding.
      const page = await open('page')
      await page.click('.hud .ask')
      await page.mouse.click(300, 420)
      await page.click('[data-do="ask"]')
      expect(await page.locator('[data-ask="What happened to its other ear?"]').count() === 1, 'the chip does not lead to a panel')
      await page.close()
    },
    async () => { // Ask, beside the bookmark: the page's own slip, the same one each time.
      const page = await open('controls')
      const order = await page.evaluate(() => [...document.querySelectorAll('.hud.top .tools button')].map(button => button.textContent.trim() || button.ariaLabel))
      expect(order.join() === 'Ask,Bookmark,Aa', `the top bar holds ${order}`)
      await page.click('.hud .ask')
      await page.click('[data-ask="Who is speaking?"]')
      await answered(page)
      await page.click('[data-do="unslip"]')
      await page.evaluate('controls(true)')
      await page.click('.hud .ask')
      expect(await page.locator('.turn').count() === 1, 'asking about the same page twice lost the first question')
      await page.close()
    },
    async () => { // An aside is answered. What is offered next is about the book, and so is the line in the margin list.
      const page = await open('ask'), aside = 'Where could I see a sperm whale today?'
      await page.click('[data-ask="Is he being serious?"]')
      await answered(page)
      await page.fill('#line', aside)
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => document.querySelectorAll('.turn .a').length === 2)
      expect((await page.innerText('.talk')).includes('Azores'), 'an aside was not answered')
      expect(await page.locator('[data-ask]').count() === 2 && await page.locator(`[data-ask="${aside}"]`).count() === 0, 'what is offered after an aside is not about the book')
      expect(await page.evaluate(() => document.querySelector('#slip').offsetHeight <= innerHeight * 0.67), 'the slip covers more than two thirds of the page')
      await page.click('[data-do="unslip"]')
      await page.evaluate('showMargin()')
      expect((await page.innerText('.kept-list .first')) === 'Is he being serious?', 'the margin list is named after an aside')
      await page.close()
    },
    async () => { // Spoilers: off by default, on when the reader says so, and off again once the slip is closed.
      const page = await open('ahead'), limit = () => page.innerText('.limit'), talk = () => page.innerText('.talk')
      const later = text => /540|sinks|lost/.test(text)
      expect((await limit()).startsWith('No spoilers past page 112') && !later(await talk()), 'the safe answer went past the reader')
      expect(await page.evaluate(() => Object.entries(ASKS).filter(([id]) => /^(cogent|linnaeus|spouting|passage|here|moby)/.test(id)).every(([, list]) => list.every(([, a]) => [...a.join().matchAll(/\{(\d+)\}/g)].every(([, n]) => n <= 112)))), 'a default answer cites a page past the reader')
      await page.fill('#line', 'No spoilers please. Does Ahab find the white whale?')
      await page.keyboard.press('Enter')
      await page.waitForFunction(() => document.querySelectorAll('.turn .a').length === 3)
      expect((await limit()).startsWith('No spoilers') && !later(await talk()), 'asking for no spoilers allowed them')
      await page.click('[data-do="past"]')
      await page.waitForSelector('.past')
      expect((await limit()).startsWith('Spoilers allowed') && later(await talk()), 'looking past the page did not')
      await page.click('.cite:text("p. 540")')
      await page.click('.chip[data-do="back"]')
      expect((await limit()).startsWith('Spoilers allowed'), 'following a page and coming back forgot the reader’s choice')
      await page.click('[data-do="unslip"]')
      await page.evaluate('askBook(null)')
      expect((await limit()).startsWith('No spoilers'), 'spoilers stayed on after the slip was closed')
      await page.close()
    },
    async () => { // The same, in the reader's own words, and by tapping the line that states the limit.
      const page = await open('ahead'), limit = () => page.innerText('.limit')
      await page.fill('#line', 'I don’t mind spoilers, just tell me')
      await page.keyboard.press('Enter')
      await page.waitForSelector('.past')
      expect((await limit()).startsWith('Spoilers allowed') && (await page.innerText('.turn:last-of-type')).includes('540'), 'saying so did not allow spoilers')
      await page.click('.limit')
      expect((await limit()).startsWith('No spoilers'), 'a second tap did not put the limit back')
      await page.click('[data-do="unslip"]')
      await page.evaluate(() => { openSlip(newEntry({ kind: 'page', script: 'here' })) })
      await page.fill('#line', 'half a thought')
      await page.click('.limit')
      expect((await limit()).startsWith('Spoilers allowed') && await page.inputValue('#line') === 'half a thought', 'tapping the limit did not allow spoilers, or lost what was being written')
      await page.close()
    },
    async () => { // The owner's model and the friends' model are two choices, and choosing one leaves the other.
      const page = await open('model')
      const line = name => page.innerText(`.lines li:has-text("${name}") .quiet`)
      await page.check('[value="reader-plus"]')
      await page.click('[data-time="Long"]')
      await page.click('.button:text("Save")')
      await page.waitForURL(/go=owner/)
      expect(await line('Your model') === 'reader-plus' && await line('Model for friends') === 'reader-plus', 'the owner page does not show the choice')
      await page.click('text=Model for friends')
      await page.waitForURL(/go=friends-model/)
      expect(await page.getAttribute('[data-time="Short"]', 'aria-pressed') === 'true', 'the friends’ time to think followed the owner’s')
      await page.check('[value="reader-mini"]')
      expect(await page.locator('#time').isHidden(), 'a model without the setting offers time to think')
      await page.click('.button:text("Save")')
      await page.waitForURL(/go=friends&/)
      expect(await line('Model for friends') === 'reader-mini', 'the friends page does not show their model')
      await page.goto(`${base}companion.html?go=owner&bare=1`)
      expect(await line('Your model') === 'reader-plus', 'choosing for friends changed the owner’s model')
      await page.close()
    },
    async () => { // A model the service did not list.
      const page = await visit(context, where, 'companion.html?go=model&via=key&bare=1')
      await page.check('[name=model][value=""]')
      await page.fill('#name', 'my-model')
      await page.click('.button:text("Save")')
      await page.waitForURL(/go=owner/)
      expect((await page.innerText('.lines')).includes('my-model'), 'a typed model name was lost')
      await page.close()
    },
    async () => { // Offline keeps words and notes and offers no question.
      const page = await open('offline')
      expect(await page.locator('.turn').count() === 2 && await page.locator('[data-ask]').count() === 0, 'offline does not match what it can do')
      await page.fill('#line', 'Later')
      expect(await page.locator('.send button').count() === 1, 'offline offers Ask')
      await page.click('[data-do="jot"]')
      expect(await page.locator('.turn.own').count() === 1, 'a note was lost offline')
      await page.close()
    },
    async () => { // No answer: the question survives and can be sent again.
      const page = await open('failed')
      await page.waitForSelector('[data-do="again"]')
      await page.click('[data-do="again"]')
      await answered(page)
      expect((await page.innerText('.talk')).includes('Linnæus'), 'Try again did not')
      await page.close()
    },
    async () => { // The margin list opens the place it names.
      const page = await open('margin')
      await page.click('[data-open="k2"]')
      expect(await page.evaluate('at') === 104 && (await page.innerText('.slip .quote')).includes('Reality'), 'the margin list opened the wrong place')
      expect((await page.innerText('.slip header')).includes('No spoilers past page 112'), 'looking back moved the spoiler limit')
      await page.close()
    },
    async () => { // A webtoon still scrolls, and a kept panel is found again from the list.
      const page = await open('webtoon')
      await page.click('[data-do="unslip"]')
      await page.evaluate('strip.scrollTop = 2200')
      await page.evaluate('showMargin()')
      await page.click('.kept-list button')
      expect(await page.evaluate(() => { const r = document.querySelector('.pick').getBoundingClientRect(); return r.top >= 0 && r.bottom <= document.querySelector('#slip').getBoundingClientRect().top + 1 }), 'the kept webtoon panel is out of sight')
      await page.close()
    },
    async () => { // Signing in, and sharing.
      const page = await open('signin')
      await page.click('#open')
      await page.waitForURL(/go=model/)
      await page.click('.button:text("Save")')
      await page.waitForURL(/go=owner/)
      await page.click('text=Shared with')
      await page.waitForURL(/go=friends/)
      await page.click('[aria-labelledby="f2"]')
      expect(await page.getAttribute('[aria-labelledby="f2"]', 'aria-checked') === 'true', 'sharing with a friend did not switch on')
      await page.close()
    }
  ], 5)
  await context.close()
}

const started = Date.now()
const engines = [['chromium', chromium], ['webkit', webkit]].filter(([name]) => !process.argv[2] || name === process.argv[2])
await Promise.all(engines.map(async ([engine, type]) => {
  rmSync(shots + engine, { recursive: true, force: true })
  mkdirSync(shots + engine, { recursive: true })
  const browser = await type.launch()
  try {
    await Promise.all([everyScreen, textures, gestures, behaviour, companion].map(check => check(browser, engine).catch(error => fail(`${engine} ${check.name}`, `stopped: ${error.message.split('\n')[0]} ${error.message.match(/waiting for .*/)?.[0] ?? ''}`))))
  } finally { await browser.close() }
}))
server.close()

const seconds = Math.round((Date.now() - started) / 1000)
writeFileSync(`${shots}report${process.argv[2] ? `-${process.argv[2]}` : ''}.json`, JSON.stringify({ seconds, tally, lowestContrast: lowest, failures }, null, 2))
console.log(`${tally.pages} screens rendered in ${engines.map(([name]) => name).join(' and ')}, ${seconds}s`)
console.log(`${tally.readings} text contrast readings. Lowest: ${THEMES.map(theme => `${theme} ${lowest[theme].ratio.toFixed(2)}`).join(', ')}`)
console.log(`${tally.targets} touch targets, ${tally.gestures} gestures against the contract, ${tally.copyChecked} screens checked for banned words (${tally.appLabels} allowed uses of another app's button name)`)
if (failures.length) {
  const grouped = Object.entries(Object.groupBy(failures, line => line.slice(line.indexOf(': ') + 2)))
  console.log(`\n${failures.length} FAILURES, ${grouped.length} distinct`)
  for (const [what, where] of grouped) console.log(`  ${what}   [${where.length}x, e.g. ${where[0].split(': ')[0]}]`)
  process.exit(1)
}
console.log('PASS')
