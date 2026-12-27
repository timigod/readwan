// Reading (the front page) and Library. States: ?view=library ?filter=manga ?offline=1 ?empty=1
startTheme()
const library = params.get('view') === 'library'
const offline = params.has('offline')
const empty = params.has('empty')
let filter = params.get('filter') ?? 'all', query = ''

drawNav(library ? 'library' : 'reading')

const masthead = `<header class="masthead"><a class="wordmark" href="home.html">Readwan</a>${offline ? `<span class="stamp">${icon('offline')}Offline</span>` : ''}</header>`
const href = item => `reader.html?format=${item.kind}`
const cover = (item, eager) => `<span class="cover"><img src="art/covers/${item.id}.jpg" alt="" ${eager ? '' : 'loading="lazy"'}></span>`

const hero = item => `<article class="hero">
  <a href="${href(item)}" tabindex="-1" aria-hidden="true">${cover(item, true)}</a>
  <div><h2 class="title">${item.title}</h2><p class="by quiet">${item.by}</p><p class="where">${item.where}</p></div>
  <div class="place">${edge(item)}<div class="row"><p class="far num">${item.place}<br><span class="quiet">${KINDS[item.kind]}</span></p><a class="button" href="${href(item)}">Continue</a></div></div>
</article>`
const gone = item => offline && !item.saved
const link = item => gone(item) ? 'aria-disabled="true"' : `href="${href(item)}"`
const also = item => `<li class="${gone(item) ? 'away' : ''}"><a ${link(item)}>${cover(item, true)}<span><strong>${item.title}</strong>${edge(item)}
  <span class="quiet num">${gone(item) ? 'Needs a connection' : `${item.place} · ${KINDS[item.kind]}`}</span></span></a></li>`
const book = item => {
  const status = gone(item) ? 'Needs a connection' : `${KINDS[item.kind]}${item.saved ? `<span class="sr">, saved on this device</span>${icon('saved')}` : ''}`
  return `<li class="${gone(item) ? 'away' : ''}"><a ${link(item)}>${cover(item)}<span class="cap"><strong>${item.title}</strong><span>${status}</span></span></a>${item.local ? `<button class="icon-button manage" aria-label="Manage ${item.title}">${icon('more')}</button>` : ''}</li>`
}

function fill() {
  const found = (library ? SHELF : SHELF.slice(4)).concat(library ? [] : SHELF.slice(1, 4))
    .filter(item => (filter === 'all' || item.kind === filter) && `${item.title} ${item.by}`.toLowerCase().includes(query.toLowerCase()))
  $('#shelf').innerHTML = found.length ? `<ul class="shelf">${found.map(book).join('')}</ul>` : `<p class="empty">Nothing here called “<span id="q"></span>”.</p>`
  if (!found.length) $('#q').textContent = query
  $$('.filters button').forEach(button => button.setAttribute('aria-pressed', button.value === filter))
}

const filters = `<div class="filters" role="group" aria-label="Show">${[['all', 'All'], ['book', 'Books'], ['manga', 'Manga'], ['webtoon', 'Webtoons'], ['comic', 'Comics']]
  .map(([value, name]) => `<button value="${value}">${name}</button>`).join('')}</div>`
const search = `<label class="search">${icon('search')}<span class="sr">Search your library</span><input type="search" placeholder="Title or author" autocomplete="off"></label>`

if (empty) {
  $('#view').innerHTML = `${masthead}<section class="empty"><h1 class="display">Your shelf is empty</h1><p style="margin-top:12px">Add EPUB, PDF or CBZ files from this device.</p><label class="button">${icon('file')}Open on this device<input class="sr" type="file" multiple accept=".epub,.pdf,.cbz"></label></section>`
} else {
  $('#view').innerHTML = library
    ? `${masthead}<div class="shelf-head"><h1 class="display">Library</h1>${search}${filters}</div><div id="shelf"></div>`
    : `${masthead}<h1 class="display">Currently reading</h1><section class="now">${hero(SHELF[0])}<ul class="also">${SHELF.slice(1, 4).map(also).join('')}</ul></section>
      <section><div class="shelf-head"><h2 class="heading">Recently added</h2>${filters}</div><div id="shelf"></div></section>`
  fill()
  $('.filters').addEventListener('click', event => {
    if (!event.target.value) return
    filter = event.target.value
    fill()
  })
  $('.search input')?.addEventListener('input', event => { query = event.target.value.trim(); fill() })
}
