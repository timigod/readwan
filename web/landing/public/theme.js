// Runs before first paint. The page wears the computer's own mode, and changes with it.
(function () {
  var root = document.documentElement
  var dark = window.matchMedia('(prefers-color-scheme: dark)')
  function follow() {
    root.dataset.theme = dark.matches ? 'oled-dark' : 'paper'
  }
  follow()
  dark.addEventListener('change', follow)
})()
