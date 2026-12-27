// Readwan addition: `getContents()` can now return a preloaded chapter as well as
// the visible one, so callers must select by index.
export const findContents = (contents, index) => contents.find(x => x.index === index)
