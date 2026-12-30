import { decodeDraft, encodeExpandedSpell } from './algorithms/composer.js'
import { expandSpell, isReservedSpellCommand, parseSpellCommand } from './algorithms/spells.js'

const cmdBeforeSep = /^\s*\/([a-z][a-z0-9-]{1,19})\x1efish-files:/
// Exact ES whitespace check using integer ranges so CJK/emoji text skips regex.
const isSpace = c => c < 0xA0
  ? c === 32 || (c >= 9 && c <= 13)
  : c === 0xA0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200A) || c === 0x2028 || c === 0x2029 || c === 0x202F || c === 0x205F || c === 0x3000 || c === 0xFEFF
function startsWithSlash(text) {
  if (typeof text !== 'string') return false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 47) return true
    if (!isSpace(c)) return false
  }
  return false
}

// Match and expand learned spells only at send/budget time. Drafts, messages,
// titles, copy text, and handoff history keep the original short command.
export function spellDelivery(db) {
  const find = db.prepare('SELECT id,body FROM spell WHERE cmd=? AND deleted=0 LIMIT 1')
  const bump = db.prepare('UPDATE spell SET uses=uses+1 WHERE id=? AND deleted=0')

  function parseCandidate(draft) {
    if (!startsWithSlash(draft)) return null
    const raw = parseSpellCommand(draft)
    if (raw) return { cmd: raw.cmd, raw }
    const m = cmdBeforeSep.exec(draft)
    return m ? { cmd: m[1], raw: null } : null
  }

  function decodeForCommand(draft, candidate, cachedDecoded) {
    const decoded = cachedDecoded ?? decodeDraft(draft)
    if (decoded.invalidIssue) return null
    const parsed = decoded.text.length === draft.length ? candidate.raw : parseSpellCommand(decoded.text)
    return parsed && !isReservedSpellCommand(parsed.cmd) ? { decoded, parsed } : null
  }

  function match(draft, cachedDecoded) {
    const candidate = parseCandidate(draft)
    if (!candidate || isReservedSpellCommand(candidate.cmd)) return null
    const row = find.get(candidate.cmd)
    if (!row || typeof row.body !== 'string' || !row.body.trim()) return null
    const resolved = decodeForCommand(draft, candidate, cachedDecoded)
    return resolved ? { id: row.id, body: row.body, ...resolved } : null
  }

  function encodeForDelivery(draft, spellBody, matched) {
    if (typeof spellBody !== 'string' || !spellBody.trim()) return draft
    let resolved = matched?.decoded && matched?.parsed ? matched : null
    if (!resolved) {
      const candidate = parseCandidate(draft)
      if (!candidate || isReservedSpellCommand(candidate.cmd)) return draft
      resolved = decodeForCommand(draft, candidate)
      if (!resolved) return draft
    }
    return encodeExpandedSpell(draft, resolved.parsed, expandSpell({ body: spellBody }, resolved.parsed.appendix), resolved.decoded)
  }

  return { match, encodeForDelivery, recordUse: id => { if (id != null) bump.run(id) } }
}
