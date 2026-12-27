// The reader, as a design showcase: real pagination, turning, scrubbing and scrolling over sample files.
// States: ?format=book|manga|webtoon|comic ?demo=1 ?state=controls|appearance|contents|footnote|highlight|note|jump|guided|drop|dropped|refused|qr
// Gestures follow packages/core/interaction-contract.ts, and verify.mjs compares them with it.
startTheme()

const stage = $('#stage'), panel = $('#panel'), pop = $('#pop'), body = document.body
const topBar = $('.hud.top'), bottomBar = $('.hud.bottom'), float = $('#float'), ribbon = $('.ribbon')
const demo = params.has('demo')

const FILES = {
  book: { title: 'Moby-Dick', part: 'Chapter 32, Cetology', page: 112, total: 635, noun: 'chapter', end: 122,
    parts: [['Loomings', 1], ['The Spouter-Inn', 11], ['The Sermon', 42], ['The Ship', 70], ['Ahab', 104], ['Cetology', 109], ['The Quarter-Deck', 138], ['The Whiteness of the Whale', 163], ['Stubb Kills a Whale', 247], ['The Grand Armada', 335], ['Ahab’s Leg', 408], ['The Symphony', 471], ['The Chase', 540], ['Epilogue', 634]] },
  manga: { title: 'Harbour Cat', part: 'Volume 3, chapter 12', page: 48, total: 192, noun: 'chapter', end: 56, images: ['manga-1', 'manga-2'], rtl: true, grey: true,
    parts: [['Chapter 10', 1], ['Chapter 11', 23], ['Chapter 12', 41], ['Chapter 13', 57], ['Chapter 14', 84], ['Chapter 15', 109], ['Chapter 16', 138], ['Chapter 17', 166]] },
  comic: { title: 'Low Orbit', part: 'Issue 2', page: 9, total: 24, noun: 'issue', end: 24, images: ['comic-1', 'comic-2'],
    parts: [['Cover', 1], ['First light', 2], ['The dome', 8], ['Re-entry', 17]] },
  webtoon: { title: 'Moonlit Laundry', part: 'Episode 14', page: 0, total: 100, strip: true, parts: [['Episode 12', 0], ['Episode 13', 0], ['Episode 14', 0], ['Episode 15', 0]] }
}

let format, file, at, rtl, guided = false, focus = 0, anchor, night = true, back = null, size = 19, face = 'literata', marked = false, dual = true, strayed = 0
let flow, strip, spread

const theme = () => document.documentElement.dataset.theme
const wide = () => innerWidth >= 700 && innerWidth > innerHeight
const count = () => format === 'book' ? (wide() ? 2 : 1) : file.images && wide() && !guided && dual ? 2 : 1
const label = n => file.strip ? `${n}%` : `Page ${n}`
const partAt = n => file.strip ? file.part : file.parts.findLast(([, start]) => start <= n)[0]

/* ---------- the page ---------- */

function open(next) {
  closePanel()
  format = next in FILES ? next : 'book'
  file = FILES[format]
  at = file.page
  rtl = Boolean(file.rtl)
  guided = false
  focus = 0
  back = null
  marked = false
  flow = strip = spread = null
  stage.className = `is-${format}`
  stage.innerHTML = ''
  document.title = `${file.title} · Readwan`
  if (format === 'book') openBook()
  else if (file.strip) openStrip()
  else openPages()
  drawHud()
  drawFloat(rtl)
  drawDemo()
}

