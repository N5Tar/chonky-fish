import { driverOf } from '../../../work/algorithms/provider-settings.ts'
import { AGENT_AVATAR_IDS, isFixedAgentAvatarId } from '../../../work/algorithms/agent-avatars.ts'

export { AGENT_AVATAR_IDS }

export type AgentAvatarId = 'starfish' | 'headphones' | 'whale' | 'shell' | 'shark' | 'puffer'
export type AgentRole = 'ui' | 'coding' | 'review' | 'research' | 'test' | 'ops'
export type AgentCharacterSource = 'avatar' | 'role' | 'model' | 'provider' | 'fallback'

export interface AgentPersona {
  readonly character: AgentAvatarId
  readonly source: AgentCharacterSource
  readonly role: AgentRole | null
  readonly variant: number
  readonly provider: string
  readonly driver: string
  readonly model: string
  readonly status: string
}

export interface AgentPersonaInput {
  readonly id?: string
  readonly name?: string
  readonly title?: string
  readonly summary?: string
  readonly provider?: string
  readonly status?: string
  readonly model?: string
  readonly agentInstanceId?: string
  readonly agentModel?: string
  readonly agentRole?: string
  readonly roleId?: string
  readonly agentAvatar?: string
  readonly agentHistory?: boolean
}

export interface AgentPersonaOptions {
  readonly fallbackProvider?: string
  readonly resolved?: AgentPersonaInput | null
}

export interface AgentGroupMember {
  readonly index: number
  readonly status: string
  readonly persona: AgentPersona
}

export interface AgentGroupRoster {
  readonly lead: AgentPersona
  readonly members: AgentGroupMember[]
  readonly stack: AgentGroupMember[]
  readonly overflow: number
  readonly sameCharacter: boolean
}

export interface AgentGroupRosterOptions {
  readonly fallbackProvider?: string
  readonly maxAvatars?: number
}

// Dedicated frozen list decoupled from AGENT_AVATAR_IDS so reordering or
// expanding the general avatar pool never drifts existing thread bindings.
const THREAD_AVATAR_POOL: readonly AgentAvatarId[] = Object.freeze([
  'starfish',
  'headphones',
  'whale',
  'shell',
  'shark',
  'puffer',
])

const ROLE_CANONICAL: Readonly<Record<string, AgentRole>> = Object.freeze({
  ui: 'ui',
  coding: 'coding',
  review: 'review',
  research: 'research',
  fast: 'research',
  test: 'test',
  ops: 'ops',
})

const ROLE_TO_CHARACTER: Readonly<Record<AgentRole, AgentAvatarId>> = Object.freeze({
  ui: 'starfish',
  coding: 'headphones',
  review: 'shark',
  research: 'whale',
  test: 'puffer',
  ops: 'shell',
})

const ROLE_VARIANT: Readonly<Record<AgentRole, number>> = Object.freeze({
  coding: 0,
  ui: 1,
  review: 2,
  research: 1,
  test: 3,
  ops: 2,
})

const DRIVER_TO_CHARACTER: Readonly<Record<string, AgentAvatarId>> = Object.freeze({
  agy: 'starfish',
  gemini: 'starfish',
  codex: 'headphones',
  openai: 'headphones',
  dsh: 'whale',
  deepseek: 'whale',
  claude: 'shell',
  anthropic: 'shell',
  grok: 'shark',
  xai: 'shark',
  cursor: 'puffer',
})

const MODEL_RULES: readonly Readonly<{ id: AgentAvatarId; pattern: RegExp }>[] = Object.freeze([
  Object.freeze({ id: 'shell', pattern: /(?:^|[^a-z0-9])(claude|sonnet|opus|haiku|anthropic)(?:$|[^a-z])/i }),
  Object.freeze({ id: 'starfish', pattern: /(?:^|[^a-z0-9])(gemini|gemma|antigravity|agy|neon|carbon|helium|hydrogen|orchestrator)(?:$|[^a-z])/i }),
  Object.freeze({ id: 'whale', pattern: /(?:^|[^a-z0-9])(deepseek|dsh)(?:$|[^a-z])/i }),
  Object.freeze({ id: 'shark', pattern: /(?:^|[^a-z0-9])(grok|xai)(?:$|[^a-z])/i }),
  Object.freeze({ id: 'headphones', pattern: /(?:^|[^a-z0-9])(codex|openai|gpt(?:[-_.\s]?\d+[a-z0-9]*)?|o[134](?:-(?:mini|pro|preview))?)(?:$|[^a-z0-9])/i }),
  Object.freeze({ id: 'puffer', pattern: /(?:^|[^a-z0-9])(cursor|composer)(?:$|[^a-z])/i }),
])

