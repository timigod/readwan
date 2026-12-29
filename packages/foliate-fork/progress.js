// Modified from foliate-js 78914ae (MIT, (c) 2022 John Factotum). See LICENSE and README.md.
// assign a unique ID for each TOC item
const assignIDs = toc => {
    let id = 0
    const assignID = item => {
        item.id = id++
        if (item.subitems) for (const subitem of item.subitems) assignID(subitem)
    }
    for (const item of toc) assignID(item)
    return toc
}

const flatten = items => items
    .map(item => item.subitems?.length
        ? [item, flatten(item.subitems)].flat()
        : item)
    .flat()

export class TOCProgress {
    async init({ toc, ids, splitHref, getFragment }) {
        assignIDs(toc)
        const items = flatten(toc)
        const grouped = new Map()
        for (const [i, item] of items.entries()) {
            const [id, fragment] = await splitHref(item?.href) ?? []
            const value = { fragment, item }
            if (grouped.has(id)) grouped.get(id).items.push(value)
            else grouped.set(id, { prev: items[i - 1], items: [value] })
        }
        const map = new Map()
        for (const [i, id] of ids.entries()) {
            if (grouped.has(id)) map.set(id, grouped.get(id))
            else map.set(id, map.get(ids[i - 1]))
        }
        this.ids = ids
        this.map = map
        this.getFragment = getFragment
    }
    getProgress(index, range) {
        if (!this.ids) return
        const id = this.ids[index]
        const obj = this.map.get(id)
        if (!obj) return null
        const { prev, items } = obj
        if (!items) return prev
        if (!range || items.length === 1 && !items[0].fragment) return items[0].item

        const doc = range.startContainer.getRootNode()
        for (const [i, { fragment }] of items.entries()) {
            const el = this.getFragment(doc, fragment)
            if (!el) continue
            if (range.comparePoint(el, 0) > 0)
                return (items[i - 1]?.item ?? prev)
        }
        return items[items.length - 1].item
    }
}

export class SectionProgress {
    constructor(sections, sizePerLoc, sizePerTimeUnit) {
        this.sizes = sections.map(s => s.linear != 'no' && s.size > 0 ? s.size : 0)
        this.sizePerLoc = sizePerLoc
        this.sizePerTimeUnit = sizePerTimeUnit
        this.sizeTotal = this.sizes.reduce((a, b) => a + b, 0)
        this.sectionFractions = this.#getSectionFractions()
    }
    #getSectionFractions() {
        const { sizeTotal } = this
        const results = [0]
        let sum = 0
        for (const size of this.sizes) results.push((sum += size) / sizeTotal)
        return results
    }
    // get progress given index of and fractions within a section
    getProgress(index, fractionInSection, pageFraction = 0) {
        const { sizes, sizePerLoc, sizePerTimeUnit, sizeTotal } = this
        const sizeInSection = sizes[index] ?? 0
        const sizeBefore = sizes.slice(0, index).reduce((a, b) => a + b, 0)
        const size = sizeBefore + fractionInSection * sizeInSection
        const nextSize = size + pageFraction * sizeInSection
        const remainingTotal = sizeTotal - size
        const remainingSection = (1 - fractionInSection) * sizeInSection
        return {
            fraction: nextSize / sizeTotal,
            // Readwan patch: where the page starts; `fraction` is where it ends
            start: size / sizeTotal,
            section: {
                current: index,
                total: sizes.length,
            },
            location: {
                current: Math.floor(size / sizePerLoc),
                next: Math.floor(nextSize / sizePerLoc),
                total: Math.ceil(sizeTotal / sizePerLoc),
            },
            time: {
                section: remainingSection / sizePerTimeUnit,
                total: remainingTotal / sizePerTimeUnit,
            },
        }
    }
    // the inverse of `getProgress`
    // get index of and fraction in section based on total fraction
    getSection(fraction) {
        if (fraction <= 0) return [0, 0]
        if (fraction >= 1) return [this.sizes.length - 1, 1]
        fraction = fraction + Number.EPSILON
        const { sizeTotal } = this
        let index = this.sectionFractions.findIndex(x => x > fraction) - 1
        if (index < 0) return [0, 0]
        while (!this.sizes[index]) index++
        const fractionInSection = (fraction - this.sectionFractions[index])
            / (this.sizes[index] / sizeTotal)
        return [index, fractionInSection]
    }
}

