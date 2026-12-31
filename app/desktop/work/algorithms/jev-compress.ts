import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { clean, type AccessibilityNode, type PageFrame } from './jev-policy.ts'

export interface QueryTerms {
  phrases: string[]
  terms: string[]
}

export interface CompressLimits {
  readonly listFoldThreshold?: number
  readonly listKeepRelevant?: number
  readonly listKeepHead?: number
  readonly listKeepTail?: number
  readonly maxCompressedControls?: number
}

export interface CompressOptions {
  goal?: string
  doneWhen?: string
  constraints?: readonly string[]
  target?: string
  limits?: CompressLimits
}

export interface CompressedNode extends AccessibilityNode {
  region: string
}

export interface FoldedSummary {
  region: string
  afterIndex: number
  hiddenCount: number
  totalCount: number
  summary: string
}

export interface CompressedTree {
  nodes: CompressedNode[]
  hasModal: boolean
  foldedSummaries: FoldedSummary[]
  compressedTree: string
  stats: { before: number; after: number; foldedCount: number }
}

interface GroupMember {
  index: number
  score: number
}

interface ScoredEntry {
  index: number
  node: CompressedNode
  region: string
  score: number
}

const defaults = DESKTOP.work.browserControl.jev
const phrasePattern = /["“「『']([^"”」』'\n]{2,60})["”」』']/g
const wordPattern = /[a-z0-9][a-z0-9._/-]{1,31}/g
const cjkPattern = /[\u4e00-\u9fff]{2,}/g
const sidebarPattern = /sidebar|侧边栏|侧栏|历史|会话列表|目录/
const navPattern = /nav|导航|顶部|菜单|header|标签页/
const footerPattern = /footer|页脚|底部/

// Extract lightweight bilingual lexical tokens + quoted phrases for deterministic relevance scoring.
export function extractQueryTerms(text: unknown): QueryTerms {
  const raw = String(text || '')
  const phrases = new Set<string>()
  for (const match of raw.matchAll(phrasePattern)) {
    const phrase = match[1].trim().toLowerCase()
    if (phrase) phrases.add(phrase)
  }
  const words = new Set<string>()
  for (const match of raw.toLowerCase().matchAll(wordPattern)) {
    words.add(match[0])
  }
  for (const match of raw.matchAll(cjkPattern)) {
    const run = match[0]
    if (run.length <= 6) words.add(run)
    for (let i = 0; i <= run.length - 2; i++) words.add(run.slice(i, i + 2))
    for (let i = 0; i <= run.length - 3; i++) words.add(run.slice(i, i + 3))
  }
  return { phrases: [...phrases], terms: [...words] }
}

function buildHaystack(node: AccessibilityNode): string {
  let hay = node.name || ''
  if (node.value) hay = hay ? hay + ' ' + node.value : node.value
  if (node.href) hay = hay ? hay + ' ' + node.href : node.href
  const options = node.options
  if (Array.isArray(options)) {
    for (let i = 0; i < options.length; i++) {
      const opt = options[i]
      if (opt) hay = hay ? hay + ' ' + opt : opt
    }
  }
  return hay ? hay.toLowerCase() : ''
}

function scoreWithWeights(
  node: AccessibilityNode,
  phrases: readonly string[],
  phraseWeights: readonly number[],
  terms: readonly string[],
  termWeights: readonly number[],
  termPrefixes: readonly number[],
  matched: Uint8Array,
): number {
  const hay = buildHaystack(node)
  if (!hay) return 0
  let score = 0
  for (let i = 0; i < phrases.length; i++) {
    if (hay.includes(phrases[i])) score += phraseWeights[i]
  }
  for (let i = 0; i < terms.length; i++) {
    const parent = termPrefixes[i]
    if (parent >= 0 && !matched[parent]) { matched[i] = 0; continue }
    const hit = hay.includes(terms[i]) ? 1 : 0
    matched[i] = hit
    if (hit) score += termWeights[i]
  }
  return score
}

