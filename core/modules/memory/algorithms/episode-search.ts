// The agent supplies aliases, constraints and normalized dates. No language- or
// domain-specific dictionaries. Keep the current event separate from its origin.
import type { EpisodeQuery, SearchableEpisode } from '../types.ts'

const norm = (value: string | null | undefined): string => (value ?? '').normalize('NFKC').toLowerCase()

interface CompiledTimeTerm {
  start: string
  end: string | undefined
  raw: string
  normalized: string
}

function matchesDate(
  doc: SearchableEpisode,
  term: CompiledTimeTerm,
  getDateNorm: () => string,
  getBodyNorm: () => string,
): boolean {
  if (term.end) return Boolean(doc.date && doc.date >= term.start && doc.date <= term.end)
  return getDateNorm().includes(term.normalized) || getBodyNorm().includes(term.normalized)
}

function countOccurrences(text: string, word: string): number {
  let count = 0
  let pos = 0
  while ((pos = text.indexOf(word, pos)) !== -1) {
    count++
    pos += word.length
  }
  return count
}

function joinEpisodeText(doc: SearchableEpisode): string {
  const parts: (string | null | undefined)[] = [doc.project, doc.topic]
  if (Array.isArray(doc.workTopics)) {
    for (const topic of doc.workTopics) parts.push(topic)
  }
  parts.push(doc.action, doc.person, doc.place, doc.date, doc.body)
  return norm(parts.join(' '))
}

export function rankEpisodes<T extends SearchableEpisode>(records: readonly T[], query: EpisodeQuery): T[] {
  const { subject, terms, place, action, time, modifiers, field } = query
  const words = [...new Set([subject, ...terms].map(norm).filter(Boolean))]
  if (!words.length) return []
  const wordSet = new Set(words)
  const placeNorm = place ? norm(place) : ''
  const actionNorm = action ? norm(action) : ''
  const fieldNorm = field ? norm(field) : ''
  const modifierNorms = modifiers.map(norm)
  const compiledTime: CompiledTimeTerm[] = time.map(raw => {
    const [start, end] = raw.split('..')
    return { start, end, raw, normalized: end ? '' : norm(raw) }
  })

  const candidates: { doc: T; text: string; score: number }[] = []
  for (const doc of records) {
    const text = joinEpisodeText(doc)
    let matchedWord = false
    for (const word of words) {
      if (text.includes(word)) {
        matchedWord = true
        break
      }
    }
    if (!matchedWord) continue
    if (placeNorm && !norm(doc.place).includes(placeNorm)) continue
    let bodyNorm: string | undefined
    const getBodyNorm = (): string => (bodyNorm ??= norm(doc.body))
    if (actionNorm && !norm(doc.action).includes(actionNorm) && !getBodyNorm().includes(actionNorm)) continue
    if (compiledTime.length) {
      let dateNorm: string | undefined
      const getDateNorm = (): string => (dateNorm ??= norm(doc.date))
      let timeOk = true
      for (const term of compiledTime) {
        if (!matchesDate(doc, term, getDateNorm, getBodyNorm)) {
          timeOk = false
          break
        }
      }
      if (!timeOk) continue
    }
    if (modifierNorms.length) {
      const prior = doc.prior
      const linked = prior ? norm([prior.topic, prior.action, prior.date, prior.place].join(' ')) : ''
      let modOk = true
      for (const term of modifierNorms) {
        if (!text.includes(term) && !linked.includes(term)) {
          modOk = false
          break
        }
      }
      if (!modOk) continue
    }
    const topic = norm(doc.topic)
    let topicBoost = 0
    if (wordSet.has(topic)) topicBoost = 4
    else {
      for (const word of words) {
        if (topic.includes(word)) {
          topicBoost = 2
          break
        }
      }
    }
    const score = topicBoost + (fieldNorm && text.includes(fieldNorm) ? 1 : 0)
    candidates.push({ doc, text, score })
  }
  const n = candidates.length
  if (!n) return []
  let totalLen = 0
  for (const c of candidates) totalLen += c.text.length
  const avg = totalLen / n
  const tfs = new Int32Array(n)
  for (const word of words) {
    let df = 0
    for (let i = 0; i < n; i++) {
      const tf = countOccurrences(candidates[i].text, word)
      tfs[i] = tf
      if (tf > 0) df++
    }
    if (!df) continue
    const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5))
    for (let i = 0; i < n; i++) {
      const tf = tfs[i]
      if (!tf) continue
      const c = candidates[i]
      c.score += idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * c.text.length / avg))
    }
  }
  return candidates.sort((a, b) => b.score - a.score).map(c => c.doc)
}
