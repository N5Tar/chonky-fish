import { randomUUID } from 'node:crypto'
import { fail, isArray, plain, serial, text, type JsonStorage } from './core.ts'

export interface IdentityRecord {
  connectionId: string
  platform: string
  provider: string
  protocolUserId: string
  platformUserId?: string
  displayName?: string
  verifiedAt: string
}

export interface StoredIdentityEntry {
  identity: IdentityRecord
  identityRevision: string
  pending?: IdentityRecord
}

interface IdentityState {
  version: 1
  identities: StoredIdentityEntry[]
}

export type IdentityVerifyResult =
  | { status: 'identity_changed'; identityRevision: string }
  | ({ status: 'connected' } & StoredIdentityEntry)

export interface IdentityStore {
  list(): Promise<StoredIdentityEntry[]>
  verify(identity: unknown): Promise<IdentityVerifyResult>
  confirm(input: unknown): Promise<StoredIdentityEntry>
}

function validateIdentity(value: unknown): IdentityRecord {
  if (
    !plain(value)
    || !text(value.connectionId)
    || !text(value.platform)
    || !text(value.provider)
    || !text(value.protocolUserId)
  ) {
    fail('SOCIAL_INVALID_IDENTITY')
  }
  if (value.platformUserId !== undefined && !text(value.platformUserId)) fail('SOCIAL_INVALID_IDENTITY')
  return {
    connectionId: value.connectionId,
    platform: value.platform,
    provider: value.provider,
    protocolUserId: value.protocolUserId,
    ...(typeof value.platformUserId === 'string' ? { platformUserId: value.platformUserId } : {}),
    ...(text(value.displayName) ? { displayName: value.displayName } : {}),
    verifiedAt: new Date().toISOString(),
  }
}

function parseIdentityState(raw: unknown): IdentityState {
  if (!plain(raw) || raw.version !== 1 || !isArray(raw.identities) || raw.identities.length > 128) {
    fail('SOCIAL_IDENTITY_STORAGE_INVALID')
  }
  const ids = new Set<string>()
  const identities: StoredIdentityEntry[] = []
  for (const row of raw.identities) {
    if (!plain(row)) fail('SOCIAL_IDENTITY_STORAGE_INVALID')
    const identity = validateIdentity(row.identity)
    if (!text(row.identityRevision) || ids.has(identity.connectionId)) fail('SOCIAL_IDENTITY_STORAGE_INVALID')
    const entry: StoredIdentityEntry = {
      identity,
      identityRevision: row.identityRevision,
      ...(row.pending ? { pending: validateIdentity(row.pending) } : {}),
    }
    ids.add(identity.connectionId)
    identities.push(entry)
  }
  return { version: 1, identities }
}

export function createIdentityStore(file: string, { storage }: { storage: JsonStorage }): IdentityStore {
  const run = serial()
  async function load(): Promise<IdentityState> {
    return parseIdentityState(await storage.readJson(file, { version: 1, identities: [] }))
  }
  return {
    list: () => run(async () => structuredClone((await load()).identities)),
    verify: (identity: unknown) => run(async () => {
      const next = validateIdentity(identity)
      const state = await load()
      let row = state.identities.find(value => value.identity.connectionId === next.connectionId)
      if (!row) {
        if (state.identities.length >= 128) fail('SOCIAL_IDENTITY_CAPACITY')
        row = { identity: next, identityRevision: randomUUID() }
        state.identities.push(row)
      } else {
        const previous = row.identity
        const sameProvider = previous.provider === next.provider
          && previous.platform === next.platform
          && previous.protocolUserId === next.protocolUserId
        const sameNative = previous.platform === next.platform
          && !!previous.platformUserId
          && previous.platformUserId === next.platformUserId
        const nativeChanged = !!previous.platformUserId
          && !!next.platformUserId
          && previous.platformUserId !== next.platformUserId
        if (nativeChanged || (!sameProvider && !sameNative) || row.pending) {
          row.pending = next
          await storage.writeJson(file, state)
          return { status: 'identity_changed', identityRevision: row.identityRevision }
        }
        row.identity = next
      }
      await storage.writeJson(file, state)
      return { status: 'connected', ...structuredClone(row) }
    }),
    // Host-only operation. Confirming always rotates revision: old data is never inherited implicitly.
    confirm: (input: unknown) => run(async () => {
      if (!plain(input)) fail('SOCIAL_CONFIRMATION_STALE')
      const { connectionId, expectedProtocolUserId } = input
      const state = await load()
      const row = state.identities.find(value => value.identity.connectionId === connectionId)
      if (!row?.pending || row.pending.protocolUserId !== expectedProtocolUserId) fail('SOCIAL_CONFIRMATION_STALE')
      row.identity = row.pending
      delete row.pending
      row.identityRevision = randomUUID()
      await storage.writeJson(file, state)
      return structuredClone(row)
    }),
  }
}