export function relevanceScore(node: AccessibilityNode, query: QueryTerms | null | undefined): number {
  if (!query || (!query.phrases.length && !query.terms.length)) return 0
  const hay = buildHaystack(node)
  if (!hay) return 0
  let score = 0
  for (const phrase of query.phrases) {
    if (hay.includes(phrase)) score += 12 + Math.min(8, phrase.length)
  }
  for (const term of query.terms) {
    if (hay.includes(term)) score += term.length >= 3 ? 3 : 1.5
  }
  return score
}

function regionMentioned(lower: string, region: 'sidebar' | 'nav' | 'footer'): boolean {
  if (region === 'sidebar') return sidebarPattern.test(lower)
  if (region === 'nav') return navPattern.test(lower)
  return footerPattern.test(lower)
}

const normalizeRegion = (node: AccessibilityNode | null | undefined): string => node?.region || 'main'
function regionOrder(region: string): number {
  switch (region) {
    case 'modal': return 0
    case 'drawer': return 1
    case 'main': return 2
    case 'nav': return 3
    case 'sidebar': return 4
    case 'footer': return 5
    default: return 9
  }
}

function textHash(value: unknown): number {
  let h = 2166136261
  const text = typeof value === 'string' ? value : String(value || '')
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

const encodeField = (v: string | undefined | null): string => v == null ? 'n' : 's' + v.length + ':' + v

// Stable injective page-state fingerprint excluding ephemeral per-snapshot ref prefixes.
export function frameSignature(frame: PageFrame | null | undefined): string {
  if (!frame) return ''
  let out = encodeField(frame.url) + '|' + encodeField(frame.title) + '|' + (frame.hasModal ? '1' : '0') + '|' + textHash(frame.text)
  const nodes = frame.nodes
  if (nodes?.length) {
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      const region = n.region || 'main'
      const checked = n.checked == null ? 'n' : n.checked ? 't' : 'f'
      out += '|' + encodeField(region) + encodeField(n.role) + encodeField(n.name) + encodeField(n.href) + encodeField(n.value) + checked
    }
  }
  return out
}

function inferListGroup(nodes: readonly AccessibilityNode[], foldThreshold: number): string[] {
  // Nodes from browser-page.ts already carry listKey; if mock/synthetic nodes omit listKey,
  // group consecutive same-(region, role) runs of length >= foldThreshold automatically.
  const keys = new Array<string>(nodes.length)
  let i = 0, synth = 0
  while (i < nodes.length) {
    if (nodes[i].listKey) { keys[i] = nodes[i].listKey!; i++; continue }
    const region = normalizeRegion(nodes[i])
    const role = nodes[i].role || ''
    let j = i + 1
    while (j < nodes.length && !nodes[j].listKey && normalizeRegion(nodes[j]) === region && (nodes[j].role || '') === role) j++
    const key = (j - i) >= foldThreshold ? 'S' + (synth++) : ''
    for (let k = i; k < j; k++) keys[k] = key
    i = j
  }
  return keys
}

