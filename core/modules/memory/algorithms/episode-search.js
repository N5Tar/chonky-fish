// The agent supplies aliases, constraints and normalized dates. No language- or
// domain-specific dictionaries. Keep the current event separate from its origin.
const norm = value => (value ?? '').normalize('NFKC').toLowerCase()
const contains = (value, word) => norm(value).includes(norm(word))
const matchesDate = (doc, value) => {
  const [start, end] = value.split('..')
  if (end) return doc.date && doc.date >= start && doc.date <= end
  return contains(doc.date, value) || contains(doc.body, value)
}

export function rankEpisodes(records, query) {
  const { subject, terms, place, action, time, modifiers, field } = query
  const words = [...new Set([subject, ...terms].map(norm).filter(Boolean))]
  if (!words.length) return []
  const candidates = []
  for (const doc of records) {
    const text = norm([doc.project, doc.topic, ...(Array.isArray(doc.workTopics) ? doc.workTopics : []), doc.action, doc.person, doc.place, doc.date, doc.body].join(' '))
    if (!words.some(word => text.includes(word))) continue
    if (place && !contains(doc.place, place)) continue
    if (action && !contains(doc.action, action) && !contains(doc.body, action)) continue
    if (!time.every(term => matchesDate(doc, term))) continue
    const prior = doc.prior
    const linked = prior ? norm([prior.topic, prior.action, prior.date, prior.place].join(' ')) : ''
    if (!modifiers.every(term => text.includes(norm(term)) || linked.includes(norm(term)))) continue
    const topic = norm(doc.topic)
    const score = (words.includes(topic) ? 4 : words.some(word => topic.includes(word)) ? 2 : 0)
      + (field && text.includes(norm(field)) ? 1 : 0)
    candidates.push({ doc, text, score })
  }
  if (!candidates.length) return []
  const avg = candidates.reduce((n, c) => n + c.text.length, 0) / candidates.length
  for (const word of words) {
    const df = candidates.filter(c => c.text.includes(word)).length
    const idf = Math.log(1 + (candidates.length - df + 0.5) / (df + 0.5))
    for (const c of candidates) {
      const tf = c.text.split(word).length - 1
      c.score += idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * c.text.length / avg))
    }
  }
  return candidates.sort((a, b) => b.score - a.score).map(c => c.doc)
}
