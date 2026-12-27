// Runs before the first paint, so the page never flashes the wrong theme.
(function () {
  var saved
  try { saved = localStorage.getItem('readwan-theme') } catch (e) {}
  var known = ['paper', 'warm', 'sepia', 'oled-dark'].indexOf(saved) >= 0
  document.documentElement.dataset.theme = known ? saved : matchMedia('(prefers-color-scheme: dark)').matches ? 'oled-dark' : 'paper'
})()