/**
 * Readwan: the page numbers of a book whose pages are screens. Every turn is one page, so two
 * screens never share a number. Chapters that were laid out count what they hold; the others are
 * estimated from those. The estimate of a chapter that is behind the reader never changes again,
 * so a number only moves when the text is laid out anew.
 */
export class ScreenPages {
    #sizes
    #real = new Map()
    #held = new Map()
    #shape
    #room = 1500
    #index = 0
    #page = 0
    constructor(sizes) {
        this.#sizes = sizes
    }
    /** What a screen holds, from the chapters long enough to tell. */
    get #each() {
        let size = 0, pages = 0
        for (const [index, count] of this.#real) {
            if (count < 3 || !this.#sizes[index]) continue
            size += this.#sizes[index]
            pages += count
        }
        return pages ? size / pages : this.#room
    }
    count(index, each = this.#each) {
        const size = this.#sizes[index]
        return this.#real.get(index) ?? this.#held.get(index)
            ?? (size ? Math.max(1, Math.round(size / each)) : 0)
    }
    before(index) {
        const each = this.#each
        let pages = 0
        for (let i = 0; i < index; i++) pages += this.count(i, each)
        return pages
    }
    get total() {
        return this.before(this.#sizes.length)
    }
    /** Called for every screen: `page` from 0 of the `pages` its chapter has. */
    see({ index, page, pages, shape, room }) {
        if (shape !== this.#shape) {
            this.#real.clear()
            this.#held.clear()
            this.#shape = shape
            this.#room = room
            this.#index = index
        }
        const guess = this.count(index)
        const prevReal = this.#real.get(index)
        const back = index < this.#index
        this.#real.set(index, pages)
        if (this.#real.size === 1 && prevReal !== undefined && prevReal !== pages)
            this.#held.clear()
        this.#index = index
        this.#page = page
        const each = this.#each
        for (let i = 0; i < index; i++)
            if (!this.#real.has(i) && !this.#held.has(i)) this.#held.set(i, this.count(i, each))
        // Read backwards, a chapter ends where the next one began. What it has more or less
        // than was thought is taken from the chapters before it.
        let more = back ? pages - guess : 0
        for (let i = index - 1; more && i >= 0; i--) {
            if (!this.#held.has(i)) continue
            const was = this.#held.get(i)
            const now = Math.max(1, was - more)
            this.#held.set(i, now)
            more -= was - now
        }
        const current = this.before(index) + page
        return { current, total: Math.max(this.total, current + 1) }
    }
    snapshot() {
        if (!this.#shape) return null
        return {
            shape: this.#shape,
            room: this.#room,
            index: this.#index,
            real: [...this.#real.entries()],
            held: [...this.#held.entries()],
        }
    }
    restore(snap) {
        if (!snap || typeof snap.shape !== 'string') return null
        if (this.#shape && this.#shape !== snap.shape) return null
        this.#shape = snap.shape
        if (typeof snap.room === 'number' && snap.room > 0) this.#room = snap.room
        for (const [k, v] of snap.real ?? [])
            if (!this.#real.has(k) && typeof v === 'number' && v > 0) {
                this.#real.set(k, v)
                this.#held.delete(k)
            }
        for (const [k, v] of snap.held ?? [])
            if (!this.#real.has(k) && typeof v === 'number' && v > 0) this.#held.set(k, v)
        const current = this.before(this.#index) + this.#page
        return { current, total: Math.max(this.total, current + 1) }
    }
    /** The chapter that has a page, counted from 1, and how far into it. */
    find(number) {
        const each = this.#each
        let at = 0, last = 0
        for (let i = 0; i < this.#sizes.length; i++) {
            const pages = this.count(i, each)
            if (!pages) continue
            last = i
            if (number <= at + pages)
                return { index: i, fraction: pages > 1 ? Math.max(0, number - at - 1) / (pages - 1) : 0 }
            at += pages
        }
        return { index: last, fraction: 1 }
    }
}
