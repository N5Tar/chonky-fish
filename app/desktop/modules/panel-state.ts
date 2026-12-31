/** 桌面面板和首次设置共用一条写入队列。每次比较磁盘上的版本，导入完成后也能识别旧页面。 */
import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { normalizeProfileDirectory } from '../../../core/modules/persona/profile-directory.ts'
import { platform } from '../../shared/platform/index.ts'

interface PanelError extends Error {
  code: string
  status: number
  outcome: 'not_applied'
}

export interface PanelStateData {
  profileDirectory?: unknown
  name?: unknown
  persona?: unknown
  ownerName?: unknown
  prompt?: unknown
  balance?: unknown
  ledger?: unknown
  [key: string]: unknown
}

export interface PanelPayload {
  generation: number
  state: PanelStateData
  [key: string]: unknown
}

export interface PanelStateResources {
  readonly paths: {
    readonly state: string
    readonly personalProfile: string
  }
  readonly routes: {
    readonly state: string
  }
  readonly limits: {
    readonly stateBodyBytes: number
  }
  isMigrationBusy(): boolean
  withMigrationRead<T>(fn: () => Promise<T>): Promise<T>
  withMigrationWrite<T>(fn: () => Promise<T>): Promise<T>
}

export interface PanelStateOptions {
  readonly resources: PanelStateResources
  route(path: string, handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>): void
  isActive(id: string): boolean
}

export interface PanelIdentityPatch {
  readonly expectedGeneration?: number
  readonly name: unknown
  readonly prompt?: unknown
}

export interface PanelHandle {
  read(): Promise<PanelPayload>
  patchIdentity(input: PanelIdentityPatch): Promise<PanelPayload>
}

interface ErrorProps {
  readonly code?: unknown
  readonly status?: unknown
  outcome?: unknown
}

const WALLET_KEYS: readonly string[] = ['balance', 'ledger']
const PERSONA_KEYS: readonly string[] = ['profileDirectory', 'name', 'persona', 'ownerName', 'prompt']

function asObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asErrorProps(error: unknown): ErrorProps | null {
  return error !== null && typeof error === 'object' ? error : null
}

function rejectWrite(code: string, status = 409): PanelError {
  return Object.assign(new Error(code), { code, status, outcome: 'not_applied' as const })
}

async function readSaved(path: string): Promise<PanelPayload | null> {
  try {
    const saved: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (!asObject(saved) || !asObject(saved.state)) throw new Error('INVALID_PANEL_STATE')
    const generation = typeof saved.generation === 'number' && Number.isSafeInteger(saved.generation) && saved.generation >= 0
      ? saved.generation
      : 0
    return { ...saved, state: saved.state, generation }
  } catch (error: unknown) {
    if (asErrorProps(error)?.code === 'ENOENT') return null
    throw error
  }
}

async function publish(path: string, payload: PanelPayload): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  let file: Awaited<ReturnType<typeof open>> | undefined
  let renamed = false
  try {
    await mkdir(dirname(path), { recursive: true })
    file = await open(temporary, 'wx', 0o600)
    await file.writeFile(JSON.stringify(payload), 'utf8')
    await file.sync()
    await file.close()
    await rename(temporary, path)
    renamed = true
    await platform.syncDirectory(dirname(path))
  } catch (error: unknown) {
    const info = asErrorProps(error)
    if (!renamed && info) info.outcome = 'not_applied'
    throw error
  } finally {
    if (file && !renamed) {
      await file.close().catch(() => {})
      await unlink(temporary).catch(() => {})
    }
  }
}

async function readPayload(request: IncomingMessage, limit: number): Promise<PanelPayload> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const raw of request) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    size += chunk.length
    if (size <= limit) chunks.push(chunk)
  }
  if (size > limit) throw rejectWrite('STATE_TOO_LARGE', 413)
  let payload: unknown
  try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw rejectWrite('INVALID_JSON', 400) }
  if (!asObject(payload) || !asObject(payload.state)) throw rejectWrite('INVALID_PANEL_STATE', 400)
  const generation = typeof payload.generation === 'number' ? payload.generation : 0
  return { ...payload, state: payload.state, generation }
}

