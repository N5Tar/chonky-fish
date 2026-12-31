import { createHash } from 'node:crypto'

const BRAND_PREFIX_RE = /^(t3|fish)[/-]/

function utf8CodePointBytes(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0
  if (cp <= 0x7f) return 1
  if (cp <= 0x7ff) return 2
  if (cp >= 0xd800 && cp <= 0xdfff) return 3
  return cp <= 0xffff ? 3 : 4
}

// T3's temporary ref is flat when a branch already occupies the prefix.
export function temporaryBranch(names: ReadonlySet<string>, token: string): string {
  return (names.has('t3') ? 't3-' : 't3/') + token
}

// Both a file and a folder in refs/heads block the same loose ref. Reserve
// case variants too, including on a case-sensitive clone of a macOS repo.
export function availableBranch(names: readonly string[], requested: string): string {
  const branches = new Set<string>()
  const blocked = new Set<string>()
  for (const raw of names) {
    const lower = raw.toLowerCase()
    branches.add(lower)
    blocked.add(lower)
    for (let i = lower.indexOf('/'); i !== -1; i = lower.indexOf('/', i + 1)) blocked.add(lower.slice(0, i))
  }
  const lowerReq = requested.toLowerCase()
  let conflict = false
  for (let i = lowerReq.indexOf('/'); i !== -1; i = lowerReq.indexOf('/', i + 1)) {
    if (branches.has(lowerReq.slice(0, i))) { conflict = true; break }
  }
  const stem = conflict ? requested.replaceAll('/', '-') : requested
  let name = stem
  for (let i = 1; blocked.has(name.toLowerCase()); i++) name = stem + '-' + i
  return name
}

// Keep directory branding independent of the Git ref and its stable digest.
// The readable prefix is bounded in UTF-8 bytes, never mid-code-point.
export function checkoutName(common: string, branch: string): string {
  const digest = createHash('sha256').update(common + '\0' + branch).digest('hex').slice(0, 16)
  let prefix = 'fish'
  let bytes = 4
  for (const c of '-' + branch.replace(BRAND_PREFIX_RE, '').replaceAll('/', '-')) {
    const next = bytes + utf8CodePointBytes(c)
    if (next > 23) break
    bytes = next
    prefix += c
  }
  return prefix + '-' + digest
}