// Region-aware, query-guided accessibilityTree compression:
// 1. Groups nodes by semantic region ([modal], [drawer], [main], [nav], [sidebar], [footer]).
// 2. Folds long homogeneous lists (>= listFoldThreshold), preserving top-K keyword-matching
//    items plus head/tail context and an explicit folded-count summary line.
// 3. Elevates open modal/drawer controls and caps total candidate controls so JEV stays
//    within 1-2 inference batches.
export function compressAccessibilityTree(frame: PageFrame | null | undefined, {
  goal = '',
  doneWhen = '',
  constraints = [],
  target = '',
  limits = defaults,
}: CompressOptions = {}): CompressedTree {
  const rawNodes = Array.isArray(frame?.nodes) ? frame.nodes : []
  const queryParts: string[] = []
  if (target) queryParts.push(target)
  if (goal) queryParts.push(goal)
  if (doneWhen) queryParts.push(doneWhen)
  if (Array.isArray(constraints)) {
    for (const c of constraints) if (c) queryParts.push(c)
  }
  const queryText = queryParts.join(' ')
  const queryLower = queryText.toLowerCase()
  const query = extractQueryTerms(queryText)
  const hasQuery = query.phrases.length > 0 || query.terms.length > 0
  const phraseWeights = hasQuery ? query.phrases.map(p => 12 + Math.min(8, p.length)) : []
  let orderedTerms = query.terms
  let termWeights: number[] = []
  let termPrefixes: number[] = []
  let termMatched = new Uint8Array(0)
  if (hasQuery && query.terms.length) {
    // Sort shorter terms first so any term whose 2-char prefix missed can be skipped without calling includes().
    orderedTerms = [...query.terms].sort((a, b) => a.length - b.length)
    termWeights = new Array<number>(orderedTerms.length)
    termPrefixes = new Array<number>(orderedTerms.length)
    const twoCharIndex = new Map<string, number>()
    for (let i = 0; i < orderedTerms.length; i++) {
      const t = orderedTerms[i]
      termWeights[i] = t.length >= 3 ? 3 : 1.5
      if (t.length === 2) {
        twoCharIndex.set(t, i)
        termPrefixes[i] = -1
      } else {
        const prefixIdx = twoCharIndex.get(t.slice(0, 2))
        termPrefixes[i] = prefixIdx ?? -1
      }
    }
    termMatched = new Uint8Array(orderedTerms.length)
  }
  const foldThreshold = limits.listFoldThreshold ?? defaults.listFoldThreshold
  const listKeys = inferListGroup(rawNodes, foldThreshold)

  // Single pass: detect modal, cache per-node relevanceScore, and group list members.
  let hasModal = Boolean(frame?.hasModal)
  const nodeScores = new Array<number>(rawNodes.length)
  const nodeRegions = new Array<string>(rawNodes.length)
  const nodeGroupKeys = new Array<string>(rawNodes.length)
  const groupMembers = new Map<string, GroupMember[]>()
  for (let i = 0; i < rawNodes.length; i++) {
    const node = rawNodes[i]
    const region = normalizeRegion(node)
    nodeRegions[i] = region
    if (!hasModal && region === 'modal') hasModal = true
    if (!node?.ref) { nodeScores[i] = 0; nodeGroupKeys[i] = ''; continue }
    const score = hasQuery
      ? scoreWithWeights(node, query.phrases, phraseWeights, orderedTerms, termWeights, termPrefixes, termMatched)
      : 0
    nodeScores[i] = score
    const listKey = listKeys[i]
    if (!listKey) { nodeGroupKeys[i] = ''; continue }
    const gKey = region + '|' + listKey + '|' + (node.role || '')
    nodeGroupKeys[i] = gKey
    let list = groupMembers.get(gKey)
    if (!list) { list = []; groupMembers.set(gKey, list) }
    list.push({ index: i, score })
  }

  const keptIndices = new Set<number>()
  const foldedSummaries: FoldedSummary[] = []
  const keepRelevant = limits.listKeepRelevant ?? defaults.listKeepRelevant
  const keepHead = limits.listKeepHead ?? defaults.listKeepHead
  const keepTail = limits.listKeepTail ?? defaults.listKeepTail

  const foldedGroups = new Set<string>()
  for (const [gKey, members] of groupMembers) {
    if (members.length < foldThreshold) continue
    foldedGroups.add(gKey)
    const region = gKey.slice(0, gKey.indexOf('|'))
    const chosen = new Set<number>()
    const headEnd = Math.min(keepHead, members.length)
    for (let k = 0; k < headEnd; k++) chosen.add(members[k].index)
    for (let k = Math.max(0, members.length - keepTail); k < members.length; k++) chosen.add(members[k].index)
    if (hasQuery && keepRelevant > 0) {
      const matched: GroupMember[] = []
      for (let k = 0; k < members.length; k++) if (members[k].score > 0) matched.push(members[k])
      if (matched.length > 1) matched.sort((a, b) => b.score - a.score || a.index - b.index)
      const relEnd = Math.min(keepRelevant, matched.length)
      for (let k = 0; k < relEnd; k++) chosen.add(matched[k].index)
    }
    for (const idx of chosen) keptIndices.add(idx)
    const hiddenCount = members.length - chosen.size
    if (hiddenCount > 0) {
      foldedSummaries.push({
        region,
        afterIndex: members[Math.max(0, headEnd - 1)].index,
        hiddenCount,
        totalCount: members.length,
        summary: '... (' + hiddenCount + ' more items in [' + region + '])',
      })
    }
  }

  // Build scored entries for all non-folded + preserved list nodes using cached scores.
  const hasFoldedGroups = foldedGroups.size > 0
  const sidebarExplicit = regionMentioned(queryLower, 'sidebar')
  const navExplicit = regionMentioned(queryLower, 'nav')
  const entries: ScoredEntry[] = []
  for (let i = 0; i < rawNodes.length; i++) {
    const node = rawNodes[i]
    if (!node?.ref) continue
    const gKey = nodeGroupKeys[i]
    if (hasFoldedGroups && gKey && foldedGroups.has(gKey) && !keptIndices.has(i)) continue
    const region = nodeRegions[i]
    let score = nodeScores[i]
    // Elevate open modal/drawer controls; de-prioritize background regions while modal is open.
    if (hasModal) {
      if (region === 'modal' || region === 'drawer') score += 20
      else if (region === 'sidebar' && !sidebarExplicit) score -= 8
      else if (region === 'nav' && !navExplicit) score -= 4
    } else {
      if (region === 'sidebar' && !sidebarExplicit && score === 0) score -= 3
      if (region === 'footer' && score === 0) score -= 4
    }
    if (node.editable || node.selectable) score += 4
    entries.push({ index: i, node: { ...node, region }, region, score })
  }

  // Cap to maxCompressedControls so JEV stays within 1-2 batches.
  const maxControls = limits.maxCompressedControls ?? defaults.maxCompressedControls
  let selected = entries
  let droppedExtra = 0
  if (entries.length > maxControls) {
    entries.sort((a, b) =>
      b.score - a.score ||
      regionOrder(a.region) - regionOrder(b.region) ||
      a.index - b.index,
    )
    droppedExtra = entries.length - maxControls
    selected = entries.slice(0, maxControls)
  }

  // Order regions: open [modal]/[drawer] first, then [main], [nav], [sidebar], [footer].
  selected.sort((a, b) => regionOrder(a.region) - regionOrder(b.region) || a.index - b.index)

  const lines: string[] = []
  const headings = Array.isArray(frame?.headings) ? frame.headings : []
  if (headings.length) {
    lines.push('Headings/Status: ' + headings.slice(0, 8).map(h => '[' + (h.region || 'main') + '] ' + clean(h.text, 80)).join(' | '))
  }
  const hasSummaries = foldedSummaries.length > 0
  const summariesByRegion = new Map<string, FoldedSummary[]>()
  const emittedFolded = hasSummaries ? new Set<FoldedSummary>() : null
  if (hasSummaries) {
    for (const f of foldedSummaries) {
      let bucket = summariesByRegion.get(f.region)
      if (!bucket) { bucket = []; summariesByRegion.set(f.region, bucket) }
      bucket.push(f)
    }
  }
  let currentRegion = ''
  let currentSummaries: FoldedSummary[] | undefined
  for (const entry of selected) {
    if (entry.region !== currentRegion) {
      currentRegion = entry.region
      lines.push('[' + currentRegion + ']')
      currentSummaries = hasSummaries ? summariesByRegion.get(currentRegion) : undefined
    }
    const n = entry.node
    let line = '  ' + (n.role || 'control') + ' "' + clean(n.name, 70) + '"'
    if (n.editable && n.value) line += ' value="' + clean(n.value, 36) + '"'
    if (n.checkable) line += n.checked ? ' (checked)' : ' (unchecked)'
    if (n.selectable && Array.isArray(n.options) && n.options.length) {
      line += ' [' + n.options.slice(0, 5).join('|') + ']'
    }
    lines.push(line + ' [ref=' + n.ref + ']')
    if (currentSummaries && emittedFolded) {
      for (const f of currentSummaries) {
        if (!emittedFolded.has(f) && entry.index >= f.afterIndex) {
          emittedFolded.add(f)
          lines.push('  ' + f.summary)
        }
      }
    }
  }
  if (emittedFolded) {
    for (const f of foldedSummaries) {
      if (!emittedFolded.has(f)) lines.push('[' + f.region + '] ' + f.summary)
    }
  }
  if (droppedExtra > 0) lines.push('... (' + droppedExtra + ' lower-priority controls omitted)')

  return {
    nodes: selected.map(e => e.node),
    hasModal,
    foldedSummaries,
    compressedTree: lines.join('\n'),
    stats: {
      before: rawNodes.length,
      after: selected.length,
      foldedCount: foldedSummaries.reduce((sum, f) => sum + f.hiddenCount, 0) + droppedExtra,
    },
  }
}