export function statePlugin({ resources, route, isActive }: PanelStateOptions): {
  readonly panel: PanelHandle
  close(): Promise<void>
} {
  const path = resources.paths.state
  let writes: Promise<void> = Promise.resolve()
  let closed = false

  async function read(): Promise<PanelPayload | null> {
    await writes
    if (closed) throw rejectWrite('STATE_CLOSED')
    return resources.withMigrationRead(() => readSaved(path))
  }

  async function write(
    expectedGeneration: number | undefined,
    update: (latest: PanelPayload) => PanelPayload,
  ): Promise<PanelPayload> {
    if (closed) throw rejectWrite('STATE_CLOSED')
    // 入队时即取得迁移写入资格，确保导入会等到已受理的保存全部落盘。
    const pending = resources.withMigrationWrite(() => writes.then(async () => {
      const latest = await readSaved(path) ?? { generation: 0, state: {} }
      if ((expectedGeneration ?? 0) !== latest.generation) throw rejectWrite('STALE_TARGET')
      const payload = update(latest)
      payload.generation = latest.generation + 1
      await publish(path, payload)
      return payload
    }))
    writes = pending.then(() => undefined, () => undefined)
    return pending
  }

  const panel: PanelHandle = {
    async read() { return await read() ?? { generation: 0, state: {} } },
    patchIdentity({ expectedGeneration, name, prompt }) {
      return write(expectedGeneration, latest => {
        if (!isActive('companion.persona')) throw rejectWrite('HELLO_PERSONA_UNAVAILABLE')
        const existingPrompt = typeof latest.state.prompt === 'string' ? latest.state.prompt : undefined
        if (prompt !== undefined && existingPrompt?.trim() && existingPrompt !== prompt) {
          throw rejectWrite('HELLO_PERSONA_EXISTS')
        }
        return { ...latest, state: { ...latest.state, name, ...(prompt === undefined ? {} : { prompt }) } }
      })
    },
  }

  function save(payload: PanelPayload): Promise<PanelPayload> {
    return write(payload.generation, latest => {
      function preserve(keys: readonly string[]): void {
        for (const key of keys) {
          if (Object.hasOwn(latest.state, key)) payload.state[key] = latest.state[key]
          else delete payload.state[key]
        }
      }
      if (!isActive('companion.wallet')) preserve(WALLET_KEYS)
      if (!isActive('companion.persona')) preserve(PERSONA_KEYS)
      else {
        try {
          payload.state.profileDirectory = normalizeProfileDirectory(
            payload.state.profileDirectory,
            resources.paths.personalProfile,
          )
        } catch {
          throw rejectWrite('INVALID_PROFILE_DIRECTORY', 400)
        }
      }
      return payload
    })
  }

  route(resources.routes.state, async (request, response) => {
    function reply(status: number, body?: object): void {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(request.method === 'HEAD' || body === undefined ? undefined : JSON.stringify(body))
    }
    try {
      if (resources.isMigrationBusy()) throw rejectWrite('MIGRATION_BUSY')
      if (request.method === 'GET' || request.method === 'HEAD') {
        reply(200, await read() ?? {})
        return
      }
      if (request.method !== 'PUT' && request.method !== 'POST') {
        reply(405)
        return
      }
      await save(await readPayload(request, resources.limits.stateBodyBytes))
      reply(204)
    } catch (error: unknown) {
      const info = asErrorProps(error)
      if (info?.code === 'MIGRATION_BUSY' || info?.status) {
        const status = typeof info.status === 'number' ? info.status : 409
        reply(status, { ok: false, error: { code: info.code } })
        return
      }
      throw error
    }
  })

  return { panel, close() { closed = true; return writes } }
}
