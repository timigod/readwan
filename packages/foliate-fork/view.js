// Modified from foliate-js 78914ae (MIT, (c) 2022 John Factotum). See LICENSE and README.md.
// Archive loading, search and text-to-speech are not part of this fork.
import * as CFI from './epubcfi.js'
import { TOCProgress, SectionProgress, ScreenPages } from './progress.js'
import { Overlayer } from './overlayer.js'
import { findContents } from './contents.js'

class CursorAutohider {
    #timeout
    #el
    #check
    #state
    constructor(el, check, state = {}) {
        this.#el = el
        this.#check = check
        this.#state = state
        if (this.#state.hidden) this.hide()
        this.#el.addEventListener('mousemove', ({ screenX, screenY }) => {
            // check if it actually moved
            if (screenX === this.#state.x && screenY === this.#state.y) return
            this.#state.x = screenX, this.#state.y = screenY
            this.show()
            if (this.#timeout) clearTimeout(this.#timeout)
            if (check()) this.#timeout = setTimeout(this.hide.bind(this), 1000)
        }, false)
    }
    cloneFor(el) {
        return new CursorAutohider(el, this.#check, this.#state)
    }
    hide() {
        this.#el.style.cursor = 'none'
        this.#state.hidden = true
    }
    show() {
        this.#el.style.removeProperty('cursor')
        this.#state.hidden = false
    }
}

class History extends EventTarget {
    #arr = []
    #index = -1
    pushState(x) {
        const last = this.#arr[this.#index]
        if (last === x || last?.fraction && last.fraction === x.fraction) return
        this.#arr[++this.#index] = x
        this.#arr.length = this.#index + 1
        this.dispatchEvent(new Event('index-change'))
    }
    replaceState(x) {
        const index = this.#index
        this.#arr[index] = x
    }
    back() {
        const index = this.#index
        if (index <= 0) return
        const detail = { state: this.#arr[index - 1] }
        this.#index = index - 1
        this.dispatchEvent(new CustomEvent('popstate', { detail }))
        this.dispatchEvent(new Event('index-change'))
    }
    forward() {
        const index = this.#index
        if (index >= this.#arr.length - 1) return
        const detail = { state: this.#arr[index + 1] }
        this.#index = index + 1
        this.dispatchEvent(new CustomEvent('popstate', { detail }))
        this.dispatchEvent(new Event('index-change'))
    }
    get canGoBack() {
        return this.#index > 0
    }
    get canGoForward() {
        return this.#index < this.#arr.length - 1
    }
    clear() {
        this.#arr = []
        this.#index = -1
    }
}

const languageInfo = lang => {
    if (!lang) return {}
    try {
        const canonical = Intl.getCanonicalLocales(lang)[0]
        const locale = new Intl.Locale(canonical)
        const isCJK = ['zh', 'ja', 'kr'].includes(locale.language)
        const direction = (locale.getTextInfo?.() ?? locale.textInfo)?.direction
        return { canonical, locale, isCJK, direction }
    } catch (e) {
        console.warn(e)
        return {}
    }
}

export class View extends HTMLElement {
    #root = this.attachShadow({ mode: 'closed' })
    #sectionProgress
    #tocProgress
    #pageProgress
    #cursorAutohider = new CursorAutohider(this, () =>
        this.hasAttribute('autohide-cursor'))
    isFixedLayout = false
    lastLocation
    history = new History()
    constructor() {
        super()
        this.history.addEventListener('popstate', ({ detail }) => {
            const resolved = this.resolveNavigation(detail.state)
            this.renderer.goTo(resolved).catch(e => this.#navigationFailed(detail.state, e))
        })
    }
    async open(book) {
        this.book = book
        this.language = languageInfo(book.metadata?.language)

        if (book.splitTOCHref && book.getTOCFragment) {
            const ids = book.sections.map(s => s.id)
            this.#sectionProgress = new SectionProgress(book.sections, 1500, 1600)
            this.screens = new ScreenPages(this.#sectionProgress.sizes)
            const splitHref = book.splitTOCHref.bind(book)
            const getFragment = book.getTOCFragment.bind(book)
            this.#tocProgress = new TOCProgress()
            await this.#tocProgress.init({
                toc: book.toc ?? [], ids, splitHref, getFragment })
            this.#pageProgress = new TOCProgress()
            await this.#pageProgress.init({
                toc: book.pageList ?? [], ids, splitHref, getFragment })
        }

        this.isFixedLayout = this.book.rendition?.layout === 'pre-paginated'
        if (this.isFixedLayout) {
            await import('./fixed-layout.js')
            this.renderer = document.createElement('foliate-fxl')
        } else {
            await import('./paginator.js')
            this.renderer = document.createElement('foliate-paginator')
        }
        this.renderer.setAttribute('exportparts', 'head,foot,filter')
        if (this.hasAttribute('no-preload')) this.renderer.setAttribute('no-preload', '')
        this.renderer.addEventListener('load', e => this.#onLoad(e.detail))
        this.renderer.addEventListener('relocate', e => this.#onRelocate(e.detail))
        this.renderer.addEventListener('create-overlayer', e =>
            e.detail.attach(this.#createOverlayer(e.detail)))
        this.renderer.open(book)
        this.#root.append(this.renderer)

        if (book.sections.some(section => section.mediaOverlay)) {
            const activeClass = book.media.activeClass
            const playbackActiveClass = book.media.playbackActiveClass
            this.mediaOverlay = book.getMediaOverlay()
            let lastActive
            this.mediaOverlay.addEventListener('highlight', e => {
                const resolved = this.resolveNavigation(e.detail.text)
                this.renderer.goTo(resolved)
                    .then(() => {
                        // Readwan patch: upstream wrote `x.index = resolved.index`,
                        // which always picked the first chapter and renumbered it
                        const contents = findContents(
                            this.renderer.getContents(), resolved.index)
                        const el = contents && resolved.anchor(contents.doc)
                        if (!el?.classList) return
                        el.classList.add(activeClass)
                        if (playbackActiveClass) el.ownerDocument
                            .documentElement.classList.add(playbackActiveClass)
                        lastActive = new WeakRef(el)
                    })
            })
            this.mediaOverlay.addEventListener('unhighlight', () => {
                const el = lastActive?.deref()
                if (el) {
                    el.classList.remove(activeClass)
                    if (playbackActiveClass) el.ownerDocument
                        .documentElement.classList.remove(playbackActiveClass)
                }
            })
        }
    }
    close() {
        this.renderer?.destroy()
        this.renderer?.remove()
        this.#sectionProgress = null
        this.#tocProgress = null
        this.#pageProgress = null
        this.lastLocation = null
        this.history.clear()
        this.mediaOverlay = null
    }
    async textStart() {
        const { sections, landmarks, toc } = this.book
        const first = sections.findIndex(s => s.linear !== 'no')
        const landmark = landmarks?.find(m => m.href
            && (m.type.includes('bodymatter') || m.type.includes('text'))
            && sections[this.resolveNavigation(m.href)?.index])
        if (landmark) return landmark
        if (this.isFixedLayout || first < 0) return
        // Inspect the spine only when the book has no explicit starting landmark.
        const frontTypes = new Set(['frontmatter', 'toc', 'copyright-page', 'dedication',
            'titlepage', 'halftitlepage', 'colophon'])
        const inspect = async section => {
            const doc = await section.createDocument()
            const root = doc.body ?? doc.documentElement
            for (const el of root.querySelectorAll('style, script, [hidden], nav')) el.remove()
            const text = root.textContent.replace(/\s+/g, ' ').trim()
            const heading = root.querySelector('h1,h2,h3')?.textContent.trim()
            const front = [root, ...root.querySelectorAll('section,div,article,[role="doc-toc"]')]
                .some(node => node.matches('[role="doc-toc"]')
                    || node.getAttribute('epub:type')?.split(/\s+/).some(type => frontTypes.has(type)))
            return { text, heading, front, picture: root.querySelector('img, image, svg') }
        }
        function* entries(items) {
            for (const item of items ?? []) {
                yield item
                yield* entries(item.subitems)
            }
        }
        try {
            const plate = await inspect(sections[first])
            if (!plate.front && plate.text.length >= 120) return
            const names = new Map()
            let later
            for (const item of entries(toc)) {
                if (!item.href) continue
                const index = this.resolveNavigation(item.href)?.index
                if (index === first && !plate.front && plate.text) return
                if (!(index > first) || !sections[index] || sections[index].linear === 'no') continue
                if (!names.has(index)) names.set(index, item)
                if (plate.front) continue
                if (!/^(?:prologue|introduction|(?:chapter|part|book)\s+(?:0*1|one|i)|0*1|one|i)\b/i.test(item.label?.trim())) continue
                if (index >= 6 && !plate.picture) {
                    later = { ...item, offerOnly: true }
                    break
                }
                const page = await inspect(sections[index]).catch(() => null)
                if (page && !page.front && page.text.length >= 120) return { ...item, plate: first }
            }
            if (plate.front || plate.picture) {
                // A marked plate can contain a whole page of legal text. Follow spine
                // order so a later named chapter cannot displace the opening story.
                for (let index = first + 1; index < Math.min(first + 6, sections.length); index++) {
                    const section = sections[index]
                    if (section.linear === 'no' || !section.id) continue
                    const item = names.get(index)
                    if (names.size && !item && !plate.front) continue
                    const page = await inspect(section).catch(() => null)
                    if (!page?.text || page.front || (!item && page.text.length < 120)) continue
                    return { href: item?.href ?? section.id, plate: first,
                        label: page.heading || item?.label || 'Start reading' }
                }
            }
            return later
        } catch {
            // This optional peek must never prevent opening a readable first page.
        }
    }
    async goToTextStart(start = this.textStart()) {
        const target = await start
        if (target && !target.offerOnly) {
            const landed = await this.goTo(target.href)
            if (landed) {
                if (target.plate != null) this.renderer?.pairOpening(target.plate, landed.index)
                return
            }
        }
        return this.goTo(this.book.sections.findIndex(s => s.linear !== 'no'))
    }
    async init({ lastLocation, showTextStart }) {
        const resolved = lastLocation ? this.resolveNavigation(lastLocation) : null
        if (resolved) {
            await this.renderer.goTo(resolved)
            this.history.pushState(lastLocation)
        }
        else if (showTextStart) await this.goToTextStart()
        else {
            this.history.pushState(0)
            await this.next()
        }
    }
    #emit(name, detail, cancelable) {
        return this.dispatchEvent(new CustomEvent(name, { detail, cancelable }))
    }
    #onRelocate({ reason, range, index, fraction, size, screen }) {
        const progress = this.#sectionProgress?.getProgress(index, fraction, size) ?? {}
        // Readwan patch: a page is what is on the screen, not a stretch of the file
        if (screen && this.screens) progress.location = this.screens.see({ index, ...screen })
        const tocItem = this.#tocProgress?.getProgress(index, range)
        const pageItem = this.#pageProgress?.getProgress(index, range)
        const cfi = this.getCFI(index, range)
        this.lastLocation = { ...progress, tocItem, pageItem, cfi, range }
        if (reason === 'snap' || reason === 'page' || reason === 'scroll')
            this.history.replaceState(cfi)
        // Readwan patch: `reason` tells a page turn from the same words laid out again
        this.#emit('relocate', { ...this.lastLocation, reason })
    }
    #onLoad({ doc, index }) {
        // set language and dir if not already set
        doc.documentElement.lang ||= this.language.canonical ?? ''
        if (!this.language.isCJK)
            doc.documentElement.dir ||= this.language.direction ?? ''

        this.#handleLinks(doc, index)
        this.#cursorAutohider.cloneFor(doc.documentElement)

        this.#emit('load', { doc, index })
    }
    #handleLinks(doc, index) {
        const { book } = this
        const section = book.sections[index]
        doc.addEventListener('click', e => {
            const a = e.target.closest('a[href]')
            if (!a) return
            e.preventDefault()
            const href_ = a.getAttribute('href')
            const href = section?.resolveHref?.(href_) ?? href_
            if (book?.isExternal?.(href))
                // Readwan patch: never opened from here; the app asks the reader
                this.#emit('external-link', { a, href: href_ })
            else Promise.resolve(this.#emit('link', { a, href }, true))
                .then(x => x ? this.goTo(href) : null)
                .catch(e => console.error(e))
        })
    }
    async addAnnotation(annotation, remove) {
        const { value } = annotation
        const { index, anchor } = await this.resolveNavigation(value)
        const obj = this.#getOverlayer(index)
        if (obj) {
            const { overlayer, doc } = obj
            overlayer.remove(value)
            if (!remove) {
                const range = doc ? anchor(doc) : anchor
                const draw = (func, opts) => overlayer.add(value, range, func, opts)
                this.#emit('draw-annotation', { draw, annotation, doc, range })
            }
        }
        const label = this.#tocProgress.getProgress(index)?.label ?? ''
        return { index, label }
    }
    deleteAnnotation(annotation) {
        return this.addAnnotation(annotation, true)
    }
    #getOverlayer(index) {
        return this.renderer.getContents()
            .find(x => x.index === index && x.overlayer)
    }
    #createOverlayer({ doc, index }) {
        const overlayer = new Overlayer()
        doc.addEventListener('click', e => {
            const [value, range] = overlayer.hitTest(e)
            if (value) {
                this.#emit('show-annotation', { value, index, range })
            }
        }, false)

        // Readwan patch: emitted once the overlayer is attached, so listeners can draw
        queueMicrotask(() => this.#emit('create-overlay', { index }))
        return overlayer
    }
    async showAnnotation(annotation) {
        const { value } = annotation
        const resolved = await this.goTo(value)
        if (resolved) {
            const { index, anchor } = resolved
            const { doc } =  this.#getOverlayer(index)
            const range = anchor(doc)
            this.#emit('show-annotation', { value, index, range })
        }
    }
    getCFI(index, range) {
        const baseCFI = this.book.sections[index].cfi ?? CFI.fake.fromIndex(index)
        if (!range) return baseCFI
        return CFI.joinIndir(baseCFI, CFI.fromRange(range))
    }
    resolveCFI(cfi) {
        if (this.book.resolveCFI)
            return this.book.resolveCFI(cfi)
        else {
            const parts = CFI.parse(cfi)
            const index = CFI.fake.toIndex((parts.parent ?? parts).shift())
            const hasLocal = parts.parent ? parts.parent.length > 0 : parts.length > 0
            const anchor = hasLocal ? doc => CFI.toRange(doc, parts) : () => 0
            return { index, anchor }
        }
    }
    resolveNavigation(target) {
        try {
            if (typeof target === 'number') return { index: target }
            if (typeof target.fraction === 'number') {
                const [index, anchor] = this.#sectionProgress.getSection(target.fraction)
                return { index, anchor }
            }
            if (CFI.isCFI.test(target)) return this.resolveCFI(target)
            return this.book.resolveHref(target)
        } catch (e) {
            console.error(e)
            console.error(`Could not resolve target ${target}`)
        }
    }
    async goTo(target) {
        const resolved = this.resolveNavigation(target)
        try {
            // Readwan patch: `false` means a newer navigation replaced this one
            if (!resolved || await this.renderer.goTo(resolved) === false) return
            this.history.pushState(target)
            return resolved
        } catch(e) {
            this.#navigationFailed(target, e)
        }
    }
    #navigationFailed(target, error) {
        this.#emit('navigation-error', { target, error })
    }
    async goToFraction(frac) {
        const [index, anchor] = this.#sectionProgress.getSection(frac)
        await this.renderer.goTo({ index, anchor })
        this.history.pushState({ fraction: frac })
    }
    async select(target) {
        try {
            const obj = await this.resolveNavigation(target)
            await this.renderer.goTo({ ...obj, select: true })
            this.history.pushState(target)
        } catch(e) {
            console.error(e)
            console.error(`Could not go to ${target}`)
        }
    }
    deselect() {
        for (const { doc } of this.renderer.getContents())
            doc.defaultView.getSelection().removeAllRanges()
    }
    getSectionFractions() {
        return (this.#sectionProgress?.sectionFractions ?? [])
            .map(x => x + Number.EPSILON)
    }
    getProgressOf(index, range) {
        const tocItem = this.#tocProgress?.getProgress(index, range)
        const pageItem = this.#pageProgress?.getProgress(index, range)
        return { tocItem, pageItem }
    }
    async getTOCItemOf(target) {
        try {
            const { index, anchor } = await this.resolveNavigation(target)
            const doc = await this.book.sections[index].createDocument()
            const frag = anchor(doc)
            const isRange = frag instanceof Range
            const range = isRange ? frag : doc.createRange()
            if (!isRange) range.selectNodeContents(frag)
            return this.#tocProgress.getProgress(index, range)
        } catch(e) {
            console.error(e)
            console.error(`Could not get ${target}`)
        }
    }
    async prev(distance) {
        await this.renderer.prev(distance)
    }
    async next(distance) {
        // Readwan patch: says that there is nothing after this, for what comes after a book
        const { atEnd } = this.renderer
        await this.renderer.next(distance)
        if (atEnd && this.renderer.atEnd) this.#emit('past-end')
    }
    goLeft() {
        return this.book.dir === 'rtl' ? this.next() : this.prev()
    }
    goRight() {
        return this.book.dir === 'rtl' ? this.prev() : this.next()
    }
    startMediaOverlay() {
        const { index } = this.renderer.getContents()[0]
        return this.mediaOverlay.start(index)
    }
}

customElements.define('foliate-view', View)
