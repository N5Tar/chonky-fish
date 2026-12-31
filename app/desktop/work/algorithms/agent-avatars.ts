/**
 * Shared workbench sub-agent avatar catalog and selection algorithm.
 * Pure data and logic only; callers persist and enforce scoping.
 */
export const AGENT_AVATAR_IDS = Object.freeze([
  'starfish',
  'headphones',
  'whale',
  'shell',
  'shark',
  'puffer',
] as const)

export type AgentAvatarId = (typeof AGENT_AVATAR_IDS)[number]
export type AgentAvatarValue = AgentAvatarId | ''

const AVATAR_ID_SET: ReadonlySet<string> = new Set(AGENT_AVATAR_IDS)

/** True for one of the 6 fixed avatar IDs (excludes empty string). */
export const isFixedAgentAvatarId = (value: unknown): value is AgentAvatarId =>
  typeof value === 'string' && AVATAR_ID_SET.has(value)

/** True for '' (auto) or one of the 6 fixed avatar IDs. */
export const isValidAgentAvatarId = (value: unknown): value is AgentAvatarValue =>
  value === '' || isFixedAgentAvatarId(value)

export interface PickNextAgentAvatarOptions {
  readonly pool?: readonly string[]
  readonly random?: () => number
}

/**
 * Pick the next avatar for an auto sub-agent within one main session.
 * `recentAvatars` is ordered most-recent-first and may contain duplicates or
 * unknown/legacy values. Unused avatars are chosen uniformly at random; once
 * all avatars in the pool have been used, the least recently used one wins so
 * consecutive auto tasks stay as distinct as possible.
 */
export function pickNextAgentAvatar(
  recentAvatars: readonly unknown[] = [],
  { pool = AGENT_AVATAR_IDS, random = Math.random }: PickNextAgentAvatarOptions = {},
): string {
  const allowed = Array.isArray(pool) && pool.length ? pool : AGENT_AVATAR_IDS
  const allowedSet = allowed === AGENT_AVATAR_IDS ? AVATAR_ID_SET : new Set(allowed)
  const targetSize = allowedSet.size
  const lastSeen = new Map<string, number>()
  if (Array.isArray(recentAvatars)) {
    for (let i = 0; i < recentAvatars.length; i++) {
      const id = recentAvatars[i]
      if (typeof id === 'string' && allowedSet.has(id) && !lastSeen.has(id)) {
        lastSeen.set(id, i)
        if (lastSeen.size === targetSize) break
      }
    }
  }
  const unused = allowed.filter(id => !lastSeen.has(id))
  if (unused.length > 0) {
    const sample = Number(random())
    const index = Number.isFinite(sample)
      ? Math.min(unused.length - 1, Math.max(0, Math.floor(sample * unused.length)))
      : 0
    return unused[index]
  }
  let best = allowed[0]
  let bestRank = -1
  for (const id of allowed) {
    const rank = lastSeen.get(id) ?? -1
    if (rank > bestRank) {
      bestRank = rank
      best = id
    }
  }
  return best
}