function openBook() {
  stage.innerHTML = `<div class="book"><article class="flow" lang="en"><header><span>${CHAPTER.number}</span><h1>${CHAPTER.title}</h1></header>${CHAPTER.html}</article></div><div class="folio"></div>`
  flow = $('.flow')
  layBook()
  document.fonts.ready.then(() => format === 'book' && layBook())
}
// Page 112 is wherever the anchor paragraph falls, so changing the type never loses the place.
function layBook() {
  const columns = count(), box = $('.book'), gap = columns === 2 ? 88 : 40
  stage.classList.toggle('two', columns === 2)
  flow.style.cssText = `--read-size:${size}px;column-gap:${gap}px;column-width:${(box.clientWidth - gap * (columns - 1)) / columns}px;transform:none;transition:none`
  const step = box.clientWidth + gap
  const x = $('#anchor').getClientRects()[0].left - box.getBoundingClientRect().left
  anchor = { step, screen: Math.floor(x / step + 0.01), screens: Math.max(1, Math.round((flow.scrollWidth + gap) / step)) }
  showBook()
  flow.offsetWidth
  flow.style.transition = ''
}
function showBook() {
  const wanted = anchor.screen + Math.round((at - file.page) / count())
  const screen = ((wanted % anchor.screens) + anchor.screens) % anchor.screens
  flow.style.transform = `translateX(${-screen * anchor.step}px)`
  $('.folio').innerHTML = count() === 2 ? `<span>${at}</span><span>${at + 1}</span>` : `<span>${at}</span>`
}

