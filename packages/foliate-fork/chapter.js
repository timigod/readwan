// Readwan addition: the two layouts share the same sandboxed chapter navigation.
import { PUBLICATION_CSP } from './sanitize.js'

export class ChapterLoadError extends Error {}

const navigate = (frame, { url, show }, timeout) => new Promise((resolve, reject) => {
    if (typeof url !== 'string') throw new ChapterLoadError('Missing chapter address')
    const events = new AbortController()
    const { signal } = events
    const finish = () => {
        clearTimeout(timer)
        events.abort()
    }
    const fail = () => {
        finish()
        reject(new ChapterLoadError('Failed to load chapter'))
    }
    const timer = setTimeout(fail, timeout)
    frame.addEventListener('error', fail, { signal })
    frame.addEventListener('load', () => {
        const doc = frame.contentDocument
        if (!doc?.documentElement || doc.URL !== url) return fail()
        finish()
        resolve(doc)
    }, { signal })
    try { show(frame) } catch { fail() }
})

// A worker can lose its one-use entry between acknowledgement and navigation.
// Even a JSON 404 can have a body and the expected URL. Only the sanitized
// chapter carries the publication policy in its head.
export async function loadChapter(frame, chapter) {
    if (!chapter.fallback) return navigate(frame, chapter, 15000)
    const served = await navigate(frame, chapter, 5000).catch(() => null)
    const policy = served?.head?.querySelector('meta[http-equiv="Content-Security-Policy"]')
    if (served?.body && policy?.content === PUBLICATION_CSP) return served
    if (!frame.isConnected) throw new Error('Reader was closed')
    const url = chapter.fallback
    // A second history entry here would consume the reader's Back action.
    return navigate(frame, { url, show: frame => frame.contentWindow.location.replace(url) }, 15000)
}
