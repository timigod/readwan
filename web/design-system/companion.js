// The companion prototype: word look-ups, conversations in the margin, and who answers them.
// ?go=<screen> opens any screen below. ?bare=1 hides the review tools. ?theme=<theme> picks the paper.
// On a wide window this file frames the prototype at phone, tablet and desktop size; anywhere else it is the prototype.

const JOURNEYS = [
  ['Words', [
    ['word', 'Look up a word', { format: 'book' }],
    ['word-ask', 'What it means here', { format: 'book' }],
    ['name', 'A name, not a word', { format: 'book' }]
  ]],
  ['Passages', [
    ['passage', 'Choose a passage', { format: 'book' }],
    ['ask', 'Ask about it', { format: 'book' }],
    ['waiting', 'Waiting for an answer', { format: 'book' }],
    ['thread', 'A conversation', { format: 'book' }],
    ['aside', 'When talk wanders off', { format: 'book' }],
    ['saved', 'The mark it leaves', { format: 'book' }],
    ['reopen', 'Open it again', { format: 'book' }],
    ['offline', 'Offline', { format: 'book' }],
    ['failed', 'No answer', { format: 'book' }],
    ['controls', 'Ask, beside the bookmark', { format: 'book' }],
    ['ask-page', 'Ask about the page', { format: 'book' }]
  ]],
  ['Panels', [
    ['panel', 'Hold a panel', { format: 'manga' }],
    ['panel-ask', 'Ask about a detail', { format: 'manga' }],
    ['sound', 'Read a sound', { format: 'manga' }],
    ['panel-saved', 'The mark it leaves', { format: 'manga' }],
    ['page', 'Without holding', { format: 'manga' }],
    ['comic', 'A comic', { format: 'comic' }],
    ['webtoon', 'A webtoon', { format: 'webtoon' }]
  ]],
  ['The book so far', [
    ['return', 'Back after three weeks', { format: 'book' }],
    ['contents', 'From the contents', { format: 'book' }],
    ['so-far', 'The story so far', { format: 'book' }],
    ['ahead', 'Asking too far ahead', { format: 'book' }],
    ['spoilers', 'Asking for spoilers', { format: 'book' }],
    ['allowed', 'Tapping “No spoilers”', { format: 'book' }],
    ['margin', 'Everything in the margin', { format: 'book' }],
    ['margin-manga', 'A manga’s margin', { format: 'manga' }]
  ]],
  ['Who answers', [
    ['unset', 'Nothing connected yet', { format: 'book' }],
    ['account', 'Account'],
    ['shared', 'Using a friend’s connection'],
    ['connect', 'Connect your own'],
    ['signin', 'Sign in to an account'],
    ['key', 'Use a key'],
    ['local', 'Use your own computer'],
    ['model', 'Choose your model'],
    ['owner', 'Connected'],
    ['friends', 'Share with friends'],
    ['friends-model', 'Choose the model for friends']
  ]]
]
const SCREENS = JOURNEYS.flatMap(([, list]) => list)
const here = params.get('go')
const screen = SCREENS.find(([id]) => id === here)
const bare = params.has('bare')
const NAMES = [['paper', 'Paper'], ['warm', 'Warm'], ['sepia', 'Sepia'], ['oled-dark', 'Dark']]
const themeNow = () => document.documentElement.dataset.theme
const address = (id, extra = '') => `companion.html?${id ? `go=${id}&` : ''}theme=${themeNow()}${bare ? '&bare=1' : ''}${extra}`
const brace = (cls = '') => `<svg class="brace ${cls}" viewBox="0 0 8 40" preserveAspectRatio="none" aria-hidden="true"><path d="M7.500 .5C3.500 .5 4.500 6 4.500 11S4.500 19 .8 20C4.500 21 4.500 24 4.500 29S3.500 39.500 7.500 39.500"/></svg>`
const themePicker = () => `<div class="seg themes" role="group" aria-label="Theme">${NAMES.map(([id, name]) => `<button data-paper="${id}" aria-pressed="${id === themeNow()}">${name}</button>`).join('')}</div>`
const escape_ = text => text.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)
const journeyList = () => JOURNEYS.map(([name, list]) => `<section><h2>${name}</h2><ul>${list.map(([id, label]) => `<li><a href="${address(id)}" data-go="${id}" ${id === here ? 'aria-current="page"' : ''}>${label}</a></li>`).join('')}</ul></section>`).join('')

