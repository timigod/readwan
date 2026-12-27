const device = matchMedia('(prefers-color-scheme: dark)')
let choice
try { choice = localStorage.getItem('readwan-theme') } catch {}
function applyTheme() {
  const theme = choice || (device.matches ? 'oled-dark' : 'paper')
  document.documentElement.dataset.theme = theme
  for (const button of document.querySelectorAll('.swatches button')) {
    button.setAttribute('aria-pressed', String(button.dataset.theme === theme))
  }
}
applyTheme()
device.addEventListener('change', applyTheme)
document.addEventListener('DOMContentLoaded', () => {
  applyTheme()
  for (const button of document.querySelectorAll('.swatches button')) {
    button.onclick = () => {
      choice = button.dataset.theme
      applyTheme()
      try { localStorage.setItem('readwan-theme', choice) } catch {}
    }
  }
})
