const books = [
  ['Harbour Cat', 'Page 48 of 192', 48 / 192],
  ['Low Orbit', 'Page 9 of 24', 9 / 24],
  ['Moby-Dick', 'Page 112 of 635', 112 / 635],
  ['Moonlit Laundry', '62% of episode 14', 0.62]
]
const covers = [...document.querySelectorAll('.stack a')]
const edge = document.querySelector('.edge')
let current = 1
for (const turn of document.querySelectorAll('[data-turn]')) {
  turn.onclick = () => {
    current = (current + Number(turn.dataset.turn) + books.length) % books.length
    covers.forEach((cover, i) => {
      const position = (i - current + books.length) % books.length
      cover.hidden = position === 2
      cover.className = 'cover ' + ['front', 'right', '', 'left'][position]
    })
    const [title, place, at] = books[current]
    document.querySelector('.caption strong').textContent = title
    document.querySelector('.caption span').textContent = place
    edge.style.setProperty('--at', at)
    edge.dir = current === 0 ? 'rtl' : 'ltr'
  }
}
for (const button of document.querySelectorAll('.copy button')) {
  const code = button.previousElementSibling
  button.setAttribute('aria-live', 'polite')
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(code.textContent)
      button.textContent = 'Copied'
    } catch {
      const range = document.createRange()
      range.selectNodeContents(code)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
      button.textContent = 'Selected'
    }
    setTimeout(() => { button.textContent = 'Copy' }, 2000)
  }
}
