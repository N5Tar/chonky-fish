import { createHash } from 'node:crypto'

export interface DirectConversation {
  type: 'direct'
  id: string
}

export interface GroupConversation {
  type: 'group'
  id: string
}

export interface ChannelConversation {
  type: 'channel'
  id: string
  guildId: string
}

export type DirectOrGroupConversation = DirectConversation | GroupConversation
export type Conversation = DirectOrGroupConversation | ChannelConversation

export interface JsonStorage {
  readJson(file: string, missing: unknown): Promise<unknown>
  writeJson(file: string, data: unknown): Promise<void>
}

export type SerialQueue = <T>(fn: () => Promise<T>, shutdown?: boolean) => Promise<T>

const PUBLIC_ERROR_RE = /^(?:SOCIAL|INBOX)_[A-Z_]+$/
const DIRECT_GROUP_KEYS = ['type', 'id'] as const
const CHANNEL_KEYS = ['type', 'id', 'guildId'] as const

export class SocialError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.name = 'SocialError'
    this.code = code
  }
}

export function fail(code: string): never {
  throw new SocialError(code)
}

export function isArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

export function plain(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function text(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && value.trim().length > 0
}

export function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function keys(value: unknown, allowed: readonly string[]): asserts value is Record<string, unknown> {
  if (!plain(value)) fail('SOCIAL_INVALID_INPUT')
  for (const key in value) {
    if (Object.hasOwn(value, key) && !allowed.includes(key)) fail('SOCIAL_INVALID_INPUT')
  }
}

export function conversation(value: unknown): Conversation {
  if (!plain(value) || !text(value.id)) fail('SOCIAL_INVALID_TARGET')
  if (value.type === 'channel') {
    keys(value, CHANNEL_KEYS)
    if (!text(value.guildId)) fail('SOCIAL_INVALID_TARGET')
    return { type: 'channel', id: value.id, guildId: value.guildId }
  }
  if (value.type !== 'direct' && value.type !== 'group') fail('SOCIAL_INVALID_TARGET')
  keys(value, DIRECT_GROUP_KEYS)
  return { type: value.type, id: value.id }
}

export function sessionKey(platform: string, connectionId: string, target: unknown): string {
  const ref = conversation(target)
  return JSON.stringify([platform, connectionId, ref.type, ref.type === 'channel' ? ref.guildId : '', ref.id])
}

export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value))
}

export function serial(maxPending = 128): SerialQueue {
  let chain: Promise<unknown> = Promise.resolve()
  let pending = 0
  return <T>(fn: () => Promise<T>, shutdown = false): Promise<T> => {
    if (!shutdown && pending >= maxPending) return Promise.reject(new SocialError('SOCIAL_QUEUE_FULL'))
    pending++
    const next = chain.then(fn).finally(() => { pending-- })
    chain = next.catch(() => {})
    return next
  }
}

export function getErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return undefined
}

export function publicError(error: unknown): string {
  const code = getErrorCode(error)
  return code !== undefined && PUBLIC_ERROR_RE.test(code) ? code : 'SOCIAL_OPERATION_FAILED'
}
