import { fail, isArray, isNonNegativeSafeInt, isPositiveSafeInt, keys, plain, serial, text, type DirectOrGroupConversation, type JsonStorage } from './core.ts'

const EMPTY: Readonly<DingTalkRouteState> = { version: 1, routes: [] }
const LIMIT = 1024
const PER_CONNECTION = 256
const INVALID = 'SOCIAL_DINGTALK_ROUTES_INVALID'
const STATE_KEYS = ['version', 'routes'] as const
const ROUTE_KEYS = ['conversation', 'url', 'expires', 'staffId', 'updatedAt'] as const
const STORED_ROUTE_KEYS = ['binding', 'conversation', 'url', 'expires', 'staffId', 'updatedAt'] as const
const BINDING_KEYS = ['connectionId', 'clientId', 'robotCode'] as const
const TARGET_KEYS = ['type', 'id'] as const

export interface DingTalkRouteBinding {
  connectionId: string
  clientId: string
  robotCode: string
}

export interface DingTalkRouteConfig {
  readonly id?: unknown
  readonly clientId?: unknown
  readonly robotCode?: unknown
}

export interface DingTalkRoute {
  conversation: DirectOrGroupConversation
  url: string
  expires: number
  staffId?: string
  updatedAt?: number
}

interface StoredDingTalkRoute extends DingTalkRoute {
  binding: DingTalkRouteBinding
}

interface DingTalkRouteState {
  version: 1
  routes: StoredDingTalkRoute[]
}

export interface DingTalkRouteStore {
  load(config: DingTalkRouteConfig): Promise<DingTalkRoute[]>
  remember(config: DingTalkRouteConfig, input: unknown): Promise<void>
}

// These URLs are credentials. This module must never project them into public state.
export function validateDingTalkWebhook(value: unknown): string {
  try {
    if (!text(value, 4096)) fail(INVALID)
    const url = new URL(value)
    if (
      url.protocol !== 'https:'
      || url.hostname !== 'oapi.dingtalk.com'
      || url.port
      || url.username
      || url.password
      || url.hash
      || url.pathname !== '/robot/sendBySession'
      || url.searchParams.size !== 1
      || !text(url.searchParams.get('session'), 2048)
    ) {
      fail(INVALID)
    }
    return url.href
  } catch { fail(INVALID) }
}

function binding(config: unknown): DingTalkRouteBinding {
  if (!plain(config) || !text(config.id, 80) || !text(config.clientId, 256) || !text(config.robotCode, 256)) {
    fail(INVALID)
  }
  return { connectionId: config.id, clientId: config.clientId, robotCode: config.robotCode }
}

function sameBinding(a: DingTalkRouteBinding, b: DingTalkRouteBinding): boolean {
  return a.connectionId === b.connectionId && a.clientId === b.clientId && a.robotCode === b.robotCode
}

function sameTarget(a: DirectOrGroupConversation, b: DirectOrGroupConversation): boolean {
  return a.type === b.type && a.id === b.id
}

export function validateDingTalkRoute(value: unknown): DingTalkRoute {
  try {
    keys(value, ROUTE_KEYS)
    const conv = value.conversation
    keys(conv, TARGET_KEYS)
    if ((conv.type !== 'direct' && conv.type !== 'group') || !text(conv.id, 256) || !isPositiveSafeInt(value.expires)) {
      fail(INVALID)
    }
    if (value.staffId !== undefined && (conv.type !== 'direct' || !text(value.staffId, 256))) fail(INVALID)
    if (value.updatedAt !== undefined && !isNonNegativeSafeInt(value.updatedAt)) fail(INVALID)
    return {
      conversation: { type: conv.type, id: conv.id },
      url: validateDingTalkWebhook(value.url),
      expires: value.expires,
      ...(typeof value.staffId === 'string' ? { staffId: value.staffId } : {}),
      ...(typeof value.updatedAt === 'number' ? { updatedAt: value.updatedAt } : {}),
    }
  } catch { fail(INVALID) }
}

export function retainDingTalkRoute(route: DingTalkRoute, at: number): boolean {
  return route.expires > at || (route.conversation.type === 'direct' && (route.staffId !== undefined || route.updatedAt !== undefined))
}

