// Readwan patch: upstream found `url(...)` with one regular expression, which a
// stylesheet can step around with an escape (`u\72l(`), a comment
// (`@import/**/"..."`), a quote inside a quoted address, or a bare string in
// `image-set()`. Anything missed here is still stopped by the CSP, but a book
// should not get as far as asking.

const STRING = String.raw`"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'`
const COMMENT = new RegExp(String.raw`(${STRING})|\/\*[\s\S]*?(?:\*\/|$)`, 'g')
// only letters: `\31 ` or `\3a ` in a class name would change meaning if decoded
const ESCAPED_LETTER = /\\(?:0{0,4}([46][1-9a-f]|[57][0-9a])(?:\r\n|[ \t\r\n\f])?|([g-z]))/gi
const URL_FUNCTION = new RegExp(String.raw`\burl\(\s*(?:(${STRING})|([^"')]*?))\s*\)`, 'gi')
const IMPORT_STRING = new RegExp(String.raw`(@import\s*)(${STRING})`, 'gi')
const IMAGE_SET = new RegExp(String.raw`\bimage-set\((?:${STRING}|\((?:${STRING}|[^()"'])*\)|[a-z-]+\((?:${STRING}|[^()"'])*\)|[^()"'])*\)`, 'gi')
const SET_STRING = new RegExp(String.raw`((?:type|url)\(\s*)?(${STRING})`, 'gi')

const unquote = str => str.slice(1, -1)

const replaceAsync = async (str, regex, f) => {
    const results = []
    for (const match of str.matchAll(regex)) results.push(await f(...match))
    return str.replace(regex, () => results.shift())
}

/**
 * Passes every address in a stylesheet to `load`, which returns the address to use
 * instead, or a falsy value if it must not be loaded.
 */
export const rewriteCSS = async (css, load) => {
    const resolve = async address => await load(address) || 'about:invalid'
    const plain = css
        .replace(COMMENT, (_, string) => string ?? ' ')
        .replace(ESCAPED_LETTER, (_, hex, letter) =>
            letter ?? String.fromCharCode(parseInt(hex, 16)))
    const sets = await replaceAsync(plain, IMAGE_SET, set =>
        // a string directly in the set is an address; in `type("image/png")` it is not
        replaceAsync(set, SET_STRING, async (match, fn, string) =>
            fn ? match : `"${await resolve(unquote(string))}"`))
    const urls = await replaceAsync(sets, URL_FUNCTION, async (match, string, bare) => {
        const address = string ? unquote(string) : bare
        return /^(blob:|about:invalid)/.test(address) ? match : `url("${await resolve(address)}")`
    })
    return replaceAsync(urls, IMPORT_STRING, async (_, rule, string) =>
        `${rule}"${await resolve(unquote(string))}"`)
}
