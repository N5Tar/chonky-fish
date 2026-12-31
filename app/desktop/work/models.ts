import { DESKTOP } from '../../../core/contracts/spec.ts'
import { providers } from './manifest.ts'
import { readModelCache, writeModelCache } from './model-cache.ts'
import { stripVTControlCharacters } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agyModelOutput, hasRpcStdio, launchCli, providerCommand } from './cli.ts'
import type { CliRuntime } from './executor-types.ts'
import { Connection, isEffort, isToken } from './protocol/rpc.ts'
import type { RpcSetupHost } from './protocol/rpc-types.ts'

export { isEffort }

export interface CliModelEntry {
  id: string
  name: string
  isDefault?: boolean
  efforts?: string[]
  defaultEffort?: string
  familyId?: string
  familyName?: string
  effort?: string
}

export interface ModelHealth {
  readonly available: boolean
  readonly checking?: boolean
  readonly reason?: string
  readonly model?: string
}

export interface ModelCatalogEntry extends ModelHealth {
  models: CliModelEntry[]
  modelsStatus: 'idle' | 'loading' | 'ready' | 'error'
  modelError?: string
}

export interface ModelCatalogOptions {
  readonly directory?: string
  readonly load?: (name: string, signal: AbortSignal) => Promise<unknown>
  readonly names?: readonly string[]
  readonly driver?: (id: string) => string
  readonly generation?: (id: string) => string | undefined
}

const limits = DESKTOP.work
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/
const CLAUDE_CODE_RE = /claude[\s_.:/-]*code/i
const AGY_FAMILY_RE = /^(.+?)\s+\((minimal|low|medium|high|xhigh|max)\)$/i
const CURSOR_SUFFIX_RE = / \((?:current(?:, default)?|default)\)$/
const CURSOR_ROW_RE = /^([\w./:-]+)(?: - (.+))?$/
const GROK_ROW_RE = /^\s*([*-])\s+([\w./:-]+)(?:\s+\(default\))?\s*$/gm
const LINE_SPLIT_RE = /\r?\n/

export function isModelId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= limits.maxRequestIdChars && MODEL_ID_RE.test(value)
}

// Keep the CLI's order, with a single entry per actual invocation ID. Only
// these bounded fields may travel over the native bridge.
function add(
  models: Map<string, CliModelEntry>,
  id: unknown,
  name: unknown,
  isDefault?: unknown,
): CliModelEntry | undefined {
  if (models.size >= limits.maxModelsPerProvider || !isModelId(id) || models.has(id)) return
  const rawName = name ? name : id
  if (!isToken(rawName) || rawName.length > limits.maxModelNameChars || !rawName.trim()) return
  if (CLAUDE_CODE_RE.test(id + ' ' + rawName)) return
  const model: CliModelEntry = { id, name: rawName.trim() }
  if (isDefault === true) model.isDefault = true
  models.set(id, model)
  return model
}

function codexEfforts(model: CliModelEntry, levels: unknown, defaultEffort: unknown): void {
  if (!Array.isArray(levels) || levels.length > limits.maxModelsPerProvider) return
  const efforts = [...new Set(levels.filter(isEffort))]
  if (efforts.length) model.efforts = efforts
  if (typeof defaultEffort === 'string' && efforts.includes(defaultEffort)) model.defaultEffort = defaultEffort
}

interface RawCodexEffort { readonly reasoningEffort?: unknown }
interface RawCodexModel {
  readonly id?: unknown
  readonly model?: unknown
  readonly displayName?: unknown
  readonly isDefault?: unknown
  readonly hidden?: unknown
  readonly available?: unknown
  readonly isAvailable?: unknown
  readonly supportedReasoningEfforts?: unknown
  readonly defaultReasoningEffort?: unknown
}

export async function codexModels(rpc: RpcSetupHost): Promise<CliModelEntry[]> {
  const { initializeCodex } = await import('./protocol/codex.ts')
  await initializeCodex(rpc)
  return readCodexModels(rpc)
}