export function mergeDingTalkRoutes(previous: DingTalkRoute | undefined, next: DingTalkRoute): DingTalkRoute {
  if (!previous) return next
  const newer = (next.updatedAt ?? 0) >= (previous.updatedAt ?? 0) ? next : previous
  const older = newer === next ? previous : next
  const chosen = next.expires >= previous.expires ? next : previous
  const staffId = newer.staffId ?? older.staffId
  const updatedAt = newer.updatedAt ?? older.updatedAt
  return {
    conversation: next.conversation,
    url: chosen.url,
    expires: chosen.expires,
    ...(staffId !== undefined ? { staffId } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
}

function validate(value: unknown): DingTalkRouteState {
  try {
    keys(value, STATE_KEYS)
    if (value.version !== 1 || !isArray(value.routes) || value.routes.length > LIMIT) fail(INVALID)
    const counts = new Map<string, number>()
    const seen = new Set<string>()
    const routes: StoredDingTalkRoute[] = value.routes.map(row => {
      keys(row, STORED_ROUTE_KEYS)
      const rawBinding = row.binding
      keys(rawBinding, BINDING_KEYS)
      const owner = binding({ id: rawBinding.connectionId, clientId: rawBinding.clientId, robotCode: rawBinding.robotCode })
      const { binding: _binding, ...input } = row
      const route = validateDingTalkRoute(input)
      const unique = JSON.stringify([owner.connectionId, owner.clientId, owner.robotCode, route.conversation.type, route.conversation.id])
      const prevCount = counts.get(owner.connectionId) ?? 0
      if (seen.has(unique) || prevCount >= PER_CONNECTION) fail(INVALID)
      seen.add(unique)
      counts.set(owner.connectionId, prevCount + 1)
      return { binding: owner, ...route }
    })
    return { version: 1, routes }
  } catch { fail(INVALID) }
}

export function createDingTalkRouteStore(
  file: string,
  { now = Date.now, storage }: { now?: () => number; storage: JsonStorage },
): DingTalkRouteStore {
  const run = serial()
  async function read(): Promise<DingTalkRouteState> {
    try { return validate(await storage.readJson(file, EMPTY)) } catch { fail(INVALID) }
  }
  async function save(value: DingTalkRouteState): Promise<void> {
    try { await storage.writeJson(file, value) } catch { fail('SOCIAL_DINGTALK_ROUTES_WRITE_FAILED') }
  }
  return {
    load: (config: DingTalkRouteConfig) => run(async () => {
      const owner = binding(config)
      const stored = await read()
      const at = now()
      const routes: StoredDingTalkRoute[] = []
      const owned: DingTalkRoute[] = []
      for (const row of stored.routes) {
        if (!retainDingTalkRoute(row, at)) continue
        routes.push(row)
        if (sameBinding(row.binding, owner)) {
          const { binding: _binding, ...route } = row
          owned.push(structuredClone(route))
        }
      }
      if (routes.length !== stored.routes.length) await save({ version: 1, routes })
      return owned
    }),
    remember: (config: DingTalkRouteConfig, input: unknown) => run(async () => {
      const owner = binding(config)
      const route = validateDingTalkRoute(input)
      const stored = await read() // A malformed file must never be overwritten, even for an expired input.
      const at = now()
      const keepNew = retainDingTalkRoute(route, at)
      const routes: StoredDingTalkRoute[] = []
      let previous: StoredDingTalkRoute | undefined
      for (const row of stored.routes) {
        if (!retainDingTalkRoute(row, at)) continue
        if (keepNew && sameBinding(row.binding, owner) && sameTarget(row.conversation, route.conversation)) {
          previous = row
          continue
        }
        routes.push(row)
      }
      if (keepNew) {
        routes.push({ binding: owner, ...mergeDingTalkRoutes(previous, route) })
        let count = 0
        for (const row of routes) if (row.binding.connectionId === owner.connectionId) count++
        if (count > PER_CONNECTION) {
          let drop = count - PER_CONNECTION
          let write = 0
          for (let readIdx = 0; readIdx < routes.length; readIdx++) {
            const row = routes[readIdx]
            if (drop > 0 && row.binding.connectionId === owner.connectionId) {
              drop--
              continue
            }
            routes[write++] = row
          }
          routes.length = write
        }
        if (routes.length > LIMIT) routes.splice(0, routes.length - LIMIT)
      }
      await save({ version: 1, routes })
    }),
  }
}