startTheme()
if (params.has('theme')) keepTheme(params.get('theme'))

const framed = innerWidth >= 1000 && !bare && window.top === window
if (framed) stageView()
else if (screen?.[2]) readerView()
else if (screen) settingsView()
else indexView()

/* ---------- review tools: not part of the product ---------- */

function stageView() {
  const SIZES = { phone: ['Phone', 390, 844], tablet: ['iPad', 768, 1024], desktop: ['Desktop', 1280, 820] }
  let size = params.get('size') in SIZES ? params.get('size') : 'phone', current = screen?.[0] ?? 'word'
  document.body.className = 'review'
  document.body.innerHTML = `<header><span class="wordmark">Readwan</span><div class="seg" role="group" aria-label="Size">${Object.entries(SIZES).map(([id, [name]]) => `<button data-size="${id}">${name}</button>`).join('')}</div><div id="papers"></div></header>
    <nav aria-label="Screens">${journeyList()}</nav><main><div class="device"><iframe title="Prototype"></iframe></div></main>`
  const frame = $('iframe'), device = $('.device')
  const fit = () => {
    const [, w, h] = SIZES[size], room = $('.review main')
    const scale = Math.min(1, (room.clientWidth - 48) / w, (room.clientHeight - 48) / h)
    Object.assign(frame.style, { width: `${w}px`, height: `${h}px`, transform: `scale(${scale})` })
    Object.assign(device.style, { width: `${w * scale}px`, height: `${h * scale}px` })
  }
  const draw = load => {
    $('#papers').innerHTML = themePicker()
    $$('[data-size]').forEach(b => b.setAttribute('aria-pressed', b.dataset.size === size))
    $$('nav [data-go]').forEach(a => a.dataset.go === current ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'))
    fit()
    if (load) frame.src = `companion.html?go=${current}&theme=${themeNow()}&bare=1`
    try { history.replaceState(null, '', `companion.html?go=${current}&size=${size}&theme=${themeNow()}`) } catch {}
  }
  document.addEventListener('click', event => {
    const el = event.target.closest('[data-go], [data-size], [data-paper]')
    if (!el) return
    event.preventDefault()
    if (el.dataset.go) current = el.dataset.go
    if (el.dataset.size) size = el.dataset.size
    if (el.dataset.paper) keepTheme(el.dataset.paper)
    draw(true)
  })
  addEventListener('resize', fit)
  draw(true)
  document.body.dataset.companion = 'ready'
}

function indexView() {
  document.body.className = 'plain'
  document.body.innerHTML = `<div class="shell solo"><main class="scroll"><div class="wrap journeys"><h1 class="display">In the margin</h1><p>Press and hold a word, a passage or a panel.</p>${themePicker()}${journeyList()}</div></main></div>`
  bindPapers()
  document.body.dataset.companion = 'ready'
}

// A thumb index cut into the page edge. It sits inside the 20px that never answers a page turn.
function thumbIndex() {
  if (bare) return
  const at = SCREENS.findIndex(([id]) => id === here), next = SCREENS[at + 1], before = SCREENS[at - 1]
  document.body.insertAdjacentHTML('beforeend', `<button class="thumb" aria-label="Prototype screens"></button>
    <dialog class="sheet index" aria-label="Prototype screens"><header>${before ? `<a class="button line small" href="${address(before[0])}">Previous</a>` : ''}${next ? `<a class="button small" href="${address(next[0])}">Next</a>` : ''}<button class="icon-button" aria-label="Close">${icon('close')}</button></header>${themePicker()}<div class="journeys">${journeyList()}</div></dialog>`)
  const dialog = $('.index')
  $('.thumb').onclick = () => { dialog.showModal(); $('[aria-current]', dialog)?.scrollIntoView({ block: 'center' }) }
  $('.icon-button', dialog).onclick = () => dialog.close()
  dialog.onclick = event => { if (event.target === dialog) dialog.close() }
  bindPapers()
}
function bindPapers() {
  document.addEventListener('click', event => {
    const pick = event.target.closest('[data-paper]')
    if (!pick) return
    keepTheme(pick.dataset.paper)
    $$('[data-paper]').forEach(b => b.setAttribute('aria-pressed', b.dataset.paper === themeNow()))
    $$('[data-go]').forEach(a => { a.href = address(a.dataset.go) })
    $$('.index > header a').forEach(a => { a.href = a.href.replace(/theme=[\w-]+/, `theme=${themeNow()}`) })
    if (typeof lay === 'function') lay()
  })
}

/* ---------- the reader ---------- */

function readerView() {
  params.set('format', screen[2].format)
  params.delete('state')
  params.delete('demo')
  document.body.className = 'reader companion'
  document.body.innerHTML = `<header class="demo" hidden></header><main id="stage" tabindex="-1"></main><button class="reveal" id="reveal">Show controls</button>
    <div class="ribbon" hidden></div><header class="hud top" inert></header><footer class="hud bottom" inert></footer><div class="float" id="float"></div>
    <section class="sheet panel" id="panel" role="dialog" hidden></section><section class="sheet slip" id="slip" role="dialog" hidden></section><div class="sheet pop" id="pop" hidden></div>
    <div class="drop" hidden></div><dialog class="sheet" id="dialog"></dialog>`
  const files = ['art/moby-dick.js', 'art/pages/panels.js', 'reader.js', 'companion-reader.js']
  files.forEach(src => document.body.append(Object.assign(document.createElement('script'), { src, async: false })))
}

/* ---------- account, connection and friends ---------- */

function settingsView() {
  document.body.className = 'plain'
  document.body.innerHTML = `<div class="shell"><main class="scroll"><div class="wrap guide-page" id="view"></div></main><nav aria-label="Main"></nav></div>`
  drawNav('devices')
  const [reading, library] = $$('.tab')
  reading.href = $('nav .wordmark').href = address('saved')
  library.href = address('')
  const view = $('#view')

  const back = (to, name) => `<a class="up" href="${address(to)}">${icon('back')}${name}</a>`
  const field = (id, label, value, hint = '', type = 'text') => `<div class="field"><label for="${id}">${label}</label><input id="${id}" type="${type}" value="${value}" autocomplete="off" autocapitalize="off" spellcheck="false" required>${hint ? `<p class="quiet">${hint}</p>` : ''}</div>`
  const line = (to, name, value) => `<li><a href="${address(to)}"><span>${name}</span><span class="quiet">${value}</span>${icon('forward')}</a></li>`
  const flip = (id, label, on, quiet = '') => `<div class="setting"><span id="${id}">${label}${quiet ? `<span class="quiet num">${quiet}</span>` : ''}</span><button class="switch" role="switch" aria-checked="${on}" aria-labelledby="${id}"></button></div>`
  const copyRow = (label, value) => `<div class="copy"><span><small>${label}</small><b>${value}</b></span><button class="button line small" data-copy="${value}" aria-label="Copy ${label.toLowerCase()}">Copy</button></div>`

  // Models are chosen here and nowhere else: once for the owner, once for everyone the owner shares with.
  // The names are placeholders. ?via= says how the owner connected, which decides what there is to choose from.
  const LOCAL = [['small-reader-vision', 'Words and pictures.', false], ['small-reader', 'Words only. Panels keep notes, not answers.', false]]
  const TIMES = ['Short', 'Medium', 'Long']
  let kept = {}
  try { kept = JSON.parse(sessionStorage.getItem('readwan-asking')) ?? {} } catch {}
  const keep = change => { Object.assign(kept, change); try { sessionStorage.setItem('readwan-asking', JSON.stringify(kept)) } catch {} }
  const via = params.get('via') ?? kept.via ?? 'signin'
  const MODELS = [['reader-max', `The most thorough. Slower, and ${via === 'key' ? 'costs more' : 'uses more of your allowance'}.`, true], ['reader-plus', 'Quicker. Words and pictures.', true], ['reader-mini', 'The quickest. Words only. Panels keep notes, not answers.', false]]
  const models = via === 'local' ? LOCAL : MODELS
  const mine = kept.mine ?? { model: models[0][0], time: 'Medium' }, theirs = kept.theirs ?? { model: models[via === 'local' ? 0 : 1][0], time: 'Short' }
  const takesTime = id => models.find(([name]) => name === id)?.[2] ?? false
  const said = ({ model }) => escape_(model)
  const chooser = now => {
    const other = !models.some(([id]) => id === now.model)
    const choice = (id, name, can, on) => `<label class="choice"><input type="radio" name="model" value="${id}" ${on ? 'checked' : ''}><span><b>${name}</b>${can ? `<span class="quiet">${can}</span>` : ''}</span></label>`
    return `<form class="sheetless" id="choose"><fieldset><legend class="sr">Model</legend>${models.map(([id, can]) => choice(id, id, can, id === now.model)).join('')}${via === 'key' ? choice('', 'Another model', '', other) : ''}</fieldset>
      ${via === 'key' ? `<div class="field" id="named" ${other ? '' : 'hidden'}><label for="name">Name</label><input id="name" value="${other ? escape_(now.model) : ''}" autocomplete="off" autocapitalize="off" spellcheck="false" ${other ? 'required' : ''}></div>` : ''}
      <fieldset id="time" ${takesTime(now.model) ? '' : 'hidden'}><legend>Time to think</legend><div class="seg">${TIMES.map(time => `<button type="button" data-time="${time}" aria-pressed="${time === now.time}">${time}</button>`).join('')}</div></fieldset>
      <button class="button">Save</button><p role="status"></p></form>`
  }

  const FRIENDS = [['Theo', true, '14 questions this month'], ['Ines', true, '3 questions this month'], ['Kofi', false, ''], ['Ruth', false, '']]
  const PAGES = {
    account: () => `<h1 class="display">Account</h1><ul class="lines">${kept.via ? line('owner', 'Asking', 'Connected') : line('connect', 'Asking', 'Not connected')}${line('friends', 'Friends &amp; invites', '4 friends')}</ul>`,

    shared: () => `${back('account', 'Account')}<h1 class="display">Asking</h1>
      <p class="lead">You ask through Maya’s connection.</p>
      <ul class="facts"><li>Maya can see how many questions you ask, not what they say.</li><li>To answer, Readwan sends your question, what you chose, and the book up to your place to the service Maya connected. If you allow spoilers, it sends the whole book.</li></ul>
      <div class="cluster"><a class="button line" href="${address('connect')}">Use your own</a></div>`,

    connect: () => `${back('account', 'Account')}<h1 class="display">Connect your own</h1>
      <ul class="ways">
        <li><a href="${address('signin')}"><strong>Sign in to an account</strong><span>Uses a plan you already pay for.</span>${icon('forward')}</a></li>
        <li><a href="${address('key')}"><strong>Use a key</strong><span>Paid by the question.</span>${icon('forward')}</a></li>
        <li><a href="${address('local')}"><strong>Use your own computer</strong><span>Nothing leaves your network.</span>${icon('forward')}</a></li>
      </ul>`,

    signin: () => `${back('connect', 'Connect your own')}<h1 class="display">Sign in to an account</h1>
      <div class="guide"><ol class="steps">
        <li><div>Open this page, here or on any other device.${copyRow('Page', 'account.example/device')}<button class="button small" id="open">Open page</button></div></li>
        <li><div>Enter this code.<p class="code">WXJD-4827</p><button class="button line small" data-copy="WXJD-4827" aria-label="Copy code">Copy</button></div></li>
        <li><div>Choose <strong>Allow</strong>, then come back.<p class="quiet" role="status" id="wait">Waiting. The code works for 15 minutes.</p></div></li>
      </ol>
      <details class="after"><summary>The page will not take the code</summary><p>Some accounts keep this kind of sign-in switched off. On that account’s website, open <strong>Settings</strong>, then <strong>Security</strong>, and turn on sign-in with a device code. Then get a new code.</p><button class="button line small" id="fresh">New code</button></details></div>`,

    key: () => `${back('connect', 'Connect your own')}<h1 class="display">Use a key</h1>
      <form class="sheetless">${field('url', 'Address', 'https://service.example/v1', 'Any service that accepts the Responses format.')}${field('key', 'Key', 'sample-key-for-the-prototype', 'Stays on your Readwan server. Friends never see it.', 'password')}<button class="button">Connect</button><p role="status"></p></form>`,

    local: () => `${back('connect', 'Connect your own')}<h1 class="display">Use your own computer</h1>
      <form class="sheetless">${field('url', 'Address', 'http://192.168.1.20:8080/v1', 'As seen from the computer that runs Readwan, not from this phone.')}<button class="button">Connect</button><p role="status"></p></form>`,

    model: () => `${back('owner', 'Asking')}<h1 class="display">Your model</h1>${chooser(mine)}`,

    'friends-model': () => `${back('friends', 'Friends &amp; invites')}<h1 class="display">Model for friends</h1>${chooser(theirs)}`,

    owner: () => `${back('account', 'Account')}<h1 class="display">Asking</h1>
      <p class="lead">You ask ${{ signin: 'through your own account', key: 'with your own key', local: 'through your own computer' }[via]}.</p>
      <ul class="lines">${line('model', 'Your model', said(mine))}${line('friends-model', 'Model for friends', said(theirs))}${line('friends', 'Shared with', '2 friends')}</ul>
      <div class="cluster"><a class="button line" href="${address('connect')}">Change</a><button class="button line" id="drop">Disconnect</button></div>`,

    friends: () => `${back('account', 'Account')}<h1 class="display">Friends &amp; invites</h1>
      <form class="entry"><label class="sr" for="friend">Friend’s name</label><input id="friend" placeholder="Friend’s name" maxlength="50" required><button class="button">Create invite</button></form>
      <section class="share"><h2 class="heading">Who can ask through you</h2><p>${{ signin: 'Their questions use your account’s allowance.', key: 'You pay for their questions.', local: 'Their questions run on your computer.' }[via]} You see how many, not what they say.</p>
      <ul class="lines">${line('friends-model', 'Model for friends', said(theirs))}</ul>
      ${FRIENDS.map(([name, on, used], i) => flip(`f${i}`, name, on, used)).join('')}${flip('new', 'New friends', true)}</section>`
  }
  view.innerHTML = PAGES[here]()
  document.title = `${$('h1').textContent} · Readwan`

  const arrive = to => { location.href = address(to) }
  view.addEventListener('click', event => {
    const flipped = event.target.closest('.switch')
    if (flipped) flipped.setAttribute('aria-checked', flipped.getAttribute('aria-checked') !== 'true')
    if (event.target.id === 'open') { $('#wait').textContent = 'Allowed.'; keep({ via: 'signin', mine: undefined, theirs: undefined }); setTimeout(() => arrive('model'), 900) }
    if (event.target.id === 'fresh') { $('.code').textContent = 'QHTM-6093'; $('[data-copy^="WXJD"]').dataset.copy = 'QHTM-6093'; $('details').open = false }
    if (event.target.id === 'drop') { keep({ via: undefined, mine: undefined, theirs: undefined }); arrive('connect') }
    if (event.target.dataset.time) $$('[data-time]').forEach(one => one.setAttribute('aria-pressed', one === event.target))
  })
  $('#choose')?.addEventListener('change', event => {
    if (event.target.name !== 'model') return
    $('#time').hidden = !takesTime(event.target.value)
    const named = $('#named')
    if (named) { named.hidden = Boolean(event.target.value); $('#name').required = !named.hidden; if (!named.hidden) $('#name').focus() }
  })
  $('form', view)?.addEventListener('submit', event => {
    event.preventDefault()
    if (here === 'friends') { event.target.reset(); return }
    const status = $('[role=status]', view)
    if (event.target.id === 'choose') {
      const choice = { model: $('[name=model]:checked').value || $('#name').value.trim(), time: $('[data-time][aria-pressed=true]').dataset.time }
      keep(here === 'model' ? { via, mine: choice } : { via, theirs: choice })
      status.textContent = 'Asking it one question'
      return setTimeout(() => arrive(here === 'model' ? 'owner' : 'friends'), 1100)
    }
    keep({ via: here, mine: undefined, theirs: undefined })
    status.textContent = 'Connecting'
    setTimeout(() => arrive('model'), 1100)
  })
  thumbIndex()
  document.body.dataset.companion = 'ready'
}
