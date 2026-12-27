// Readwan addition: publications are untrusted. This runs on every parsed
// XHTML/HTML/SVG document before it is turned into a `blob:` URL.
//
// It is the first of three independent layers (sanitizer, CSP, sandbox). Its job
// is to make sure hostile markup never even *asks* for the network or a script.

const XHTML = 'http://www.w3.org/1999/xhtml'

export const PUBLICATION_CSP = [
    "default-src 'none'",
    "script-src 'none'",
    "connect-src 'none'",
    "img-src blob: data: 'self'",
    'media-src blob:',
    'font-src blob: data:',
    "style-src 'unsafe-inline' blob:",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
].join('; ')

const REMOVED_ELEMENTS = new Set([
    'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
    'base', 'portal', 'fencedframe',
])
const REMOVED_ATTRIBUTES = new Set([
    'srcdoc', 'ping', 'action', 'formaction', 'target', 'download',
    'autoplay', 'nonce', 'integrity', 'crossorigin', 'manifest', 'background',
])
const URL_ATTRIBUTES = new Set(['href', 'src', 'data', 'poster', 'xlink:href'])

/** Browsers ignore control characters and spaces inside a scheme. */
export const isScriptURL = value => /^(?:javascript|vbscript|livescript|data:(?:text\/html|application\/xhtml|image\/svg))/i
    // eslint-disable-next-line no-control-regex
    .test(value.replace(/[\u0000-\u0020\u007f-\u009f]+/g, ''))

const isAllowedLink = el => {
    const rel = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/)
    return rel.includes('stylesheet')
}

const animatesDangerousAttribute = el => {
    if (!['animate', 'set', 'animatetransform'].includes(el.localName.toLowerCase())) return false
    const name = (el.getAttribute('attributeName') ?? '').toLowerCase()
    return name.endsWith('href') || name.startsWith('on')
}

const shouldRemove = el => {
    const name = el.localName.toLowerCase()
    return REMOVED_ELEMENTS.has(name)
        // refresh, set-cookie, and any CSP the book tries to bring along
        || name === 'meta' && el.hasAttribute('http-equiv')
        // also covers prefetch, preconnect, dns-prefetch, modulepreload
        || name === 'link' && !isAllowedLink(el)
        || animatesDangerousAttribute(el)
}

export const sanitizeDocument = doc => {
    // an XSLT stylesheet could generate new markup after this has run
    for (const node of [...doc.childNodes])
        if (node.nodeType === 7 && !/type\s*=\s*["']text\/css["']/i.test(node.data ?? ''))
            node.remove()

    for (const el of [...doc.querySelectorAll('*')]) {
        // scripts never run here, so the fallback content is the content
        if (el.localName.toLowerCase() === 'noscript') {
            el.replaceWith(...el.childNodes)
            continue
        }
        if (shouldRemove(el)) {
            el.remove()
            continue
        }
        for (const { name, value } of [...el.attributes]) {
            const lower = name.toLowerCase()
            if (lower.startsWith('on')
                || REMOVED_ATTRIBUTES.has(lower)
                || URL_ATTRIBUTES.has(lower) && isScriptURL(value)
                    // a raster or font data: URL is inert; SVG in <img> runs no scripts
                    && !(el.localName.toLowerCase() === 'img' && /^\s*data:image\//i.test(value)))
                el.removeAttribute(name)
        }
    }
    return doc
}

/** Must be the first thing in `<head>`: a policy only governs what follows it. */
export const injectPolicy = doc => {
    const root = doc.documentElement
    // SVG has no `<head>`; it keeps the policy inherited from the renderer page
    if (root.localName.toLowerCase() !== 'html') return doc
    let head = root.querySelector(':scope > head')
    if (!head) {
        head = doc.createElementNS(XHTML, 'head')
        root.prepend(head)
    }
    const meta = doc.createElementNS(XHTML, 'meta')
    meta.setAttribute('http-equiv', 'Content-Security-Policy')
    meta.setAttribute('content', PUBLICATION_CSP)
    head.prepend(meta)
    return doc
}
