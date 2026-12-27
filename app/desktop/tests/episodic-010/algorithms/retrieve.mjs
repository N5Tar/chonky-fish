// Chinese unigrams and bigrams. No per-story dictionaries or embeddings.
export function tokens(text) {
  const set = new Set()
  for (const segment of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) {
    const chars = Array.from(segment)
    for (let i = 0; i < chars.length; i++) {
      set.add(chars[i])
      if (i) set.add(chars[i-1] + chars[i])
    }
  }
  return [...set]
}

export function select(rows, message, query) {
  const terms = new Set(tokens(message + ' ' + query))
  const scored = rows.map(({ value, bm }) => {
    const words = tokens([value.title, ...value.terms, value.text].join(' '))
    const overlap = words.filter(w => w.length > 1 && terms.has(w))
    const keys = value.terms.filter(k => k.length > 1 && (message.includes(k) || query.includes(k)))
    return { value, bm, overlap, keys }
  }).filter(r => r.overlap.length || r.keys.length)
  scored.sort((a,b) => b.keys.length - a.keys.length || b.overlap.length - a.overlap.length || a.bm - b.bm)
  // When several episodes match the same clues, avoid breaking the tie on frequency alone.
  const [first, next] = scored
  if (!first || (next && first.keys.length === next.keys.length &&
      first.overlap.length === next.overlap.length && first.bm === next.bm)) return []
  return [first.value]
}
