export type TextOrJson = { text: string } | { json: object }

/** Where an object, or a list of them, may start: `[403]` and `{name}` are only text */
const JSON_START = /\{\s*"|\[\s*\{/g

/** Where the bracket that opens at `start` has closed, or -1 when it never does */
const endOfBracket = (text: string, start: number) => {
  let depth = 0
  let inString = false
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (inString) {
      if (char === '\\') i++
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{' || char === '[') depth++
    else if (char === '}' || char === ']') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/** Splits text such as `Error: {"code": 1}` into its words and the JSON within, in order */
export const splitJson = (text: string): TextOrJson[] => {
  const parts: TextOrJson[] = []
  const addText = (from: number, to?: number) => {
    const words = text.slice(from, to).trim()
    // Not the punctuation left around JSON
    if (/[\p{L}\p{N}]/u.test(words)) parts.push({ text: words })
  }

  let shownTo = 0
  let searchFrom = 0
  for (;;) {
    JSON_START.lastIndex = searchFrom
    const start = JSON_START.exec(text)?.index
    if (start === undefined) break
    const end = endOfBracket(text, start)
    // Cut short, so what's nested in it isn't worth picking out
    if (end === -1) break
    searchFrom = end
    try {
      const json = JSON.parse(text.slice(start, end))
      addText(shownTo, start)
      parts.push({ json })
      shownTo = end
    } catch {
      // Only looked like JSON, so it stays in the text
    }
  }
  if (shownTo === 0) return [{ text }]
  addText(shownTo)
  return parts
}
