// The margin: what happens after you choose a word, a passage or a panel. Loaded after reader.js, which keeps
// every tap, swipe and key it already had. This file adds one gesture: press and hold a panel.

const slip = $('#slip')
const BOX_WHOLE = [0, 0, 1, 1]
const STRIP_PANELS = { 'webtoon-1': [[0, 0, 1, 0.264], [0, 0.35, 1, 0.253], [0, 0.689, 1, 0.289]], 'webtoon-2': [[0, 0.046, 1, 0.198], [0.08, 0.33, 0.84, 0.25], [0, 0.649, 1, 0.349]] }
const RATIO = { 'webtoon-1': 724 / 2172, 'webtoon-2': 724 / 2600 }
const still = matchMedia('(prefers-reduced-motion: reduce)').matches
let offlineNow = here === 'offline', connected = here !== 'unset'
let entries = [], open_ = null, fresh = false, lift = 0, talking = 0, returnTo = null, pick = null

// Readwan's mark for asking: lines on a page with the margin's own brace beside them. The brace a conversation
// leaves is the same shape. It always comes with a word.
ICONS.margin = '<path d="M8.500 3.500C5.700 3.500 6.300 6.500 6.300 8.700S5.900 11.800 3.500 12c2.400.2 2.800 1.100 2.800 3.300S5.700 20.500 8.500 20.500M12 6.800h8.500M12 12h8.500M12 17.200h5"/>'
const addAsk = () => topBar.querySelector('.tools').insertAdjacentHTML('afterbegin', `<button class="ask" data-do="page">${icon('margin')}Ask</button>`)
const baseHud = drawHud
drawHud = function () { baseHud(); addAsk(); topBar.querySelector('a').href = address('') }
addAsk()

FILES.manga.images = ['manga-rain', 'manga-2']
PANELS['manga-rain'] = PANELS['manga-1']
Object.assign(PANELS, STRIP_PANELS)

/* ---------- what the margin holds ---------- */

const asksFor = entry => { const found = ASKS[entry.script]; return typeof found === 'string' ? ASKS[found] : found ?? [] }
const asked = entry => entry.turns.filter(turn => turn.q)
const written = entry => entry.turns.length > 0
const markOf = entry => $$(`mark[data-entry="${entry.id}"]`)
const newEntry = fields => ({ id: `e${entries.length}-${Date.now()}`, page: at, turns: [], hl: 'straw', ...fields })
const samePanel = (a, b) => (strip || a.page === b.page) && a.image === b.image && a.box.every((n, i) => Math.abs(n - b.box[i]) < 0.02)
const linked = text => text.replace(/\{(\d+)\}/g, (_, page) => `<button class="cite" data-cite="${page}">p. ${page}</button>`)

function crop(image, [x, y, w, h], cls = '') {
  const page = RATIO[image] ?? 2 / 3, spot = (start, size) => size > 0.999 ? 0 : start / (1 - size) * 100
  const night_ = file.grey && night && theme() === 'oled-dark' ? 'night-ink' : ''
  return `<span class="crop ${cls} ${night_}" role="img" aria-label="The panel you chose" style="--ar:${(w * page / h).toFixed(3)};background-image:url(art/pages/${image}.webp);background-size:${100 / w}% ${100 / h}%;background-position:${spot(x, w)}% ${spot(y, h)}%"></span>`
}

/* ---------- choosing words ---------- */