function openPages() {
  stage.innerHTML = '<div class="spread"></div>'
  spread = $('.spread')
  layPages()
}
function layPages() {
  const n = count(), height = Math.min(stage.clientHeight, stage.clientWidth / n * 1.5), width = height / 1.5
  const names = Array.from({ length: n }, (_, i) => file.images[(((at - file.page + i) % 2) + 2) % 2])
  spread.dir = rtl ? 'rtl' : 'ltr'
  spread.innerHTML = names.map((name, i) => `<div class="leaf" style="width:${width}px;height:${height}px"><img src="art/pages/${name}.webp" alt="${file.title}, page ${at + i}" draggable="false">${guided ? '<div class="focus"></div>' : ''}</div>`).join('')
  const oled = theme() === 'oled-dark'
  spread.classList.toggle('night', oled && night && Boolean(file.grey))
  spread.classList.toggle('dim', oled && !file.grey)
  spread.style.transform = 'none'
  if (guided) showPanel(names[0], width, height)
}
function showPanel(name, width, height) {
  const boxes = PANELS[name]
  focus = Math.min(Math.max(focus, 0), boxes.length - 1)
  const [x, y, w, h] = boxes[focus], leaf = $('.leaf')
  Object.assign($('.focus').style, { left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` })
  const scale = Math.min((stage.clientWidth - 20) / (w * width), (stage.clientHeight - 90) / (h * height))
  const cx = leaf.offsetLeft + (x + w / 2) * width, cy = leaf.offsetTop + (y + h / 2) * height
  spread.style.transform = `translate(${spread.clientWidth / 2 - cx * scale}px, ${spread.clientHeight / 2 - cy * scale}px) scale(${scale})`
}

function openStrip() {
  stage.innerHTML = `<div class="strip" tabindex="0" aria-label="${file.part}"><div><img src="art/pages/webtoon-1.webp" width="724" height="2172" alt=""><img src="art/pages/webtoon-2.webp" width="724" height="2600" alt=""></div>
    <section class="fin"><h2 class="heading">Episode 15</h2><button class="button" data-do="episode">Next episode</button></section></div>`
  strip = $('.strip')
  layStrip()
  strip.addEventListener('scroll', () => { at = stripAt(); drawPlace() }, { passive: true })
  const start = Number(params.get('at') ?? 0)
  if (start) requestAnimationFrame(() => { strip.scrollTop = start / 100 * stripEnd() })
}
// Same numbers as resolveFitPolicy.
function layStrip() {
  const phone = Math.min(innerWidth, innerHeight) < 600
  const width = phone && innerHeight >= innerWidth ? innerWidth : Math.min(innerWidth, Math.max(480, Math.min(800, Math.round(Math.min(innerWidth, innerHeight * 0.6)))))
  strip.style.setProperty('--strip', `${width}px`)
  strip.classList.toggle('dim', theme() === 'oled-dark')
}
const stripEnd = () => Math.max(1, $('.strip > div').offsetHeight - strip.clientHeight)
const stripAt = () => Math.min(100, Math.round(strip.scrollTop / stripEnd() * 100))

function lay() {
  if (flow) layBook()
  if (spread) layPages()
  if (strip) layStrip()
}

function turn(forward) {
  hidePop()
  if (strip) return
  if (guided) {
    const boxes = PANELS[file.images[(((at - file.page) % 2) + 2) % 2]]
    if (forward ? focus < boxes.length - 1 : focus > 0) { focus += forward ? 1 : -1; layPages(); return }
    focus = forward ? 0 : 99
  }
  go(at + (forward ? count() : -count()))
  if (back !== null && ++strayed === 3) back = null
  drawFloat(false)
}
function go(page) {
  at = Math.min(file.total, Math.max(file.strip ? 0 : 1, page))
  if (flow) showBook()
  if (spread) layPages()
  if (strip) strip.scrollTop = at / 100 * stripEnd()
  drawPlace()
}
function jump(page) {
  if (page === at) return
  back ??= at // several jumps still lead back to where you were reading
  strayed = 0
  if (page === back) back = null
  go(page)
  drawFloat(false)
}

/* ---------- controls ---------- */

const controls = on => {
  body.classList.toggle('controls', on)
  topBar.inert = bottomBar.inert = !on
  $('#reveal').hidden = on
}

function drawHud() {
  topBar.innerHTML = `<a class="icon-button" href="home.html" aria-label="Back to your library">${icon('back')}</a>
    <button class="title" data-do="contents"><strong>${file.title}</strong><span id="part"></span></button>
    <span class="tools"><button class="icon-button" data-do="mark" aria-label="Bookmark" aria-pressed="false">${icon('bookmark')}</button><button class="icon-button aa" data-do="appearance" aria-label="Appearance">Aa</button></span>`
  bottomBar.innerHTML = `<div class="scrub"><span class="edge" ${rtl ? 'dir="rtl"' : ''}><i></i>${file.strip ? '' : file.parts.slice(1).map(([, start]) => `<span class="tick" style="--t:${start / file.total}"></span>`).join('')}<b></b></span>
    <input type="range" min="${file.strip ? 0 : 1}" max="${file.total}" ${rtl ? 'dir="rtl"' : ''} aria-label="Place in ${file.strip ? 'episode' : 'book'}"><output hidden></output></div><p class="scrub-label num"><span id="where"></span><span id="left"></span></p>`
  const range = $('.scrub input'), bubble = $('.scrub output')
  range.addEventListener('input', () => {
    const n = Number(range.value), share = (n - range.min) / (range.max - range.min)
    $('.scrub .edge').style.setProperty('--at', share)
    bubble.hidden = false
    bubble.textContent = file.strip ? `${n}%` : `${label(n)} · ${partAt(n)}`
    const width = $('.scrub').clientWidth, x = (rtl ? 1 - share : share) * width
    bubble.style.left = `${Math.min(width - bubble.offsetWidth, Math.max(0, x - bubble.offsetWidth / 2))}px`
  })
  range.addEventListener('change', () => { bubble.hidden = true; jump(Number(range.value)) })
  drawPlace()
}
function drawPlace() {
  const range = $('.scrub input')
  range.value = at
  range.setAttribute('aria-valuetext', file.strip ? `${at}%` : `${label(at)} of ${file.total}`)
  $('.scrub .edge').style.setProperty('--at', (at - range.min) / (range.max - range.min))
  $('#part').textContent = at === file.page || file.strip ? file.part : partAt(at)
  $('#where').textContent = file.strip ? `${at}% of episode 14` : `${label(at)} of ${file.total}`
  const remaining = file.end - at
  $('#left').textContent = !file.strip && remaining > 0 && at >= file.page - 3 ? `${remaining} ${remaining === 1 ? 'page' : 'pages'} left in ${file.noun}` : ''
  const isMarked = marked === at
  ribbon.hidden = !isMarked
  $('[data-do="mark"]').setAttribute('aria-pressed', isMarked)
  $('[data-do="mark"]').classList.toggle('on-mark', isMarked)
}
function drawFloat(chip) {
  float.innerHTML = (chip ? `<button class="chip" data-do="direction"><span>Reading ${rtl ? 'right to left' : 'left to right'} · <u>Change</u></span></button>` : '') +
    (back !== null ? `<button class="chip" data-do="back">${icon('return')}Back to ${file.strip ? `${back}%` : `p. ${back}`}</button>` : '')
}

const segment = (name, choices, chosen) => `<div class="seg" role="group" aria-label="${name}">${choices.map(([value, text]) => `<button data-${name.toLowerCase()}="${value}" aria-pressed="${value === chosen}">${text}</button>`).join('')}</div>`
const toggle = (name, text, on) => `<div class="setting"><span id="l-${name}">${text}</span><button class="switch" role="switch" data-do="${name}" aria-checked="${on}" aria-labelledby="l-${name}"></button></div>`
const heading = text => `<header><h2 class="heading">${text}</h2><button class="icon-button" data-do="close" aria-label="Close">${icon('close')}</button></header>`

function showAppearance() {
  const themes = [['paper', 'Paper'], ['warm', 'Warm'], ['sepia', 'Sepia'], ['oled-dark', 'Dark']]
  const faces = [['literata', 'Literata'], ['newsreader', 'Newsreader'], ['atkinson', 'Atkinson'], ['inter', 'Inter']]
  const pages = Boolean(file.images)
  openPanel('Appearance', `${heading('Appearance')}
    <div class="group swatches" role="group" aria-label="Theme">${themes.map(([id, name]) => `<button data-set-theme="${id}" aria-pressed="${id === theme()}"><i data-theme="${id}">Aa</i>${name}</button>`).join('')}</div>
    ${format === 'book' ? `<div class="group faces" role="group" aria-label="Typeface">${faces.map(([id, name]) => `<button data-face="${id}" data-set-face="${id}" aria-pressed="${id === face}">${name}</button>`).join('')}</div>
      <div class="setting"><span>Text size</span><span class="stepper"><button data-do="smaller" aria-label="Smaller text">A</button><output>${size}</output><button data-do="larger" aria-label="Larger text">A</button></span></div>` : ''}
    ${pages ? `${toggle('guided', 'Panel by panel', guided)}${wide() && !guided ? toggle('dual', 'Two pages', dual) : ''}
      <div class="setting"><span>Reading ${rtl ? 'right to left' : 'left to right'}</span><button class="text-button" data-do="direction">Change</button></div>` : ''}
    ${file.grey && theme() === 'oled-dark' ? toggle('night', 'Night ink', night) : ''}`)
}
function showContents() {
  const current = partAt(at)
  openPanel(file.title, `${heading(file.title)}
    <div class="actions"><button data-do="save">${icon('saved')}<span>Save on this device</span></button>${format === 'book' ? `<button data-do="sent">${icon('kindle')}<span>Send to Kindle</span></button><button data-do="opened">${icon('books')}<span>Open in Apple Books</span></button>` : ''}</div>
    <div class="group toc">${file.parts.map(([name, start]) => `<button data-page="${start}" ${name === current ? 'aria-current="true"' : ''}><span>${name}</span>${file.strip ? '' : `<span class="quiet num">${start}</span>`}</button>`).join('')}</div>`, true)
  $('.toc [aria-current]')?.scrollIntoView({ block: 'nearest' })
}
function openPanel(name, html, left = false) {
  hidePop()
  panel.setAttribute('aria-label', name)
  panel.classList.toggle('left', left)
  panel.innerHTML = html
  panel.hidden = false
  body.classList.add('has-panel')
}
function closePanel() {
  panel.hidden = true
  body.classList.remove('has-panel')
}

/* ---------- footnotes and highlights ---------- */

function place(rect, below = true) {
  const box = pop.getBoundingClientRect(), edge = 12
  const under = rect.bottom + 10, over = rect.top - box.height - 10
  const y = (below && under + box.height < innerHeight - edge) || over < edge ? Math.min(under, innerHeight - box.height - edge) : over
  pop.style.left = `${Math.min(innerWidth - box.width - edge, Math.max(edge, rect.left + rect.width / 2 - box.width / 2))}px`
  pop.style.top = `${y}px`
}
function showNote(marker) {
  marker.setAttribute('aria-expanded', 'true')
  pop.className = 'sheet pop foot'
  pop.setAttribute('role', 'note')
  pop.innerHTML = `<header>Footnote<button class="icon-button" data-do="unpop" aria-label="Close">${icon('close')}</button></header><p>${CHAPTER.note}</p>`
  pop.hidden = false
  place(marker.getBoundingClientRect())
}
function hidePop() {
  pop.hidden = true
  $$('.fn[aria-expanded="true"]').forEach(marker => marker.setAttribute('aria-expanded', 'false'))
  chosen = null
}

const INKS = ['straw', 'sage', 'slate', 'rose']
let chosen = null // the live selection, or a highlight already on the page
function showBar(target, note = false) {
  chosen = target
  const existing = target instanceof Element ? target : null
  pop.className = 'sheet pop bar'
  pop.setAttribute('role', 'toolbar')
  pop.setAttribute('aria-label', 'Highlight')
  pop.innerHTML = note
    ? `<form><label class="sr" for="note">Note</label><textarea id="note" placeholder="Your note">${existing?.dataset.note ?? ''}</textarea><button class="button small">Save note</button></form>`
    : `<div class="inks">${INKS.map(ink => `<button class="ink" data-ink="${ink}" aria-label="Highlight in ${ink}" aria-pressed="${existing?.dataset.hl === ink}"><i style="background:var(--hl-${ink})"></i></button>`).join('')}<button class="text" data-do="note">Note</button>${existing ? '<button class="text" data-do="unmark">Remove</button>' : ''}</div>`
  pop.hidden = false
  place((existing ?? target).getBoundingClientRect())
}
function highlight(ink) {
  if (chosen instanceof Element) { chosen.dataset.hl = ink; return chosen }
  const mark = document.createElement('mark')
  mark.dataset.hl = ink
  mark.append(chosen.extractContents())
  chosen.insertNode(mark)
  getSelection().removeAllRanges()
  return mark
}
document.addEventListener('selectionchange', () => {
  clearTimeout(document.selecting)
  document.selecting = setTimeout(() => {
    const selection = getSelection()
    if (!flow || selection.isCollapsed || !flow.contains(selection.anchorNode)) return
    const range = selection.getRangeAt(0)
    // Two paragraphs would need two anchors; the showcase keeps to one.
    if (range.commonAncestorContainer.nodeType === 3 || range.commonAncestorContainer.closest('p')) showBar(range)
  }, 180)
})

/* ---------- demo ---------- */

function drawDemo() {
  const bar = $('.demo')
  bar.hidden = !demo
  body.classList.toggle('has-demo', demo)
  if (!demo) return
  const picker = '<input class="sr" type="file" data-file accept=".epub,.pdf,.cbz">'
  bar.innerHTML = `<span class="wordmark wide">Readwan</span>${segment('Format', [['manga', 'Manga'], ['webtoon', 'Webtoon'], ['comic', 'Comic'], ['book', 'Book']], format)}
    <label class="icon-button narrow" tabindex="0" aria-label="Open your own file">${icon('file')}${picker}</label>
    <label class="button line small wide" tabindex="0">Open your own file${picker}</label><button class="button line small wide" data-do="qr">Try on your phone</button>`
}
const drop = $('.drop')
function showDrop(html) { drop.innerHTML = html; drop.hidden = false }
function openFile(name) {
  const known = /\.(epub|pdf|cbz)$/i.test(name)
  showDrop(known ? '<h2 class="display">Opening</h2><p id="name"></p><p class="quiet">It stays on this device.</p><button class="text-button" data-do="undrop">Cancel</button>'
    : '<h2 class="display">Readwan cannot open this file</h2><p id="name"></p><p>Try an EPUB, PDF or CBZ file.</p><button class="button" data-do="undrop">Close</button>')
  $('#name').textContent = name
}
function showQr() {
  const dialog = $('#dialog')
  dialog.setAttribute('aria-label', 'Try on your phone')
  dialog.innerHTML = `<div class="qr"><header><h2 class="heading">Try on your phone</h2><button class="icon-button" data-do="unqr" aria-label="Close">${icon('close')}</button></header>
    <img src="art/demo-qr.svg" alt="Code to scan with your phone’s camera"><div class="copy"><span><small>Address</small><b>readwan.example/<wbr>demo</b></span><button class="button line small" data-copy="https://readwan.example/demo" aria-label="Copy address">Copy</button></div></div>`
  dialog.showModal()
}
if (demo) {
  addEventListener('dragover', event => { event.preventDefault(); if (drop.hidden) showDrop('<h2 class="display">Drop to open</h2><p>EPUB, PDF or CBZ</p>') })
  addEventListener('dragleave', event => { if (!event.relatedTarget) drop.hidden = true })
  addEventListener('drop', event => { event.preventDefault(); const dropped = event.dataTransfer.files[0]; dropped ? openFile(dropped.name) : drop.hidden = true })
  addEventListener('change', event => { if (event.target.matches('[data-file]') && event.target.files[0]) openFile(event.target.files[0].name) })
}

/* ---------- input ---------- */

const done = (button, text) => { button.querySelector('span').textContent = text }
const ACTIONS = {
  contents: showContents,
  appearance: showAppearance,
  close: closePanel,
  mark: () => { marked = marked === at ? false : at; drawPlace() },
  back: () => { const page = back; back = null; go(page); drawFloat(false) },
  direction: () => { rtl = !rtl; focus = 0; lay(); drawHud(); if (!panel.hidden) showAppearance(); drawFloat(panel.hidden) },
  guided: () => { guided = !guided; focus = 0; layPages(); drawFloat(false); showAppearance() },
  dual: () => { dual = !dual; layPages(); showAppearance() },
  night: () => { night = !night; layPages(); showAppearance() },
  smaller: () => { size = Math.max(14, size - 1); layBook(); showAppearance() },
  larger: () => { size = Math.min(32, size + 1); layBook(); showAppearance() },
  unpop: hidePop,
  note: () => showBar(chosen instanceof Element ? chosen : highlight('straw'), true),
  unmark: () => { chosen.replaceWith(...chosen.childNodes); hidePop() },
  save: button => done(button, 'Saved on this device'),
  sent: button => done(button, 'Sent to Kindle'),
  opened: button => done(button, 'Opened in Apple Books'),
  episode: () => { strip.scrollTop = 0 },
  qr: showQr,
  unqr: () => $('#dialog').close(),
  undrop: () => { drop.hidden = true }
}
document.addEventListener('click', event => {
  const button = event.target.closest('button, a')
  if (!button) return
  const { do: action, setTheme: newTheme, setFace: newFace, ink, page, format: newFormat } = button.dataset
  if (action) ACTIONS[action](button)
  if (newTheme) { keepTheme(newTheme); lay(); showAppearance() }
  if (newFace) { face = newFace; document.documentElement.dataset.face = face; layBook(); showAppearance() }
  if (ink) { highlight(ink); hidePop() }
  if (page !== undefined) { closePanel(); if (!file.strip) jump(Number(page)) }
  if (newFormat) { controls(false); open(newFormat) }
})
pop.addEventListener('submit', event => {
  event.preventDefault()
  chosen.dataset.note = $('#note').value.trim()
  chosen.classList.toggle('noted', Boolean(chosen.dataset.note))
  hidePop()
})
$('#reveal').addEventListener('click', () => controls(true))

let press = null, scrolledAt = 0
stage.addEventListener('scroll', () => { scrolledAt = performance.now() }, { capture: true, passive: true })
stage.addEventListener('pointerdown', event => { press = { x: event.clientX, y: event.clientY, moving: performance.now() - scrolledAt < 80 } })
stage.addEventListener('pointercancel', () => { press = null })
stage.addEventListener('pointerup', event => {
  if (!press) return
  const start = press, dx = event.clientX - start.x, dy = event.clientY - start.y
  press = null
  if (event.target.closest('button, a') && !event.target.closest('.fn')) return
  const gutter = 20, inGutter = start.x < gutter || start.x > innerWidth - gutter
  // Anything laid over the page is put away first.
  if (!panel.hidden) return closePanel()
  if (!pop.hidden && !chosen) return hidePop()
  if (!getSelection().isCollapsed) return
  if (!pop.hidden) return hidePop()
  if (Math.hypot(dx, dy) > 10) {
    if (!strip && !inGutter && Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) turn(rtl ? dx > 0 : dx < 0)
    return
  }
  if (start.moving && strip) return
  const marker = event.target.closest('.fn'), mark = event.target.closest('mark')
  if (marker) return showNote(marker)
  if (mark) return showBar(mark)
  if (strip) return controls(!body.classList.contains('controls'))
  if (inGutter) return
  const zone = start.x < innerWidth / 3 ? 'left' : start.x > innerWidth * 2 / 3 ? 'right' : 'center'
  if (zone === 'center') return controls(!body.classList.contains('controls'))
  turn((zone === 'left') === rtl)
})
addEventListener('keydown', event => {
  if (event.target.matches('input, textarea') || $('#dialog').open) return
  if (event.key === 'Escape') {
    if (!drop.hidden) drop.hidden = true
    else if (!panel.hidden) closePanel()
    else if (!pop.hidden) hidePop()
    else controls(!body.classList.contains('controls'))
  } else if (event.target.matches('button, a')) return
  else if (pop.hidden && event.key === ' ' && !strip) { event.preventDefault(); turn(true) }
  else if (pop.hidden && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) turn((event.key === 'ArrowLeft') === rtl)
})
let resizing
addEventListener('resize', () => { cancelAnimationFrame(resizing); resizing = requestAnimationFrame(lay) })

/* ---------- open at the state in the address ---------- */

if (params.get('face')) { face = params.get('face'); document.documentElement.dataset.face = face }
open(params.get('format'))
document.fonts.ready.then(() => requestAnimationFrame(() => {
  const state = params.get('state')
  const phrase = () => { const em = $('#anchor em'), range = document.createRange(); range.selectNodeContents(em); return range }
  const states = {
    controls: () => { marked = at; controls(true); drawPlace(); drawFloat(false) },
    appearance: () => { controls(true); showAppearance() },
    contents: () => { controls(true); showContents() },
    footnote: () => {
      const seen = () => { const box = $('.fn').getBoundingClientRect(); return box.left >= 0 && box.right <= innerWidth }
      flow.style.transition = 'none'
      while (!seen() && at < file.total) go(at + count())
      showNote($('.fn'))
    },
    highlight: () => { const range = phrase(); getSelection().addRange(range); showBar(range) },
    note: () => { chosen = phrase(); showBar(highlight('sage'), true) },
    jump: () => { controls(true); jump(file.strip ? 80 : Math.min(file.total, file.page * 2 + 23)) },
    guided: () => { guided = true; layPages(); drawFloat(false) },
    drop: () => showDrop('<h2 class="display">Drop to open</h2><p>EPUB, PDF or CBZ</p>'),
    dropped: () => openFile('The Voyage Out.epub'),
    refused: () => openFile('holiday-photos.mobi'),
    qr: showQr
  }
  states[state]?.()
  body.dataset.ready = 'true'
}))
