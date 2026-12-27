const main = document.querySelector('main')
const pages = document.querySelector('#pages')
const edge = document.querySelector('.edge')
const left = document.querySelector('#left')
const right = document.querySelector('#right')
const titles = new Map([['comic', 'Low Orbit'], ['manga', 'Harbour Cat'], ['webtoon', 'Moonlit Laundry'], ['book', 'Moby-Dick']])
const formats = document.querySelectorAll('nav button')
let format, index

function progress() {
  const length = main.scrollHeight - main.clientHeight
  const paged = format === 'manga' || format === 'comic'
  const fraction = paged ? (index + 1) / 2 : length ? main.scrollTop / length : 1
  edge.style.setProperty('--at', Math.min(1, Math.max(0, fraction)))
}

function show(next, page = 0) {
  format = titles.has(next) ? next : 'comic'
  index = page
  const rtl = format === 'manga'
  const strip = format === 'webtoon'
  const book = format === 'book'
  const title = titles.get(format)
  for (const button of formats) button.setAttribute('aria-pressed', String(button.value === format))
  document.querySelector('article').hidden = !book
  pages.hidden = book
  pages.classList.toggle('strip', strip)
  pages.replaceChildren()
  for (const number of book ? [] : strip ? [1, 2] : [page + 1]) {
    const image = new Image()
    image.alt = title + ', sample page ' + number
    image.onload = progress
    image.src = '../assets/' + format + '-' + number + '.webp'
    pages.append(image)
  }
  main.scrollTop = 0
  edge.dir = rtl ? 'rtl' : 'ltr'
  document.querySelector('footer p').textContent = title + (book || strip ? ' · Excerpt' : ' · Page ' + (page + 1) + ' of 2')
  left.disabled = book || strip || (rtl ? page === 1 : page === 0)
  right.disabled = book || strip || (rtl ? page === 0 : page === 1)
  left.setAttribute('aria-label', rtl ? 'Next page' : 'Previous page')
  right.setAttribute('aria-label', rtl ? 'Previous page' : 'Next page')
  progress()
}
for (const button of formats) button.onclick = () => show(button.value)
left.onclick = right.onclick = () => show(format, 1 - index)
main.onscroll = progress
window.onresize = progress
document.onkeydown = event => {
  if (event.key === 'ArrowLeft') left.click()
  if (event.key === 'ArrowRight') right.click()
}
show(new URLSearchParams(location.search).get('format'))