export async function readCodexModels(rpc: Pick<RpcSetupHost, 'setup'>): Promise<CliModelEntry[]> {
  const models = new Map<string, CliModelEntry>()
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await rpc.setup('model/list', {
      includeHidden: false,
      limit: limits.maxModelsPerProvider,
      ...(cursor && { cursor }),
    })
    if (!Array.isArray(page.data)) throw new Error()
    for (const item of page.data as readonly (RawCodexModel | null | undefined)[]) {
      if (!item || item.hidden || item.available === false || item.isAvailable === false) continue
      const model = add(models, item.model ?? item.id, item.displayName, item.isDefault)
      const options = item.supportedReasoningEfforts
      if (!model || !Array.isArray(options) || options.length > limits.maxModelsPerProvider) continue
      codexEfforts(model, options.map((option: RawCodexEffort | null | undefined) => option?.reasoningEffort), item.defaultReasoningEffort)
    }
    const nextCursor = page.nextCursor
    if (!nextCursor || models.size >= limits.maxModelsPerProvider) break
    if (typeof nextCursor !== 'string' || seen.has(nextCursor) || seen.size >= limits.maxModelsPerProvider) throw new Error()
    cursor = nextCursor
    seen.add(nextCursor)
  } while (cursor)
  return [...models.values()]
}

export function agyModels(output: string): CliModelEntry[] {
  const models = new Map<string, CliModelEntry>()
  for (const line of output.split(LINE_SPLIT_RE)) {
    const fields = line.split('\t')
    if (fields.length === 2 && fields[1]) add(models, fields[0], fields[1])
    if (models.size >= limits.maxModelsPerProvider) break
  }
  return agyFamilies(models)
}

function agyFamilies(models: Map<string, CliModelEntry>): CliModelEntry[] {
  // Keep the exact invocation ID for ACP and saved threads. Both fields must
  // agree on a thought level: Orchestrator (Neon) is a model, not an effort.
  for (const model of models.values()) {
    const suffix = AGY_FAMILY_RE.exec(model.name)
    if (!suffix) continue
    const effort = suffix[2]!.toLowerCase()
    if (!model.id.endsWith('-' + effort)) continue
    const familyId = model.id.slice(0, -effort.length - 1)
    if (!isModelId(familyId) || models.has(familyId)) continue
    model.familyId = familyId
    model.familyName = suffix[1]
    model.effort = effort
  }
  return [...models.values()]
}

// A listing has no project, thread, prompt or account-login operation.
export function cursorModels(output: string): CliModelEntry[] {
  const models = new Map<string, CliModelEntry>()
  for (const line of stripVTControlCharacters(output).split(LINE_SPLIT_RE)) {
    const raw = line.trim()
    const row = raw.replace(CURSOR_SUFFIX_RE, '')
    const match = CURSOR_ROW_RE.exec(row)
    if (match && (match[2] || raw !== row || match[1] === 'auto' || match[1]!.includes('-'))) {
      add(models, match[1], match[2], raw.endsWith('default)'))
    }
  }
  return [...models.values()]
}

export function grokModels(output: string): CliModelEntry[] {
  const models = new Map<string, CliModelEntry>()
  for (const match of output.matchAll(GROK_ROW_RE)) {
    add(models, match[2], match[2], match[1] === '*')
  }
  return [...models.values()]
}

// ACP exposes the DSH menu on session/new. Discovery must not create
// stray sessions in the user's harness or invoke project configuration.
async function discoverDsh(signal: AbortSignal, runtime?: CliRuntime): Promise<CliModelEntry[]> {
  const { dshModels } = await import('./protocol/agy.ts')
  const cwd = await mkdtemp(join(tmpdir(), 'fish-dsh-'))
  let cli: ReturnType<typeof launchCli> | undefined
  try {
    cli = launchCli('dsh', cwd, signal, undefined, { binaryPath: runtime?.binaryPath, env: { DSH_HOME: cwd } })
    if (!hasRpcStdio(cli.child)) throw new Error()
    const result = await new Connection({ provider: 'dsh', cwd, child: cli.child, signal }).run(async rpc => {
      const hello = await rpc.setup('initialize', { protocolVersion: 1, clientCapabilities: {} })
      if (hello.protocolVersion !== 1) throw new Error()
      const session = await rpc.setup('session/new', { cwd, mcpServers: [] })
      const models = new Map<string, CliModelEntry>()
      for (const row of dshModels(session)) add(models, row.id, row.name, row.isDefault)
      return { models: [...models.values()] }
    })
    if (!('models' in result) || !Array.isArray(result.models) || !result.models.length) throw new Error()
    return result.models
  } finally {
    await cli?.close()
    await rm(cwd, { recursive: true, force: true })
  }
}