function collectFrameState(frame: PageFrame, includeValues: boolean): { counts: Map<string, number>; values: Map<string, string> | null } {
  const counts = new Map<string, number>()
  const values = includeValues ? new Map<string, string>() : null
  const nodes = frame.nodes
  if (!nodes) return { counts, values }
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    const r = normalizeRegion(n)
    counts.set(r, (counts.get(r) || 0) + 1)
    if (values) {
      values.set(r + '|' + (n.role || '') + '|' + clean(n.name, 50), String(n.value ?? '') + '|' + String(Boolean(n.checked)))
    }
  }
  return { counts, values }
}

// Compute a concise objective delta between two snapshots for micro-loop feedback.
export function computePageDiff(prevFrame: PageFrame | null | undefined, nextFrame: PageFrame | null | undefined): string {
  if (!prevFrame || !nextFrame) return 'Initial page state.'
  if (prevFrame === nextFrame) return 'No visible page change'
  const parts: string[] = []
  if (prevFrame.url !== nextFrame.url) {
    parts.push('URL changed: ' + clean(prevFrame.url, 80) + ' -> ' + clean(nextFrame.url, 80))
  }
  if (prevFrame.title !== nextFrame.title) {
    parts.push('Title changed: "' + clean(prevFrame.title, 60) + '"')
  }
  const prevModal = Boolean(prevFrame.hasModal) || Boolean(prevFrame.nodes?.some(n => n.region === 'modal' || n.region === 'drawer'))
  const nextModal = Boolean(nextFrame.hasModal) || Boolean(nextFrame.nodes?.some(n => n.region === 'modal' || n.region === 'drawer'))
  if (!prevModal && nextModal) parts.push('Modal/drawer opened')
  else if (prevModal && !nextModal) parts.push('Modal/drawer closed')

  const compareValues = Boolean(prevFrame.nodes?.length && nextFrame.nodes?.length)
  const prevState = collectFrameState(prevFrame, compareValues)
  const nextState = collectFrameState(nextFrame, compareValues)
  const deltas: string[] = []
  for (const [r, prev] of prevState.counts) {
    const diff = (nextState.counts.get(r) || 0) - prev
    if (diff !== 0) deltas.push((diff > 0 ? '+' : '') + diff + ' nodes in [' + r + ']')
  }
  for (const [r, next] of nextState.counts) {
    if (!prevState.counts.has(r) && next !== 0) deltas.push('+' + next + ' nodes in [' + r + ']')
  }
  if (deltas.length) parts.push(deltas.join(', '))

  if (nextFrame.headings?.length) {
    const prevHeads = new Set<string>()
    if (prevFrame.headings) {
      for (const h of prevFrame.headings) prevHeads.add(clean(h.text, 80))
    }
    const addedHeads: string[] = []
    for (const h of nextFrame.headings) {
      const t = clean(h.text, 80)
      if (t && !prevHeads.has(t)) addedHeads.push(t)
    }
    if (addedHeads.length) parts.push('New headings: ' + addedHeads.slice(0, 3).map(t => '"' + t + '"').join(', '))
  }

  // Detect in-place form/checkbox state changes even when node count is unchanged.
  if (prevState.values && nextState.values) {
    let valueChanges = 0
    for (const [key, val] of nextState.values) {
      if (prevState.values.has(key) && prevState.values.get(key) !== val) valueChanges++
    }
    if (valueChanges > 0) parts.push(valueChanges + ' field value(s) updated')
  }

  if (!parts.length && prevFrame.text !== nextFrame.text) {
    parts.push('Page text updated')
  }
  return parts.length ? parts.join('; ') : 'No visible page change'
}
