import type { WorkDatabase } from './background-types.ts'
import { decodeDraft, encodeExpandedSpell } from './algorithms/composer.ts'
import { expandSpell, isReservedSpellCommand, isWhitespaceCode, parseSpellCommand } from './algorithms/spells.ts'
import type { DecodedDraft, ParsedSpellCommand } from './composer-types.ts'

export interface SpellDeliveryMatch {
  readonly id: string
  readonly body: string
  readonly decoded: DecodedDraft
  readonly parsed: ParsedSpellCommand
}

export interface SpellDelivery {
  readonly match: (draft: string, cachedDecoded?: DecodedDraft) => SpellDeliveryMatch | null
  readonly encodeForDelivery: (draft: string, spellBody: unknown, matched?: Partial<Pick<SpellDeliveryMatch, 'decoded' | 'parsed'>> | null) => string
  readonly recordUse: (id: string | null | undefined) => void
}

const cmdBeforeSep = /^\s*\/([a-z][a-z0-9-]{1,19})\x1efish-files:/

function startsWithSlash(text: unknown): text is string {
  if (typeof text !== 'string') return false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 47) return true
    if (!isWhitespaceCode(c)) return false
  }
  return false
}

// Match and expand learned spells only at send/budget time. Drafts, messages,
// titles, copy text, and handoff history keep the original short command.
export function spellDelivery(db: WorkDatabase): SpellDelivery {
  const find = db.prepare('SELECT id,body FROM spell WHERE cmd=? AND deleted=0 LIMIT 1')
  const bump = db.prepare('UPDATE spell SET uses=uses+1 WHERE id=? AND deleted=0')

  function parseCandidate(draft: string): { cmd: string; raw: ParsedSpellCommand | null } | null {
    if (!startsWithSlash(draft)) return null
    const raw = parseSpellCommand(draft)
    if (raw) return { cmd: raw.cmd, raw }
    const m = cmdBeforeSep.exec(draft)
    return m ? { cmd: m[1]!, raw: null } : null
  }

  function decodeForCommand(
    draft: string,
    candidate: { cmd: string; raw: ParsedSpellCommand | null },
    cachedDecoded?: DecodedDraft,
  ): { decoded: DecodedDraft; parsed: ParsedSpellCommand } | null {
    const decoded = cachedDecoded ?? decodeDraft(draft)
    if (decoded.invalidIssue) return null
    const parsed = decoded.text.length === draft.length ? candidate.raw : parseSpellCommand(decoded.text)
    return parsed && !isReservedSpellCommand(parsed.cmd) ? { decoded, parsed } : null
  }

  function match(draft: string, cachedDecoded?: DecodedDraft): SpellDeliveryMatch | null {
    const candidate = parseCandidate(draft)
    if (!candidate || isReservedSpellCommand(candidate.cmd)) return null
    const row = find.get(candidate.cmd)
    if (!row || typeof row.id !== 'string' || typeof row.body !== 'string' || !row.body.trim()) return null
    const resolved = decodeForCommand(draft, candidate, cachedDecoded)
    return resolved ? { id: row.id, body: row.body, ...resolved } : null
  }

  function encodeForDelivery(
    draft: string,
    spellBody: unknown,
    matched?: Partial<Pick<SpellDeliveryMatch, 'decoded' | 'parsed'>> | null,
  ): string {
    if (typeof spellBody !== 'string' || !spellBody.trim()) return draft
    let resolved: { decoded: DecodedDraft; parsed: ParsedSpellCommand } | null =
      matched?.decoded && matched.parsed ? { decoded: matched.decoded, parsed: matched.parsed } : null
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