const plainWord = range => { const text = range.toString().trim(); return /^[\p{L}’'-]+$/u.test(text) ? text : '' }
const choices = `<button class="text" data-do="note">Note</button><button class="text" data-do="ask">${icon('margin')}Ask</button>`
const tools = existing => `<div class="inks">${INKS.map(ink => `<button class="ink" data-ink="${ink}" aria-label="Highlight in ${ink}" aria-pressed="${existing?.dataset.hl === ink}"><i style="background:var(--hl-${ink})"></i></button>`).join('')}${choices}</div>`

showBar = function (target, note = false) {
  const existing = target instanceof Element ? target : null
  const entry = existing && entries.find(one => one.id === existing.dataset.entry)
  if (entry && written(entry)) return openSlip(entry)
  if (!slip.hidden) return
  chosen = target
  const word = existing ? '' : plainWord(target), found = WORDS[word.toLowerCase()]
  pop.className = `sheet pop ${word ? 'card' : 'bar'}`
  pop.setAttribute('role', 'dialog')
  pop.setAttribute('aria-label', word || 'Highlight')
  if (note) pop.innerHTML = noteForm()
  else if (word) {
    const about = found ? '' : /^\p{Lu}/u.test(word) ? `Who is ${escape_(word)}?` : 'What does it mean here?'
    pop.innerHTML = `<div class="headword"><h2>${escape_(word)}</h2>${found ? `<span lang="en-fonipa">${found[0]}</span><i>${found[1]}</i>` : ''}</div>
      ${found ? `<ol class="senses ${found[2].length === 1 ? 'one' : ''}">${found[2].map(sense => `<li>${sense}</li>`).join('')}</ol>` : '<p class="senses">Not in the dictionary.</p>'}
      ${offlineNow ? '' : `<button class="suggest" data-first>${about || 'What does it mean here?'}${icon('forward')}</button>`}${tools()}`
  } else pop.innerHTML = tools(existing)
  pop.hidden = false
  place((existing ?? target).getBoundingClientRect())
}
const noteForm = () => '<form><label class="sr" for="note">Note</label><textarea id="note" placeholder="Your note"></textarea><button class="button small">Save note</button></form>'

const scriptFor = text => {
  const word = text.trim().toLowerCase()
  return ASKS[word] ? word : word === 'linnæus' ? 'linnaeus' : /spouting fish/.test(word) ? 'spouting' : plainWordText(text) && WORDS[word] ? 'word:' + word : 'passage'
}
const plainWordText = text => /^[\p{L}’'-]+$/u.test(text.trim())
// Any other word in the sample dictionary gets one honest, general answer.
for (const [word, [, , senses]] of Object.entries(WORDS)) ASKS['word:' + word] = [['What does it mean here?', [`Its ordinary sense: ${senses[0][0].toLowerCase()}${senses[0].slice(1)}`]]]

function entryFromChoice() {
  if (pick) return panelEntry()
  if (chosen instanceof Element) {
    const known = entries.find(one => one.id === chosen.dataset.entry)
    if (known) return known
  }
  const quote = chosen instanceof Element ? chosen.textContent : chosen.toString().trim()
  const mark = highlight(chosen instanceof Element ? chosen.dataset.hl : 'straw')
  const entry = newEntry({ kind: plainWordText(quote) ? 'word' : 'passage', quote, hl: mark.dataset.hl, script: scriptFor(quote) })
  mark.dataset.entry = entry.id
  entries.push(entry)
  return entry
}

/* ---------- choosing a panel ---------- */

const imageAt = i => file.images[(((at - file.page + i) % 2) + 2) % 2]
function hosts() {
  if (strip) return $$('.strip > div img').map((img, i) => ({ el: img, image: `webtoon-${i + 1}`, page: at }))
  if (spread) return $$('.leaf').map((el, i) => ({ el, image: imageAt(i), page: at + i }))
  return []
}
function hostAt(x, y) {
  return hosts().find(({ el }) => { const r = el.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom })
}
function panelAt(host, x, y) {
  const r = host.el.getBoundingClientRect(), px = (x - r.left) / r.width, py = (y - r.top) / r.height
  return PANELS[host.image]?.find(([bx, by, bw, bh]) => px >= bx && px <= bx + bw && py >= by && py <= by + bh)
}
function choosePanel(host, box) {
  const known = entries.find(one => one.kind === 'panel' && samePanel(one, { page: host.page, image: host.image, box }))
  pick = { host, page: host.page, image: host.image, box: [...box] }
  drawPick()
  if (known) return openSlip(known)
  if (!slip.hidden) return
  chosen = pick
  pop.className = 'sheet pop bar'
  pop.setAttribute('role', 'dialog')
  pop.setAttribute('aria-label', 'This panel')
  pop.innerHTML = `<div class="inks">${choices}</div>`
  pop.hidden = false
  place($('.pick').getBoundingClientRect())
}
function drawPick() {
  $('.pick')?.remove()
  $$('.leaf.has-pick').forEach(leaf => leaf.classList.remove('has-pick'))
  body.classList.toggle('has-pick', Boolean(pick))
  if (!pick) return
  const [x, y, w, h] = pick.box, frame = Object.assign(document.createElement('div'), { className: 'pick' })
  if (strip) {
    const img = pick.host.el
    Object.assign(frame.style, { left: `${img.offsetLeft + x * img.offsetWidth}px`, top: `${img.offsetTop + y * img.offsetHeight}px`, width: `${w * img.offsetWidth}px`, height: `${h * img.offsetHeight}px` })
    img.parentElement.append(frame)
  } else {
    const leaf = hosts().find(host => host.page === pick.page)?.el
    if (!leaf) { pick = null; return }
    Object.assign(frame.style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` })
    leaf.classList.add('has-pick')
    leaf.append(frame)
  }
  frame.innerHTML = [['nw', 'Top left'], ['ne', 'Top right'], ['sw', 'Bottom left'], ['se', 'Bottom right']].map(([id, name]) => `<button class="corner ${id}" data-corner="${id}" aria-label="${name} corner"></button>`).join('')
}
function dropPick() { pick = null; drawPick() }
function moveCorner(corner, px, py) {
  let [x, y, w, h] = pick.box, right = x + w, bottom = y + h
  const least = strip ? 0.05 : 0.12, hold = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
  if (corner.includes('w')) x = hold(px, 0, right - least); else right = hold(px, x + least, 1)
  if (corner.includes('n')) y = hold(py, 0, bottom - least); else bottom = hold(py, y + least, 1)
  pick.box = [x, y, right - x, bottom - y]
  const frame = $('.pick'), img = pick.host.el
  Object.assign(frame.style, strip
    ? { left: `${img.offsetLeft + x * img.offsetWidth}px`, top: `${img.offsetTop + y * img.offsetHeight}px`, width: `${(right - x) * img.offsetWidth}px`, height: `${(bottom - y) * img.offsetHeight}px` }
    : { left: `${x * 100}%`, top: `${y * 100}%`, width: `${(right - x) * 100}%`, height: `${(bottom - y) * 100}%` })
}
function panelEntry() {
  const { page, image, box } = pick
  const known = entries.find(one => one.kind === 'panel' && samePanel(one, pick))
  if (known) return known
  const index = PANELS[image]?.findIndex(b => b.every((n, i) => Math.abs(n - box[i]) < 0.02)) ?? -1
  const script = ASKS[`${image}/${index}`] ? `${image}/${index}` : box[2] * box[3] > 0.8 && !strip ? 'page' : format === 'manga' ? 'page' : format
  const entry = newEntry({ kind: 'panel', page, image, box: [...box], script })
  entries.push(entry)
  return entry
}

/* ---------- the slip of paper ---------- */

// The limit is where you are reading. A jump does not move it until you read on from there.
const reading = () => back ?? at
const herePage = () => strip ? 'here' : `page ${reading()}`
// The line that states the limit also lifts it, for this conversation and only until the slip is closed.
function cue(entry) {
  const limit = entry.open ? 'Spoilers allowed until you close this' : `No spoilers past ${entry.kind !== 'book' && entry.page === reading() ? 'here' : herePage()}`
  const line = offlineNow || !connected ? limit : `<button class="limit" data-do="limit" aria-label="${limit}. ${entry.open ? 'Stop at your place' : 'Allow spoilers'}">${limit}</button>`
  return entry.quote && !entry.open ? `Page ${entry.page} · ${line}` : line
}
// Sample only. In the app this is a decision about the reader's own message, not a list of phrases: see companion.md.
const allows = text => /(don.?t|do not) mind (the |any )?spoilers|spoilers (are|is) (fine|ok)|^(please )?spoil (it|me)|allow spoilers/i.test(text)
const forbids = text => /\b(no|no more|without|avoid) spoilers|(don.?t|do not) spoil/i.test(text)
function slipHead(entry) {
  const shut = `<button class="icon-button" data-do="unslip" aria-label="Close">${icon('close')}</button>`
  if (entry.kind === 'book') return `<header class="about-book"><div><h2 class="heading">${file.title}</h2><p class="quiet num">${cue(entry)}</p></div>${shut}${strip ? '' : `<span class="edge" ${rtl ? 'dir="rtl"' : ''} style="--at:${reading() / file.total}" role="img" aria-label="Page ${reading()} of ${file.total}"><i></i><b></b></span>`}</header>`
  if (entry.kind === 'panel') return `<header class="about-panel">${crop(entry.image, entry.box)}<div><h2 class="heading num">${strip ? 'Episode 14' : `Page ${entry.page}`}</h2><p class="quiet num">${cue(entry)}</p></div>${shut}</header>`
  if (entry.kind === 'page') return `<header class="about-page"><div><h2 class="heading num">Page ${entry.page}</h2><p class="quiet num">${cue(entry)}</p></div>${shut}</header>`
  return `<header>${brace()}<div><h2 class="quote ${entry.kind}"><mark data-hl="${entry.hl}">${escape_(entry.quote)}</mark></h2><p class="quiet num">${cue(entry)}</p></div>${shut}</header>`
}
// Offered only when the book so far does not settle the question. It never says whether there is anything to find.
const offersPast = turn => turn.ahead && !turn.past && turn === open_?.turns.at(-1) && !offlineNow && connected
const answer = turn => turn.failed
  ? '<div class="a"><p>That did not work.</p><button class="text-button" data-do="again">Try again</button></div>'
  : turn.waiting ? `<p class="looking" role="status">${open_?.open ? 'Reading ahead' : open_?.kind === 'panel' ? 'Looking' : 'Reading back'}<i></i></p>`
    : `<div class="a">${turn.past ? `<p class="past num">Past ${turn.past}</p>` : ''}${turn.a.map(p => `<p>${linked(p)}</p>`).join('')}</div>${offersPast(turn) ? `<button class="text-button num" data-do="past">Look past ${herePage()}</button>` : ''}`
const turnHtml = turn => turn.note ? `<article class="turn own">${icon('note')}<p>${escape_(turn.note)}</p></article>` : `<article class="turn"><p class="q">${escape_(turn.q)}</p>${answer(turn)}</article>`

function suggestions(entry) {
  if (offlineNow || !connected || entry.turns.some(turn => turn.waiting || turn.failed)) return ''
  // An aside, or a question the book has not reached, is answered when it is asked and never offered.
  const left = asksFor(entry).filter(([q, , more]) => !more && !entry.turns.some(turn => turn.q === q)).slice(0, 3)
  return left.length ? `<div class="suggests">${left.map(([q]) => `<button class="suggest" data-ask="${escape_(q)}">${escape_(q)}${icon('forward')}</button>`).join('')}</div>` : ''
}
function drawSlip(scroll = false) {
  const entry = open_, draft = entry.draft ?? ''
  const line = offlineNow || !connected ? 'Write a note' : `Ask about ${entry.kind === 'book' ? 'the book' : `this ${entry.kind}`}, or write a note`
  slip.setAttribute('aria-label', entry.quote ?? (entry.kind === 'book' ? file.title : `Panel on page ${entry.page}`))
  const keep = written(entry) && !entry.turns.some(turn => turn.waiting)
  slip.innerHTML = `${slipHead(entry)}<div class="talk">${entry.turns.map(turnHtml).join('')}${suggestions(entry)}</div>
    <form class="write">${keep ? `<div class="keep">${!entry.quote ? '' : INKS.map(ink => `<button type="button" class="ink" data-entry-ink="${ink}" aria-label="Highlight in ${ink}" aria-pressed="${entry.hl === ink}"><i style="background:var(--hl-${ink})"></i></button>`).join('')}<button type="button" class="text-button" data-do="discard">Remove</button></div>` : ''}${offlineNow ? `<p class="away-line">${icon('offline')}You can ask again when you are back online.</p>` : connected ? '' : `<p class="away-line">Asking needs a connection. <a href="${address('connect')}">Connect</a></p>`}
      <label class="sr" for="line">${line}</label><textarea id="line" rows="1" placeholder="${line}" enterkeyhint="${offlineNow || !connected ? 'done' : 'send'}">${escape_(draft)}</textarea>
      <div class="send" ${draft ? '' : 'hidden'}><button type="button" class="button line small" data-do="jot">Note</button>${offlineNow || !connected ? '' : '<button class="button small">Ask</button>'}</div></form>`
  const talk = $('.talk', slip)
  talk.classList.toggle('bare', !talk.textContent.trim())
  growLine()
  if (scroll) talk.scrollTop = $$('.turn', talk).at(-1).offsetTop - talk.offsetTop - 8
  else if (written(entry)) talk.scrollTop = 0
}
function growLine() {
  const line = $('#line')
  line.style.height = 'auto'
  line.style.height = `${Math.min(132, line.scrollHeight + 2)}px`
}

function openSlip(entry) {
  hidePop()
  closePanel()
  controls(false)
  getSelection().removeAllRanges()
  open_ = entry
  if (entry.kind === 'panel' && !pick) {
    const host = hosts().find(one => one.image === entry.image && (strip || one.page === entry.page))
    if (host) { pick = { host, page: entry.page, image: entry.image, box: [...entry.box] }; drawPick() }
  }
  body.classList.add('has-slip')
  slip.hidden = false
  drawSlip()
  layoutSlip()
  drawBraces()
}
function closeSlip() {
  if (slip.hidden) return
  talking++
  const entry = open_
  entry.open = false
  entry.draft = $('#line').value.trim()
  entry.turns = entry.turns.filter(turn => !turn.waiting)
  slip.hidden = true
  slip.innerHTML = ''
  body.classList.remove('has-slip')
  if (!written(entry) && !entry.draft) forget(entry)
  open_ = null
  dropPick()
  layoutSlip()
  drawFloat(false)
  drawBraces()
}
function forget(entry) {
  entries = entries.filter(one => one !== entry)
  markOf(entry).forEach(mark => { const parent = mark.parentNode; mark.replaceWith(...mark.childNodes); parent.normalize() })
}

// Where the slip goes: over the facing page when there is one, otherwise along the bottom, and then
// the page moves up so that what you chose stays in sight.
function anchorRect() {
  const el = open_ && (open_.kind === 'panel' ? $('.pick') : markOf(open_)[0])
  if (!el) return null
  const r = el.getBoundingClientRect()
  if (r.right < 0 || r.left > innerWidth) return null
  return { left: r.left, right: r.right, top: r.top + lift, bottom: r.bottom + lift }
}
function layoutSlip() {
  const side = innerWidth >= 1000
  slip.classList.toggle('beside', side)
  slip.style.cssText = ''
  let next = 0
  const rect = anchorRect()
  if (open_ && side) {
    const left = rect && (rect.left + rect.right) / 2 > innerWidth / 2
    slip.classList.toggle('on-left', Boolean(left))
    const top = Math.max(56, Math.min((rect?.top ?? 84) - 20, innerHeight * 0.24))
    slip.style.top = `${top}px`
    slip.style.maxHeight = `${innerHeight - top - 40}px`
    // A webtoon has no facing page: use the space beside the strip.
    const free = strip ? (innerWidth - $('.strip > div').offsetWidth) / 2 - 40 : 0
    if (free > 320) Object.assign(slip.style, { width: `${Math.min(440, free)}px`, left: 'auto', right: '20px' })
  } else if (open_ && rect && !strip) {
    const top = slip.getBoundingClientRect().top
    next = Math.max(0, Math.min(rect.bottom + 18 - top, rect.top - 24))
  } else if (open_ && rect && strip) {
    const top = slip.getBoundingClientRect().top
    if (rect.bottom + 18 > top) next = Math.max(0, Math.min(rect.bottom + 18 - top, rect.top - 24))
  }
  lift = next
  stage.style.transform = lift ? `translateY(${-lift}px)` : ''
}
new ResizeObserver(() => { if (!slip.hidden && innerWidth < 1000) layoutSlip() }).observe(slip)
// Keep the writing line above the phone's keyboard.
visualViewport?.addEventListener('resize', () => {
  const keys = Math.max(0, innerHeight - visualViewport.height - visualViewport.offsetTop)
  body.style.setProperty('--keys', `${keys}px`)
  body.style.setProperty('--seen', `${visualViewport.height}px`)
  if (!slip.hidden) layoutSlip()
})

/* ---------- asking ---------- */

const wait = ms => new Promise(resolve => setTimeout(resolve, still ? Math.min(ms, 60) : ms))
async function ask(question, { stall = false, fail = false, again = null } = {}) {
  const entry = open_, mine = ++talking
  const said = question.toLowerCase(), before = entry.turns.findLast(one => one.ahead)
  // A tap on "Look past" outranks whatever the question said when it was first asked.
  if (again) entry.open = true
  else if (forbids(question)) entry.open = false
  else if (allows(question)) entry.open = true
  // "Just tell me" is about the question before it.
  const known = asksFor(entry).find(([q]) => said.includes(q.toLowerCase())) ?? (allows(question) && before ? [question, before.a, { ahead: before.ahead }] : null)
  let turn = again ?? entry.turns.find(one => one.failed && one.q === question)
  if (turn) { turn.failed = false; turn.waiting = true } else { turn = { q: question, waiting: true }; entry.turns.push(turn) }
  entry.draft = ''
  drawSlip(true)
  if (stall) return
  await wait(1100)
  if (mine !== talking || open_ !== entry) return
  turn.waiting = false
  if (fail) { turn.failed = true; return drawSlip(true) }
  turn.ahead = known?.[2]?.ahead
  turn.past = entry.open && turn.ahead ? herePage() : ''
  turn.a = turn.past ? turn.ahead : known?.[1] ?? (allows(question) ? ['Ask away.'] : forbids(question) ? [`Nothing past ${herePage()}, then.`] : ASKS.other)
  drawSlip(true)
  drawBraces()
  if (still) return
  const paragraphs = $$('.turn:last-of-type .a p', slip), words = []
  paragraphs.forEach(p => [...p.childNodes].forEach(node => {
    if (node.nodeType !== 3) { words.push(node); return }
    const pieces = node.data.split(/(?<= )/).map(text => Object.assign(document.createElement('span'), { textContent: text }))
    node.replaceWith(...pieces)
    words.push(...pieces)
  }))
  words.forEach((word, i) => word.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 220, delay: i * 26, fill: 'backwards' }))
}
function jot() {
  const text = $('#line').value.trim()
  if (!text) return
  open_.turns.push({ note: text })
  open_.draft = ''
  drawSlip(true)
  drawBraces()
}

/* ---------- the mark it leaves ---------- */

function drawBraces() {
  $$('.brace.kept').forEach(one => one.remove())
  if (flow) {
    const box = $('.book').getBoundingClientRect(), home = stage.getBoundingClientRect(), columns = count(), gap = columns === 2 ? 88 : 40
    const width = (box.width - gap * (columns - 1)) / columns
    for (const entry of entries.filter(written)) {
      const rects = markOf(entry).flatMap(mark => [...mark.getClientRects()]).filter(r => r.width > 1 && r.left > box.left - 4 && r.right < box.right + 4)
      for (let column = 0; column < columns; column++) {
        const left = box.left + column * (width + gap), mine = rects.filter(r => r.left > left - 4 && r.left < left + width + 4)
        if (!mine.length) continue
        const top = Math.min(...mine.map(r => r.top)), bottom = Math.max(...mine.map(r => r.bottom))
        stage.insertAdjacentHTML('beforeend', brace('kept'))
        Object.assign(stage.lastElementChild.style, { left: `${left - home.left - (innerWidth < 700 ? 15 : 20)}px`, top: `${top - home.top}px`, height: `${bottom - top}px` })
      }
    }
  }
  if (spread) for (const { el, page, image } of hosts()) for (const entry of entries.filter(one => one.kind === 'panel' && one.page === page && one.image === image && written(one))) {
    const [x, y, w, h] = entry.box, outer = x + w > 0.9 && x > 0.1
    el.insertAdjacentHTML('beforeend', brace(`kept on-art ${outer ? 'flip' : ''}`))
    Object.assign(el.lastElementChild.style, { left: `${(outer ? x + w + 0.008 : x - 0.03) * 100}%`, top: `${y * 100}%`, height: `${h * 100}%`, width: '2.200%' })
  }
}
let settling
const later = () => { $$('.brace.kept').forEach(one => one.remove()); clearTimeout(settling); settling = setTimeout(drawBraces, still ? 0 : 270) }
const baseShowBook = showBook, baseLayPages = layPages
showBook = function () { baseShowBook(); later() }
layPages = function () { baseLayPages(); drawPick(); drawBraces() }
if (spread) layPages()

/* ---------- contents, and everything in the margin ---------- */

const BOOK_ASKS = { book: 'mobySoFar', manga: 'harbourSoFar', comic: 'orbitSoFar', webtoon: 'laundrySoFar' }
function askBook(question = 'The story so far') {
  let entry = entries.find(one => one.kind === 'book')
  if (!entry) { entry = newEntry({ kind: 'book', script: BOOK_ASKS[format] }); entries.push(entry) }
  openSlip(entry)
  if (question && !entry.turns.some(turn => turn.q === question)) return ask(question)
}
const tabs = now => `<div class="seg" role="group" aria-label="Show"><button data-do="contents" aria-pressed="${now === 'contents'}">Contents</button><button data-do="margin" aria-pressed="${now === 'margin'}">Margin</button></div>`
const baseContents = showContents
showContents = function () {
  baseContents()
  $('.actions', panel).insertAdjacentHTML('beforebegin', tabs('contents'))
  if (!offlineNow && connected) $('.actions', panel).insertAdjacentHTML('afterbegin', `<button data-do="sofar">${icon('margin')}<span>The story so far</span></button>`)
}
// Listed by what was written first: that is why the mark is there, wherever the conversation went afterwards.
const firstLine = entry => entry.turns[0].note ?? entry.turns[0].q
function showMargin() {
  const kept = entries.filter(written).sort((a, b) => (a.kind === 'book') - (b.kind === 'book') || a.page - b.page)
  openPanel('Margin', `${heading(file.title)}${tabs('margin')}
    ${kept.length ? `<ul class="kept-list">${kept.map(entry => `<li><button data-open="${entry.id}">
      ${entry.kind === 'panel' ? crop(entry.image, entry.box) : ''}<span class="said">${entry.quote ? `<span class="quote"><mark data-hl="${entry.hl}">${escape_(entry.quote)}</mark></span>` : ''}<span class="first">${escape_(firstLine(entry))}</span></span><span class="quiet num">${strip ? '' : entry.page}</span></button></li>`).join('')}</ul>`
    : '<p class="nothing">Nothing here yet.</p>'}`, true)
}

const baseFloat = drawFloat
drawFloat = function (chip) {
  baseFloat(chip)
  if (away) float.insertAdjacentHTML('afterbegin', `<button class="chip" data-do="sofar"><span>Three weeks away · <u>The story so far</u></span></button>`)
}
let away = here === 'return'
const baseTurn = turn
turn = function (forward) { away = false; baseTurn(forward) }

/* ---------- input ---------- */

const openEntry = entry => {
  if (entry.kind !== 'book' && !strip && entry.page !== at) { returnTo = null; closePanel(); jump(entry.page) }
  if (strip && entry.kind === 'panel') {
    const img = hosts().find(host => host.image === entry.image).el
    strip.scrollTop = img.offsetTop + entry.box[1] * img.offsetHeight - 80
  }
  openSlip(entry)
}
Object.assign(ACTIONS, {
  contents: showContents,
  margin: showMargin,
  sofar: () => { away = false; askBook() },
  unslip: closeSlip,
  jot,
  limit: () => {
    open_.open = !open_.open
    open_.draft = $('#line').value
    const top = $('.talk').scrollTop
    drawSlip()
    $('.talk').scrollTop = top
    $('.limit').focus({ preventScroll: true })
  },
  past: () => { const turn = open_.turns.at(-1); ask(turn.q, { again: turn }) },
  again: () => ask(open_.turns.find(turn => turn.failed).q),
  discard: () => { const entry = open_; entry.turns = []; $('#line').value = ''; closeSlip(); forget(entry); drawBraces() },
  ask: () => openSlip(entryFromChoice()),
  note: () => { pop.className = 'sheet pop bar'; pop.innerHTML = noteForm(); place(pick ? $('.pick').getBoundingClientRect() : chosen.getBoundingClientRect()); $('#note').focus() },
  // Ask, beside the bookmark: for anyone who cannot press and hold, or does not know to.
  page: () => {
    controls(false)
    if (flow) {
      let entry = entries.find(one => one.kind === 'page' && one.page === at)
      if (!entry) { entry = newEntry({ kind: 'page', script: 'here' }); entries.push(entry) }
      return openSlip(entry)
    }
    const host = strip ? hostAt(innerWidth / 2, innerHeight / 2) : hosts()[0]
    choosePanel(host, strip ? panelAt(host, innerWidth / 2, innerHeight / 2) ?? PANELS[host.image][1] : BOX_WHOLE)
  }
})
const baseBack = ACTIONS.back
ACTIONS.back = () => { baseBack(); const entry = returnTo; returnTo = null; if (entry) { entry.open = entry.wasOpen; openSlip(entry) } }

document.addEventListener('click', event => {
  const el = event.target.closest('[data-ask], [data-cite], [data-open], [data-entry-ink], [data-first]')
  if (!el) return
  if (el.dataset.ask) ask(el.dataset.ask)
  if ('first' in el.dataset) { const question = el.textContent; openSlip(entryFromChoice()); ask(asksFor(open_).some(([q]) => q === question) ? question : asksFor(open_)[0]?.[0] ?? question) }
  if (el.dataset.cite) { const entry = open_; entry.wasOpen = entry.open; closeSlip(); jump(Number(el.dataset.cite)); returnTo = entry }
  if (el.dataset.open) openEntry(entries.find(entry => entry.id === el.dataset.open))
  if (el.dataset.entryInk) { open_.hl = el.dataset.entryInk; markOf(open_).forEach(mark => { mark.dataset.hl = open_.hl }); const top = $('.talk').scrollTop; open_.draft = $('#line').value; drawSlip(); $('.talk').scrollTop = top }
})
pop.addEventListener('submit', event => {
  event.preventDefault()
  event.stopImmediatePropagation()
  const text = $('#note').value.trim()
  if (text) entryFromChoice().turns.push({ note: text })
  dropPick()
  hidePop()
  drawBraces()
}, true)
slip.addEventListener('submit', event => {
  event.preventDefault()
  const text = $('#line').value.trim()
  if (text) offlineNow || !connected ? jot() : ask(text)
})
slip.addEventListener('input', () => { growLine(); $('.send', slip).hidden = !$('#line').value.trim() })
slip.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey && event.target.id === 'line') { event.preventDefault(); $('.write').requestSubmit() } })

// Press and hold. It never starts in the 20px edge gutter, or while a webtoon is still moving, and moving the finger cancels it.
let holding, swallow = false, dragging = null
const visual = () => Boolean(spread || strip)
document.addEventListener('pointerdown', event => {
  clearTimeout(holding)
  swallow = false
  const corner = event.target.closest?.('.corner')
  if (corner) { dragging = corner.dataset.corner; corner.setPointerCapture(event.pointerId); hidePop(); return event.stopPropagation() }
  if (!visual() || !stage.contains(event.target) || !slip.hidden || event.button) return
  const { clientX: x, clientY: y } = event
  if (x < 20 || x > innerWidth - 20 || performance.now() - scrolledAt < 80) return
  document.holdFrom = { x, y }
  holding = setTimeout(() => {
    const host = hostAt(x, y)
    if (!host) return
    swallow = true
    controls(false)
    hidePop()
    choosePanel(host, panelAt(host, x, y) ?? BOX_WHOLE)
  }, 420)
}, true)
document.addEventListener('pointermove', event => {
  if (dragging) {
    const r = pick.host.el.getBoundingClientRect()
    return moveCorner(dragging, (event.clientX - r.left) / r.width, (event.clientY - r.top) / r.height)
  }
  const from = document.holdFrom
  if (from && Math.hypot(event.clientX - from.x, event.clientY - from.y) > 10) clearTimeout(holding)
}, true)
document.addEventListener('pointercancel', () => { clearTimeout(holding); dragging = null }, true)
document.addEventListener('pointerup', event => {
  clearTimeout(holding)
  if (dragging) { dragging = null; event.stopPropagation(); return choosePanel(pick.host, pick.box) }
  if (swallow) { swallow = false; return event.stopPropagation() }
  if (!stage.contains(event.target)) return
  // Anything laid over the page is put away first.
  if (!slip.hidden) { event.stopPropagation(); if (getSelection().isCollapsed) closeSlip(); return }
  if (pick) {
    event.stopPropagation()
    const host = hostAt(event.clientX, event.clientY), box = host && panelAt(host, event.clientX, event.clientY)
    hidePop()
    if (box && !(host.image === pick.image && box.every((n, i) => Math.abs(n - pick.box[i]) < 0.02))) choosePanel(host, box)
    else dropPick()
  }
}, true)
stage.addEventListener('contextmenu', event => { if (visual()) event.preventDefault() })
stage.addEventListener('scroll', () => { clearTimeout(holding); if (pick && slip.hidden) { dropPick(); hidePop() } }, { capture: true, passive: true })
document.addEventListener('keydown', event => {
  const corner = event.target.closest?.('.corner')
  if (corner && event.key.startsWith('Arrow')) {
    event.preventDefault(); event.stopPropagation()
    const [x, y, w, h] = pick.box, id = corner.dataset.corner, by = 0.02
    return moveCorner(id, (id.includes('w') ? x : x + w) + (event.key === 'ArrowRight' ? by : event.key === 'ArrowLeft' ? -by : 0), (id.includes('n') ? y : y + h) + (event.key === 'ArrowDown' ? by : event.key === 'ArrowUp' ? -by : 0))
  }
  if (!slip.hidden && event.key === 'Escape') { event.stopPropagation(); return closeSlip() }
  if (!slip.hidden && !event.target.closest('input, textarea, button, a')) return event.stopPropagation()
  if (pick && event.key === 'Escape') { event.stopPropagation(); hidePop(); dropPick() }
  else if (pick && !event.target.closest('button, textarea')) event.stopPropagation()
}, true)
addEventListener('resize', () => requestAnimationFrame(() => { drawBraces(); if (!slip.hidden) layoutSlip() }))

/* ---------- open at the screen in the address ---------- */

function find(text) {
  const start = $('#anchor'), walker = document.createTreeWalker(flow, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode, i = node.data.indexOf(text)
    if (i < 0 || !(start.contains(node) || start.compareDocumentPosition(node) & 4)) continue
    const range = document.createRange()
    range.setStart(node, i)
    range.setEnd(node, i + text.length)
    return range
  }
}
const PASSAGE = 'a spouting fish with a horizontal tail'
const select = range => { getSelection().removeAllRanges(); getSelection().addRange(range); showBar(range) }
const settle = (script, howMany) => ASKS[script].slice(0, howMany).map(([q, a, more]) => ({ q, a, ahead: more?.ahead }))
function keepPassage(turns) {
  chosen = find(PASSAGE)
  const entry = entryFromChoice()
  entry.turns = turns
  chosen = null
  return entry
}
function keepPanel(index, turns) {
  const host = hosts()[0]
  pick = { host, page: host.page, image: host.image, box: [...PANELS[host.image][index]] }
  const entry = panelEntry()
  entry.turns = turns
  dropPick()
  return entry
}
const KEEP = list => entries.push(...list.map(entry => ({ ...entry, script: 'passage' })))
const START = {
  word: () => select(find('cogent')),
  'word-ask': () => { chosen = find('cogent'); const entry = entryFromChoice(); entry.turns = settle('cogent', 1); openSlip(entry) },
  name: () => { leafBackTo('Linnæus') },
  passage: () => select(find(PASSAGE)),
  ask: () => openSlip(keepPassage([])),
  waiting: () => { openSlip(keepPassage([])); ask('Is he being serious?', { stall: true }) },
  thread: () => openSlip(keepPassage(settle('spouting', 2))),
  aside: () => { openSlip(keepPassage([...settle('spouting', 1), ...ASKS.spouting.filter(([, , more]) => more?.aside).map(([q, a]) => ({ q, a }))])); drawSlip(true) },
  'ask-page': () => ACTIONS.page(),
  controls: () => controls(true),
  saved: () => { keepPassage(settle('spouting', 2)); drawBraces() },
  reopen: () => openSlip(keepPassage([...settle('spouting', 2), { note: 'Look up what Linnæus really said.' }])),
  offline: () => openSlip(keepPassage(settle('spouting', 2))),
  failed: () => { openSlip(keepPassage([])); ask('Is he being serious?', { fail: true }) },
  panel: () => choosePanel(hosts()[0], PANELS['manga-rain'][1]),
  'panel-ask': () => openSlip(keepPanel(1, settle('ear', 1))),
  sound: () => openSlip(keepPanel(0, settle('rain', 1))),
  'panel-saved': () => { keepPanel(1, settle('ear', 1)); keepPanel(0, settle('rain', 1)); drawBraces() },
  page: () => { controls(true); drawFloat(false) },
  comic: () => openSlip(keepPanel(4, settle('comic', 1))),
  webtoon: () => {
    strip.scrollTop = $('.strip img').offsetHeight * 0.62
    const host = hosts()[0], entry = newEntry({ kind: 'panel', image: host.image, box: PANELS['webtoon-1'][2], script: 'webtoon', turns: settle('webtoon', 1) })
    entries.push(entry)
    requestAnimationFrame(() => requestAnimationFrame(() => openSlip(entry)))
  },
  return: () => drawFloat(false),
  contents: () => { controls(true); showContents() },
  'so-far': () => { const entry = newEntry({ kind: 'book', script: 'mobySoFar', turns: settle('mobySoFar', 1) }); entries.push(entry); openSlip(entry) },
  ahead: () => { const entry = newEntry({ kind: 'book', script: 'mobySoFar', turns: settle('mobySoFar', 3).slice(1) }); entries.push(entry); openSlip(entry); drawSlip(true) },
  spoilers: () => {
    const [, who, whale] = settle('mobySoFar', 3), entry = newEntry({ kind: 'book', script: 'mobySoFar', open: true, turns: [who, whale, { q: 'I don’t mind spoilers, just tell me', a: whale.ahead, ahead: whale.ahead, past: herePage() }] })
    entries.push(entry)
    openSlip(entry)
    drawSlip(true)
  },
  allowed: () => { openSlip(keepPassage(settle('spouting', 1))); ACTIONS.limit(); document.activeElement.blur() },
  margin: () => { KEEP(KEPT.book); keepPassage(settle('spouting', 2)); drawBraces(); controls(true); showMargin() },
  'margin-manga': () => { KEEP(KEPT.manga); keepPanel(0, settle('rain', 1)); keepPanel(1, settle('ear', 1)); drawBraces(); controls(true); showMargin() },
  unset: () => openSlip(keepPassage([]))
}
// The name sits a page or two back, wherever this screen's type puts it.
function leafBackTo(text) {
  const walker = document.createTreeWalker(flow, NodeFilter.SHOW_TEXT)
  flow.style.transition = 'none'
  while (walker.nextNode()) {
    const i = walker.currentNode.data.indexOf('Above, ' + text)
    if (i < 0) continue
    const range = document.createRange()
    range.setStart(walker.currentNode, i + 7)
    range.setEnd(walker.currentNode, i + 7 + text.length)
    const seen = () => { const r = range.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth }
    while (!seen() && at > 1) { at -= count(); showBook(); drawPlace() }
    return select(range)
  }
}

const pictures = (file.images ?? []).map(name => { const image = new Image(); image.src = `art/pages/${name}.webp`; return image.decode().catch(() => {}) })
Promise.all([document.fonts.ready, ...pictures]).then(() => requestAnimationFrame(() => requestAnimationFrame(() => {
  topBar.querySelector('a').href = address('')
  START[here]?.()
  thumbIndex()
  setTimeout(() => { body.dataset.companion = 'ready' }, 80)
})))
