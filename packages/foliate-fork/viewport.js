// Readwan patch: split out of upstream `fixed-layout.js` so it can be tested
// without a DOM. Upstream returned the raw `[key, value]` pairs for string
// viewports (so `width` was `undefined` and layout became `NaN`) and never
// checked that a dimension was a usable number.

const toDimensions = (width, height) => {
    const w = parseFloat(width)
    const h = parseFloat(height)
    return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0
        ? { width: w, height: h } : null
}

/** Parse `width=1200,height=1600`; anything without two usable sizes is `null`. */
export const parseViewport = str => {
    if (typeof str !== 'string') return null
    // NOTE: technically, only the comma is valid
    const { width, height } = Object.fromEntries(str
        .replace(/\s*=\s*/g, '=')
        .split(/[,;\s]/)
        .map(x => x.toLowerCase().split('=')))
    return toDimensions(width, height)
}

/** Parse an SVG `viewBox`; separators may be spaces or commas. */
export const parseViewBox = str => {
    if (typeof str !== 'string') return null
    const [, , width, height] = str.trim().split(/[\s,]+/)
    return toDimensions(width, height)
}

/** The first source that yields finite, positive dimensions wins. */
export const getViewport = (doc, fallback) => {
    const root = doc.documentElement
    const own = root.localName === 'svg'
        ? parseViewBox(root.getAttribute('viewBox'))
        : parseViewport(doc.querySelector('meta[name="viewport"]')?.getAttribute('content'))
    if (own) return own

    const book = typeof fallback === 'string'
        ? parseViewport(fallback)
        : toDimensions(fallback?.width, fallback?.height)
    if (book) return book

    // no viewport at all (possibly an image directly in the spine)
    const img = doc.querySelector('img')
    return toDimensions(img?.naturalWidth, img?.naturalHeight)
        ?? { width: 1000, height: 2000 }
}

// Chapter coordinates move as the page follows the finger. Screen coordinates
// may be masked by the sandbox, so measure both samples in the controller.
export const touchPoint = (touch, frame) => {
    const { left, top } = frame ? frame.getBoundingClientRect() : { left: 0, top: 0 }
    return { x: touch.clientX + left, y: touch.clientY + top }
}

export const swipeStep = (distance, velocity, size) => {
    const projected = distance + velocity * 0.15
    return Math.sign(projected) === Math.sign(distance) && Math.abs(projected) > size * 0.25
        ? Math.sign(distance) : 0
}
