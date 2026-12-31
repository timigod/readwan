// Run before first paint. Follow system changes until the reader chooses a swatch.
(function () {
  var root = document.documentElement
  var system = window.matchMedia('(prefers-color-scheme: dark)')
  var saved
  try { saved = localStorage.getItem('readwan-theme') } catch (e) {}
  if (['paper', 'warm', 'sepia', 'oled-dark'].indexOf(saved) >= 0) {
    root.dataset.theme = saved
    return
  }
  function follow() {
    root.dataset.theme = system.matches ? 'oled-dark' : 'paper'
  }
  follow()
  system.addEventListener('change', follow)
  document.addEventListener('click', function (event) {
    if (event.target instanceof Element && event.target.closest('.themes button')) system.removeEventListener('change', follow)
  })
})()
