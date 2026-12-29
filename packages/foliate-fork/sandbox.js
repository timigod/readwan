// Readwan patch: upstream always used `allow-same-origin allow-scripts` because
// WebKit does not run listeners the parent adds to a script-less sandboxed frame
// (https://bugs.webkit.org/show_bug.cgi?id=218086). Ask the browser instead, so
// every engine without that bug gets a sandbox in which scripts cannot run at all.
//
// The publication CSP (`script-src 'none'`, see `sanitize.js`) applies in both
// cases; the sandbox is an additional layer, never the only one.

let tokens

const probe = async () => {
      if (/AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium/.test(navigator.userAgent)) return 'allow-same-origin allow-scripts'
    const iframe = document.createElement('iframe')
    iframe.setAttribute('sandbox', 'allow-same-origin')
    iframe.style.display = 'none'
    const loaded = new Promise(resolve =>
        iframe.addEventListener('load', resolve, { once: true }))
    iframe.src = 'about:blank'
    document.documentElement.append(iframe)
    try {
        await loaded
        let heard = false
        const doc = iframe.contentDocument
        doc.addEventListener('probe', () => heard = true)
        doc.dispatchEvent(new Event('probe'))
        return heard ? 'allow-same-origin' : 'allow-same-origin allow-scripts'
    } finally {
        iframe.remove()
    }
}

export const getSandboxTokens = () => tokens ??= probe()
