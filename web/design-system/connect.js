// Read on another device. ?device=kindle|kobo|apple-books|app|computer opens a guide.
startTheme()
drawNav('account')

const copy = (label, value) => `<div class="copy"><span><small>${label}</small><b>${value.replace(/([@/])(?=[a-z])/g, '$1<wbr>')}</b></span><button class="button line small" data-copy="${value}" aria-label="Copy ${label.toLowerCase()}">Copy</button></div>`
const note = text => `<p class="quiet">${text}</p>`

const DEVICES = [
  { id: 'kindle', name: 'Kindle', steps: [
    'On Amazon, open <strong>Content &amp; Devices</strong>, then <strong>Preferences</strong>, then <strong>Personal Document Settings</strong>.<br><a class="button line small" href="https://www.amazon.com/myk" target="_blank" rel="noopener noreferrer">Open Amazon</a>',
    `Under <strong>Approved Personal Document E‑mail List</strong>, add this address.${copy('Address', 'books@readwan.example')}`,
    'On the same page, find your Kindle’s own address. It ends in @kindle.com. Enter it here.<form class="entry"><label class="sr" for="kindle">Your Kindle’s address</label><input id="kindle" type="email" inputmode="email" autocomplete="off" placeholder="name@kindle.com" required><button class="button small">Save</button></form>'
  ], after: 'To send a book, open it, tap its title, then tap <strong>Send to Kindle</strong>. Your place on the Kindle stays on the Kindle.' },
  { id: 'kobo', name: 'Kobo', steps: [
    'On your Kobo, open <strong>More</strong>, then <strong>Beta Features</strong>, then <strong>Web Browser</strong>.',
    `Go to this address.${copy('Address', 'readwan.example/kobo')}`,
    `Enter this code.<p class="code">482 913</p>${note('It works for 10 minutes.')}`
  ], after: 'Pick a book and it downloads to your Kobo. Your place on the Kobo stays on the Kobo.' },
  { id: 'books', slug: 'apple-books', name: 'Apple Books', steps: [
    `Open Readwan in Safari on your iPhone, iPad or Mac.${copy('Address', 'readwan.example')}`,
    'Open a book and tap its title at the top.',
    'Tap <strong>Open in Apple Books</strong>.'
  ], after: 'Your place in Apple Books stays in Apple Books.' },
  { id: 'app', name: 'Another reading app', steps: [
    // The one word a friend must recognise inside someone else's app. verify.mjs allows it only here.
    'In your app, add a library. In KOReader, Moon+ Reader and Librera, the button is called <strong data-app-label>OPDS</strong>.',
    `Paste these into the app.${copy('Address', 'https://readwan.example/shelf')}${copy('Username', 'theo')}${copy('Password', 'maple-otter-linen-47')}${note('This password opens your library in that app only.')}`
  ], after: '' },
  { id: 'computer', name: 'Computer', steps: [
    `Open this address in any browser.${copy('Address', 'readwan.example')}`,
    `Select <strong>Sign in with Passkey</strong>.${note('If your Passkey is on your phone, choose to use a phone, then scan the code with its camera.')}`
  ], after: '' }
]

const picked = DEVICES.find(device => (device.slug ?? device.id) === params.get('device'))
const view = $('#view')
view.classList.toggle('picked', Boolean(picked))
view.innerHTML = `<header class="masthead"><a class="wordmark" href="home.html">Readwan</a></header>
  <h1 class="display">Read on another device</h1>
  <ul class="tiles">${DEVICES.map(device => `<li><a class="tile" href="connect.html?device=${device.slug ?? device.id}" ${device === picked ? 'aria-current="true"' : ''}>${icon(device.id)}<span>${device.name}</span></a></li>`).join('')}</ul>
  ${picked ? `<section class="guide"><a class="return" href="connect.html">${icon('back')}Account</a><h2 class="heading">${picked.name}</h2>
    <ol class="steps">${picked.steps.map(step => `<li><div>${step}</div></li>`).join('')}</ol>${picked.after ? `<p class="after">${picked.after}</p>` : ''}</section>` : ''}`

$('.entry')?.addEventListener('submit', event => {
  event.preventDefault()
  $('.entry button').textContent = 'Saved'
})