export async function listModels(provider: string, parentSignal?: AbortSignal, runtime?: CliRuntime): Promise<CliModelEntry[]> {
  const timeout = AbortSignal.timeout(limits.modelListTimeoutMs)
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout
  if (provider === 'agy') return agyModels(await agyModelOutput(signal, runtime))
  if (provider === 'dsh') return discoverDsh(signal, runtime)
  if (provider === 'cursor') return cursorModels(await providerCommand(provider, runtime, 'models', signal))
  if (provider === 'grok') return grokModels(await providerCommand(provider, runtime, 'models', signal))
  if (provider !== 'codex') throw new Error()
  const cli = launchCli(provider, '/', signal, undefined, runtime)
  try {
    if (!hasRpcStdio(cli.child)) throw new Error()
    const result = await new Connection({ provider, child: cli.child, signal }).run(async rpc =>
      ({ models: await codexModels(rpc) }))
    if (!('models' in result) || !result.models) throw new Error()
    return result.models
  } finally {
    await cli.close()
  }
}

// Apply the same field whitelist and limits on both sides of the disk cache.
// Derive agy families from verified invocation IDs and names, never cached aliases.
export function catalogRows(name: string, rows: unknown): CliModelEntry[] | undefined {
  if (!Array.isArray(rows) || !rows.length || rows.length > limits.maxModelsPerProvider) return
  const models = new Map<string, CliModelEntry>()
  for (const item of rows as readonly ({ id?: unknown; name?: unknown; isDefault?: unknown; efforts?: unknown; defaultEffort?: unknown } | null | undefined)[]) {
    if (typeof item?.name !== 'string' || !item.name) return
    const model = add(models, item.id, item.name, item.isDefault)
    if (!model) return
    if (name === 'codex') codexEfforts(model, item.efforts, item.defaultEffort)
  }
  return name === 'agy' ? agyFamilies(models) : [...models.values()]
}

interface CatalogCacheState {
  models: CliModelEntry[]
  modelsStatus: ModelCatalogEntry['modelsStatus']
  modelError?: string
}

export function createModelCatalog(
  health: (name: string) => ModelHealth,
  { directory, load = listModels, names = Object.keys(providers), driver = id => id, generation = () => undefined }: ModelCatalogOptions = {},
) {
  const cache = new Map<string, CatalogCacheState>()
  const pending = new Map<string, Promise<void>>()
  const lifetime = new AbortController()

  function entryFor(name: string): CatalogCacheState {
    let entry = cache.get(name)
    if (!entry) {
      const models = catalogRows(driver(name), readModelCache(directory, name, generation(name)))
      entry = models ? { models, modelsStatus: 'ready' } : { models: [], modelsStatus: 'idle' }
      cache.set(name, entry)
    }
    return entry
  }

  function inspect(name: string): ModelCatalogEntry {
    const info = health(name)
    // CLI availability controls refresh, not visibility of the last good list.
    const entry = lifetime.signal.aborted ? undefined : entryFor(name)
    return {
      ...info,
      models: entry?.models ?? [],
      modelsStatus: entry?.modelsStatus ?? 'idle',
      ...(entry?.modelError && { modelError: entry.modelError }),
    }
  }

  // Opening the picker fills only cold groups. Refresh is deliberate, so a
  // missing or failed CLI cannot force rediscovery of its cached sibling.
  function refreshModels(
    onChange?: (() => void) | null,
    onlyMissing = false,
    ids: readonly string[] = names,
    discover: (name: string, signal: AbortSignal) => Promise<unknown> = load,
  ): void {
    if (lifetime.signal.aborted) return
    for (const name of ids) {
      if (pending.has(name) || !health(name).available) continue
      const entry = entryFor(name)
      if (onlyMissing && entry.modelsStatus !== 'idle') continue
      const previous = entry.models
      cache.set(name, { models: previous, modelsStatus: 'loading' })
      const request = (async () => {
        const rows = await discover(name, lifetime.signal)
        if (lifetime.signal.aborted) return
        if (!health(name).available) throw new Error()
        const models = catalogRows(driver(name), rows)
        if (!models) throw new Error()
        writeModelCache(directory, name, models, generation(name))
        cache.set(name, { models, modelsStatus: 'ready' })
      })().catch(() => {
        // Never pass through diagnostics, URLs, or partial CLI output.
        cache.set(name, {
          models: previous,
          modelsStatus: 'error',
          modelError: previous.length
            ? '刷新失败，仍使用上次的模型列表。'
            : '无法读取模型，请检查登录和网络后重试。',
        })
      }).finally(() => {
        pending.delete(name)
        if (!lifetime.signal.aborted) onChange?.()
      })
      pending.set(name, request)
    }
  }

  return {
    inspect,
    refreshModels,
    async close(): Promise<void> {
      lifetime.abort()
      await Promise.all(pending.values())
      cache.clear()
    },
  }
}
