// Shared by the signed-in screens. The signed-out screens never load this file, so
// they cannot leak a title. Classic script, so the showcase also opens from disk.

const ICONS = {
  more: '<circle cx="12" cy="5.500" r="1.200" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.200" fill="currentColor" stroke="none"/><circle cx="12" cy="18.500" r="1.200" fill="currentColor" stroke="none"/>',
  reading: '<path d="M12 6.2C9.700 4.700 6.700 4.300 3.500 4.600v13.200c3.200-.3 6.200.1 8.500 1.600 2.300-1.500 5.300-1.900 8.500-1.600V4.600c-3.200-.3-6.200.1-8.500 1.600zM12 6.200v13.200"/>',
  library: '<path d="M4 4.500h4v15H4zM8 4.500h4v15H8zM13.200 5.600l3.800-1.100 4 14-3.800 1.100z"/>',
  account: '<circle cx="12" cy="8.300" r="3.800"/><path d="M4.800 20c.5-3.700 3.300-5.700 7.200-5.700s6.700 2 7.200 5.700"/>',
  search: '<circle cx="10.500" cy="10.500" r="6"/><path d="m15 15 5 5"/>',
  offline: '<path d="M3 3l18 18M8.500 15.500a5 5 0 0 1 6-.7M5.300 12.200a9.500 9.500 0 0 1 4-2.400M13.500 9.300a9.500 9.500 0 0 1 5.200 2.900M2.500 8.700A14 14 0 0 1 6 6.500M10.500 5.200a14 14 0 0 1 11 3.500M12 19v.01"/>',
  saved: '<path d="M12 4v10M8 10.500l4 4 4-4M5 19h14"/>',
  back: '<path d="M14.500 5 8 12l6.500 7"/>',
  forward: '<path d="M9.500 5 16 12l-6.500 7"/>',
  bookmark: '<path d="M7 3.500h10v17l-5-4-5 4z"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  note: '<path d="M4 20l1-4.500L16 4.500 19.500 8 8.500 19z"/>',
  file: '<path d="M12 16V5M8 8.500l4-4 4 4M4.500 14v5h15v-5"/>',
  phone: '<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 18h2"/>',
  return: '<path d="M9 6 4.500 10.500 9 15M5 10.500h9a5 5 0 0 1 0 10h-3"/>',
  kindle: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 6.500h8v9H8zM10.500 18.300h3"/>',
  kobo: '<path d="M6 3h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6zM9 6.500h6v11H9zM18 9.500h1.500v5H18"/>',
  books: '<rect x="4" y="3.500" width="16" height="17" rx="4"/><path d="M12 9c-1.500-1-3-1.200-5-1v7.500c2-.2 3.500 0 5 1 1.500-1 3-1.200 5-1V8c-2-.2-3.500 0-5 1zM12 9v7.500"/>',
  app: '<rect x="4" y="4" width="7" height="7" rx="1.500"/><rect x="13" y="4" width="7" height="7" rx="1.500"/><rect x="4" y="13" width="7" height="7" rx="1.500"/><path d="M16.500 13.500v6M13.500 16.500h6"/>',
  computer: '<rect x="4" y="5" width="16" height="11" rx="1.500"/><path d="M2 19.500h20"/>'
}
const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`

const params = new URLSearchParams(location.search)
const $ = (selector, root = document) => root.querySelector(selector)
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]

const KINDS = { book: 'Book', manga: 'Manga', webtoon: 'Webtoon', comic: 'Comic' }
const SHELF = [
  { id: 'moby-dick', kind: 'book', title: 'Moby-Dick', by: 'Herman Melville', where: 'Chapter 32, Cetology', at: 112 / 635, place: 'Page 112 of 635', saved: true },
  { id: 'harbour-cat', kind: 'manga', title: 'Harbour Cat', by: 'Volume 3', at: 48 / 192, place: 'Page 48 of 192', saved: true },
  { id: 'moonlit-laundry', kind: 'webtoon', title: 'Moonlit Laundry', by: 'Episode 14', at: 0.62, place: '62% of episode 14' },
  { id: 'low-orbit', kind: 'comic', title: 'Low Orbit', by: 'Issue 2', at: 9 / 24, place: 'Page 9 of 24', saved: true },
  { id: 'paper-cranes', kind: 'manga', title: 'Paper Cranes', by: 'Volume 1' },
  { id: 'middlemarch', kind: 'book', title: 'Middlemarch', by: 'George Eliot', saved: true },
  { id: 'salt-road', kind: 'comic', title: 'The Salt Road', by: 'Issue 1' },
  { id: 'night-ferry', kind: 'webtoon', title: 'Night Ferry', by: '31 episodes' },
  { id: 'book-of-tea', kind: 'book', title: 'The Book of Tea', by: 'Kakuzō Okakura', saved: true, local: true },
  { id: 'frankenstein', kind: 'book', title: 'Frankenstein', by: 'Mary Shelley' },
  { id: 'walden', kind: 'book', title: 'Walden', by: 'Henry David Thoreau' },
  { id: 'wind-in-the-willows', kind: 'book', title: 'The Wind in the Willows', by: 'Kenneth Grahame', saved: true }
]

const edge = (item, label = item.place) =>
  `<span class="edge" ${item.kind === 'manga' ? 'dir="rtl"' : ''} style="--at:${item.at}" role="img" aria-label="${label}"><i></i><b></b></span>`

function setTheme(theme) {
  document.documentElement.dataset.theme = theme
  const colour = getComputedStyle(document.documentElement).getPropertyValue('--page').trim()
  $('meta[name="theme-color"]')?.setAttribute('content', colour)
}
// A saved choice wins; otherwise follow the device.
function startTheme() {
  let saved
  try { saved = localStorage.getItem('readwan-theme') } catch {}
  setTheme(params.get('theme') ?? saved ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'oled-dark' : 'paper'))
}
function keepTheme(theme) {
  setTheme(theme)
  try { localStorage.setItem('readwan-theme', theme) } catch {}
}

function drawNav(current) {
  const tabs = [['reading', 'Reading', 'home.html'], ['library', 'Library', 'home.html?view=library'], ['account', 'Account', 'connect.html']]
  $('.shell > nav').innerHTML = `<a class="wordmark" href="home.html">Readwan</a>` + tabs.map(([id, name, href]) =>
    `<a class="tab" href="${href}" ${id === current ? 'aria-current="page"' : ''}>${icon(id)}${name}</a>`).join('')
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text) } catch {
    const box = Object.assign(document.createElement('textarea'), { value: text })
    document.body.append(box)
    box.select()
    document.execCommand('copy')
    box.remove()
  }
}
document.addEventListener('click', async event => {
  const button = event.target.closest('[data-copy]')
  if (!button) return
  await copyText(button.dataset.copy)
  button.textContent = 'Copied'
  setTimeout(() => { button.textContent = 'Copy' }, 1800)
})