const clean = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const stripRoot = (name: string): string => name.replace(/^\/root\//, '') || name

function fnv1a(text: string): number {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

// Rendezvous hashing over the frozen 6-avatar set keeps the mapping stable
// regardless of array order, pool expansion, message/model changes, or reloads.
export function resolveThreadAvatar(threadId = ''): AgentAvatarId {
  const seed = clean(threadId).toLowerCase()
  if (!seed) return 'puffer'
  let bestId: AgentAvatarId = THREAD_AVATAR_POOL[0]!
  let bestScore = -1
  for (const id of THREAD_AVATAR_POOL) {
    let hash = fnv1a(id + '\0' + seed)
    hash ^= hash >>> 16
    hash = Math.imul(hash, 0x7feb352d) >>> 0
    hash ^= hash >>> 15
    hash = Math.imul(hash, 0x846ca68b) >>> 0
    hash ^= hash >>> 16
    const score = hash >>> 0
    if (score > bestScore || (score === bestScore && id < bestId)) {
      bestScore = score
      bestId = id
    }
  }
  return bestId
}

function canonicalRole(raw: unknown): AgentRole | null {
  const value = clean(raw).toLowerCase()
  return Object.hasOwn(ROLE_CANONICAL, value) ? ROLE_CANONICAL[value]! : null
}

function rootRole(raw: unknown): AgentRole | null {
  const value = clean(raw)
  if (!value.startsWith('/root/')) return null
  const segment = value.slice(6).split(/[/?#\s]/, 1)[0]
  return canonicalRole(segment)
}

function matchModelFamily(text: unknown): AgentAvatarId | '' {
  const value = clean(text)
  if (!value) return ''
  for (const rule of MODEL_RULES) {
    if (rule.pattern.test(value)) return rule.id
  }
  return ''
}

function matchProviderFamily(provider: unknown): AgentAvatarId | '' {
  const value = clean(provider)
  if (!value) return ''
  const driver = clean(driverOf(value)).toLowerCase()
  if (Object.hasOwn(DRIVER_TO_CHARACTER, driver)) return DRIVER_TO_CHARACTER[driver]!
  return matchModelFamily(value)
}

export function resolveAgentRole({
  roleId = '',
  name = '',
  title = '',
  summary = '',
}: {
  readonly roleId?: string
  readonly name?: string
  readonly title?: string
  readonly summary?: string
} = {}): AgentRole | null {
  return canonicalRole(roleId) || rootRole(name) || rootRole(title) || rootRole(summary) || null
}

export function resolveAgentCharacter({
  role = '',
  model = '',
  instanceId = '',
  provider = '',
  fallbackProvider = '',
}: {
  readonly role?: string | null
  readonly model?: string
  readonly instanceId?: string
  readonly provider?: string
  readonly fallbackProvider?: string
} = {}): { readonly character: AgentAvatarId; readonly source: Exclude<AgentCharacterSource, 'avatar'> } {
  const knownRole = canonicalRole(role)
  if (knownRole) return { character: ROLE_TO_CHARACTER[knownRole], source: 'role' }

  const byModel = matchModelFamily(model)
  if (byModel) return { character: byModel, source: 'model' }

  for (const candidate of [instanceId, provider, fallbackProvider]) {
    const byProvider = matchProviderFamily(candidate)
    if (byProvider) return { character: byProvider, source: 'provider' }
  }

  return { character: 'puffer', source: 'fallback' }
}

export function normalizeAgentAvatarId(value: unknown): AgentAvatarId | '' {
  const id = clean(value).toLowerCase()
  return isFixedAgentAvatarId(id) ? (id as AgentAvatarId) : ''
}

export function resolveAgentPersona(
  item: AgentPersonaInput = {},
  { fallbackProvider = '', resolved = null }: AgentPersonaOptions = {},
): AgentPersona {
  const hasResolved = resolved != null && typeof resolved === 'object'
  const instanceId = clean((hasResolved ? resolved.agentInstanceId : undefined) || item?.agentInstanceId)
  const itemProvider = clean((hasResolved ? resolved.provider : undefined) || item?.provider)
  const fallback = clean(fallbackProvider)
  const provider = instanceId || itemProvider || fallback
  const model = clean(
    (hasResolved ? resolved.agentModel || resolved.model : undefined) || item?.agentModel || item?.model,
  )
  const roleId = clean(
    (hasResolved ? resolved.agentRole || resolved.roleId : undefined) || item?.agentRole || item?.roleId,
  )
  const resolvedName = hasResolved ? clean(resolved.name) : ''
  const itemPrimary = clean(item?.name) || clean(item?.agentHistory ? item?.summary : item?.title)
  const rawName = hasResolved
    ? (resolvedName || clean(resolved.title) || (!item?.agentHistory ? itemPrimary : ''))
    : (itemPrimary || clean(item?.title) || clean(item?.summary))
  const displayName = stripRoot(rawName)
  const role = hasResolved
    ? resolveAgentRole({ roleId, name: resolvedName, title: resolved.title })
    : resolveAgentRole({ roleId, name: itemPrimary, title: item?.title, summary: item?.summary })
  const explicitAvatar = normalizeAgentAvatarId(hasResolved ? resolved.agentAvatar : undefined) ||
    normalizeAgentAvatarId(item?.agentAvatar)
  const { character, source } = explicitAvatar
    ? { character: explicitAvatar, source: 'avatar' as const }
    : resolveAgentCharacter({
      role,
      model,
      instanceId,
      provider: itemProvider,
      fallbackProvider: fallback,
    })
  const seed = (role || displayName || clean((hasResolved ? resolved.id : undefined) || item?.id) || character).toLowerCase()
  const variant = role ? ROLE_VARIANT[role] : fnv1a(seed) % 4
  return {
    character,
    source,
    role,
    variant,
    provider,
    driver: clean(driverOf(provider)).toLowerCase(),
    model,
    status: clean((hasResolved ? resolved.status : undefined) || item?.status),
  }
}

const statusPriority = (status: string): number =>
  status === 'running' ? 0 : status === 'failed' ? 1 : status === 'completed' ? 2 : 3

export function resolveAgentGroupRoster(
  agents: readonly AgentPersonaInput[] = [],
  { fallbackProvider = '', maxAvatars = 3 }: AgentGroupRosterOptions = {},
): AgentGroupRoster {
  const members: AgentGroupMember[] = agents.map((agent, index) => ({
    index,
    status: clean(agent?.status),
    persona: resolveAgentPersona(agent, { fallbackProvider }),
  }))
  const sorted = [...members].sort((a, b) => statusPriority(a.status) - statusPriority(b.status) || a.index - b.index)
  const stack: AgentGroupMember[] = []
  const seenKeys = new Set<number>()
  const seenChars = new Set<AgentAvatarId>()
  const seenRoles = new Set<string>()
  const push = (member: AgentGroupMember): void => {
    stack.push(member)
    seenKeys.add(member.index)
    seenChars.add(member.persona.character)
    seenRoles.add(member.persona.role || 'v:' + member.persona.variant)
  }
  for (const member of sorted) {
    if (stack.length >= maxAvatars) break
    if (!seenChars.has(member.persona.character)) push(member)
  }
  for (const member of sorted) {
    if (stack.length >= maxAvatars) break
    const roleTag = member.persona.role || 'v:' + member.persona.variant
    if (!seenKeys.has(member.index) && !seenRoles.has(roleTag)) push(member)
  }
  for (const member of sorted) {
    if (stack.length >= maxAvatars) break
    if (!seenKeys.has(member.index)) push(member)
  }
  const uniqueCharacters = new Set(members.map(member => member.persona.character))
  const lead = sorted[0]?.persona ?? resolveAgentPersona({}, { fallbackProvider })
  return {
    lead,
    members,
    stack,
    overflow: Math.max(0, members.length - stack.length),
    sameCharacter: members.length > 1 && uniqueCharacters.size === 1,
  }
}
