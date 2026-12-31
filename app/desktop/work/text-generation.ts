import { rejectModel } from '../providers/errors.ts'
import { apiConnections, type ApiConnectInput, type ApiConnectionSettings } from '../providers/api.ts'
import { aborted } from 'node:util'
import { DESKTOP, EPISODES } from '../../../core/contracts/spec.ts'
import { cleanGeneration, generationPrompt } from './algorithms/text-generation.ts'
import { drivers, type DriverId } from './drivers.ts'
import { isModelId } from './models.ts'
import { driverOf, providerId } from './algorithms/provider-settings.ts'
import { formatBranchName } from './algorithms/branch-name.ts'
import { apiId } from '../providers/algorithms/catalog.ts'
import { generatorApi } from './text-api.ts'
import { reject, WorkError } from './database.ts'
import { ProtocolError } from './protocol/rpc.ts'
import type { ProviderDatabase } from '../providers/references.ts'

const { work } = DESKTOP
const limits = work.textGeneration
const purposes = ['title', 'git', 'speech', 'memory'] as const
const memoryOptions = {
  memory: true,
  timeoutMs: EPISODES.extractionTimeoutMs,
  maxOutputChars: EPISODES.maxBytes,
  maxTokens: work.memories.maxTokens,
}
const textDrivers = (Object.keys(drivers) as DriverId[]).filter(id => 'text' in drivers[id] && drivers[id].text)
const BAD_TEXT_RE = /[\x00-\x1f\x7f]/
const CLAUDE_CODE_RE = /claude[\s_.:/-]*code/i
const isValidText = (s: unknown, max: number): s is string => typeof s === 'string' && s.length <= max && !BAD_TEXT_RE.test(s)

export interface TextTaskSelection {
  provider: string
  model: string
  reconfirm?: boolean
  generation?: string
}

export interface TextProviderInfo {
  enabled?: boolean
  available?: boolean
  checking?: boolean
  generation?: string
  reason?: string
  removed?: readonly string[]
  overrides?: Readonly<Record<string, boolean | undefined>>
  models?: readonly { readonly id: string; readonly hidden?: boolean }[]
  modelsStatus?: string
}

export interface TextGenerationRunner {
  readyForText?(provider: string): Promise<boolean>
  generateText?(options: {
    provider: string
    model: string
    prompt: string
    signal: AbortSignal
    memory?: boolean
    timeoutMs?: number
    maxOutputChars?: number
    maxTokens?: number
  }): Promise<string | null | undefined> | string | null | undefined
  branchName?(options: TextBranchOptions): Promise<string | null | undefined>
}

export interface TextGenerationOptions {
  db: ProviderDatabase
  directory: string
  transaction: <T>(fn: () => T) => T
  runner: TextGenerationRunner
  inspect: (provider: string, projectId?: string | null) => TextProviderInfo
  push: () => void
  api?: ReturnType<typeof apiConnections>
  canManage?: () => boolean
}

export interface TextCompletionOptions {
  memory?: boolean
  timeoutMs?: number
  maxOutputChars?: number
  maxTokens?: number
}

export interface TextGenerateArgs {
  provider?: string
  projectId?: string
  signal?: AbortSignal
}

export interface TextForgeArgs {
  provider?: string
  model?: string
  generation?: string
  projectId?: string
  signal?: AbortSignal
}

export interface TextBranchOptions {
  instanceId?: string
  provider?: string
  text: string
  projectId?: string
  signal?: AbortSignal
}

export interface TextHandleInput extends ApiConnectInput {
  op: string
  name?: string
  provider?: string | null
  model?: string
  generation?: string
  threadId?: string
  projectId?: string
  text?: string
  enabled?: boolean
}

export interface TextGenerationReadResult {
  generators: ApiConnectionSettings[]
  selections: Record<string, TextTaskSelection | null>
  cleanup: boolean
  connected?: string
}

// Only references are stored per purpose. Conversation selection is independent.
export function textGeneration({
  db, directory, transaction, runner, inspect, push,
  api = apiConnections({ db, directory, transaction }),
  canManage = () => true,
}: TextGenerationOptions) {
  const shutdown = new AbortController()
  const task = (name: string): TextTaskSelection | undefined => {
    const row = db.prepare('SELECT provider,model FROM textTask WHERE task=?').get(name) as TextTaskSelection | undefined
    if (row && db.prepare("SELECT 1 FROM modelReconfirm WHERE scope='purpose' AND target=?").get(name)) {
      row.reconfirm = true
    }
    return row
  }
  const selection = (name: string): TextTaskSelection | undefined =>
    ((name === 'commit' || name === 'pr' || name === 'branch')
      ? task('git')
      : name === 'speech' || name === 'memory'
        ? task(name)
        : undefined) || task('title')
  const voice = (): boolean => !!task('cleanup')
  const signalFor = (signal?: AbortSignal, timeoutMs: number = limits.timeoutMs): AbortSignal =>
    AbortSignal.any([shutdown.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
  function read(): TextGenerationReadResult {
    const generators = canManage() ? api.settings() : []
    const selections = Object.fromEntries(purposes.map(name => [name, task(name) || null]))
    return { generators, selections, cleanup: voice() }
  }
  function validate({ provider, model, generation, name, op }: {
    provider?: string | null
    model?: string
    generation?: string
    name?: string
    op?: string
  }): void {
    if (!isValidText(provider, work.providerSettings.name) || !isValidText(model, limits.modelChars)) rejectModel('choose')
    if (name && task(name)?.reconfirm && generation === undefined) rejectModel('account')
    if (providerId(provider)) {
      const spec = drivers[driverOf(provider) as DriverId]
      if (!('text' in spec) || !spec.text) rejectModel('unsupported')
      if (!isModelId(model)) rejectModel('validModel')
      const info = inspect(provider)
      if (!info.enabled || (!info.available && !info.checking)) rejectModel('check')
      if (generation !== undefined && generation !== (info.generation || '')) rejectModel('account')
      const item = info.models?.find(row => row.id === model)
      if (info.removed?.includes(model) || (op === 'select' && (item?.hidden ||
          (generation !== undefined && info.modelsStatus === 'ready' && info.models?.length && !item)))) {
        rejectModel('visible')
      }
    } else {
      if (!canManage()) rejectModel('disabled')
      api.resolve(provider, model, generation, false, op === 'select')
    }
  }
  async function cliAvailable(
    provider: string,
    projectId: string | undefined,
    signal: AbortSignal,
    waitForCheck: boolean | undefined,
    model: string,
    generation: string | undefined,
  ): Promise<boolean> {
    let info = inspect(provider, projectId)
    const explicit = !!model
    if ((!projectId || explicit) && info.enabled === false) return false
    const identity = generation ?? info.generation
    if (waitForCheck && info.checking && runner.readyForText) {
      // Join the shared signature check. Cancelling a job only stops its own wait.
      const pending = runner.readyForText(provider)
      const ready = await Promise.race([pending, aborted(signal, pending)])
      signal.throwIfAborted()
      if (!ready) return false
      info = inspect(provider, projectId)
    }
    return !!info.available && !info.removed?.includes(model) && (!explicit || info.enabled !== false) &&
      (!!projectId || !!info.enabled) && (identity || '') === (info.generation || '')
  }
  async function defaultTextModel(signal: AbortSignal): Promise<{ provider: string; model: string } | undefined> {
    // Registration order is shared across projects. A project can block the
    // selected CLI below, but never changes which model receives the prompt.
    for (const provider of textDrivers) {
      signal.throwIfAborted()
      if (await cliAvailable(provider, undefined, signal, true, '', undefined)) return { provider, model: '' }
    }
  }
  async function complete(
    { provider, model = '', reconfirm, generation }: { provider?: string | null; model?: string; reconfirm?: boolean; generation?: string },
    prompt: string,
    signal: AbortSignal,
    projectId?: string,
    options: TextCompletionOptions = {},
  ): Promise<string | undefined> {
    signal.throwIfAborted()
    if (reconfirm || !provider) return
    if (providerId(provider)) {
      const spec = drivers[driverOf(provider) as DriverId]
      if (!('text' in spec) || !spec.text || !runner.generateText ||
          !await cliAvailable(provider, projectId, signal, options.memory, model, generation)) return
      signal.throwIfAborted()
      return (await runner.generateText({ provider, model, prompt, signal, ...options })) ?? undefined
    }
    if (!model || !canManage()) return
    const row = api.resolve(provider, model, generation, false)
    return generatorApi({ kind: row.kind, endpoint: row.baseUrl, key: row.apiKey }, signal).generate(model, prompt, options.maxTokens)
  }
  // A failed or unavailable helper must never fail the actual work turn.
  async function generate(name: string, text: unknown, { provider, projectId, signal }: TextGenerateArgs = {}): Promise<string | undefined> {
    try {
      const chosen = selection(name) || { provider }
      const prompt = generationPrompt(name, text, limits.inputChars)
      if (!prompt || !chosen.provider) return
      const bounded = signalFor(signal)
      const output = await complete(chosen, prompt, bounded, projectId)
      bounded.throwIfAborted()
      return cleanGeneration(name, output, limits.outputChars)
    } catch { return undefined }
  }
  // Memory jobs submit a purpose-built prompt, never a work turn, attachments
  // or CLI history. Callers bound and redact the evidence before this point.
  async function runPrompt(name: string, prompt: string, { projectId, signal }: Pick<TextGenerateArgs, 'projectId' | 'signal'> = {}): Promise<string | undefined> {
    if (name !== 'memory') return
    const bounded = signalFor(signal, memoryOptions.timeoutMs)
    const selected = selection(name) || await defaultTextModel(bounded)
    if (!selected) return
    const output = await complete(selected, prompt, bounded, projectId, memoryOptions)
    bounded.throwIfAborted()
    return cleanGeneration(name, output, memoryOptions.maxOutputChars)
  }
  // Spell forging strictly uses the thread's approved provider/model on the
  // existing tool-free path, and never reroutes content to another provider.
  async function forge(prompt: string, { provider, model = '', generation, projectId, signal }: TextForgeArgs = {}): Promise<string> {
    if (typeof prompt !== 'string' || !prompt.trim() || !projectId) reject('无法定位当前会话或拟令内容。')
    const apiProvider = apiId(provider)
    if (!apiProvider && !providerId(provider)) reject('当前会话模型暂不支持拟令。')
    if (apiProvider) {
      if (!canManage()) rejectModel('disabled')
      if (!model) reject('请先为当前会话选择可用模型。')
    } else {
      const spec = drivers[driverOf(provider!) as DriverId]
      if (!spec || !('text' in spec) || !spec.text) reject('当前会话所选执行器不支持无工具拟令，不会改送其他供应商。')
      if (!runner.generateText) reject('当前工作台未启用文本生成，无法拟令。')
      if (model && (!isModelId(model) || CLAUDE_CODE_RE.test(model))) reject('当前会话模型不可用于拟令。')
    }
    const bounded = signalFor(signal, limits.timeoutMs)
    const abortMessage = (): string => (bounded.reason as { name?: unknown } | undefined)?.name === 'TimeoutError'
      ? '拟令超时，请重试。'
      : '拟令已取消。'
    const info = inspect(provider!, projectId)
    const projectEnabled = info?.overrides && Object.hasOwn(info.overrides, projectId)
      ? info.overrides[projectId]
      : info?.enabled !== false
    if (!info || !projectEnabled || (generation !== undefined && generation !== (info.generation || ''))) {
      reject(info?.reason || '当前会话模型已停用或账号已变化，请核对后重试。')
    }
    if (info.enabled === false && (apiProvider || model)) reject(info.reason || '当前会话模型已停用，请先在设置中启用后再试。')
    if (info.removed?.includes(model)) rejectModel('removed')
    if (!info.available && !(info.checking && !apiProvider && runner.readyForText)) {
      reject(info.reason || '当前会话模型暂不可用，请检查登录或启用状态后重试。')
    }
    const options: TextCompletionOptions = apiProvider
      ? { maxTokens: limits.maxTokens }
      : { memory: true, timeoutMs: limits.timeoutMs, maxOutputChars: limits.outputChars }
    let output: string | undefined
    try {
      output = await complete({ provider, model, generation: generation ?? info.generation ?? '' }, prompt, bounded, projectId, options)
    } catch (error) {
      if (bounded.aborted) reject(abortMessage())
      if (error instanceof WorkError) throw error
      const msg = error instanceof Error ? error.message : ''
      if (/启动参数无法安全/.test(msg)) reject('当前模型启动参数无法安全用于无工具拟令，未改送其他供应商。')
      if (/hooks\/MCP|agy 本机配置/.test(msg)) reject('Antigravity 本机存在 hooks 或 MCP 配置，无法安全用于无工具拟令；请切换 Codex 或 API 模型后再试。')
      reject('拟令请求失败，请检查模型状态后重试。')
    }
    if (bounded.aborted) reject(abortMessage())
    if (typeof output !== 'string' || !output.trim()) reject('当前会话模型未能返回有效结果，未改送其他供应商，请稍后重试。')
    return output
  }
  async function handle(input: TextHandleInput): Promise<TextGenerationReadResult | { text: string | undefined } | { ok: true }> {
    const { op, id, name, provider, model } = input
    let connected: string | undefined
    if (op === 'read') return read()
    if (op === 'speech') {
      const thread = (db.prepare('SELECT coalesce(instanceId,provider) provider,projectId FROM thread WHERE id=?').get(input.threadId ?? '') as { provider: string; projectId: string } | undefined) ||
        (providerId(input.provider) ? { provider: input.provider, projectId: input.projectId } : undefined)
      return { text: voice() && thread ? await generate('speech', input.text, thread) : undefined }
    }
    if (op === 'test') {
      validate(input)
      let result: string | undefined
      const options = name === 'memory' ? memoryOptions : undefined
      try {
        result = await complete(input, 'Reply with the single word OK.', signalFor(undefined, options?.timeoutMs), undefined, options)
      } catch (error) {
        if (error instanceof WorkError || error instanceof ProtocolError) throw error
        rejectModel('test')
      }
      if (!result?.trim()) rejectModel('test')
      return { ok: true }
    }
    if (op === 'connect' || op === 'remove') {
      if (!canManage()) rejectModel('disabled')
      if (op === 'connect') connected = await api.connect(input, signalFor())
      else api.remove(id ?? '', input.revision)
    } else if (op === 'cleanup') {
      transaction(() => {
        if (input.enabled === true) db.prepare("INSERT OR REPLACE INTO textTask VALUES('cleanup','','')").run()
        else db.prepare("DELETE FROM textTask WHERE task='cleanup'").run()
      })
    } else if (op === 'select' && typeof name === 'string' && (purposes as readonly string[]).includes(name)) {
      transaction(() => {
        if (provider !== null) validate(input)
        db.prepare("DELETE FROM modelReconfirm WHERE scope='purpose' AND target=?").run(name)
        if (provider === null) db.prepare('DELETE FROM textTask WHERE task=?').run(name)
        else db.prepare('INSERT OR REPLACE INTO textTask VALUES(?,?,?)').run(name, provider!, model ?? '')
      })
    } else {
      rejectModel('operation')
    }
    push()
    return { ...read(), connected }
  }
  return {
    handle,
    voice,
    generate,
    runPrompt,
    forge,
    get memoryModel(): TextTaskSelection | undefined { return selection('memory') },
    close: (): void => shutdown.abort(),
    async branch(options: TextBranchOptions): Promise<string | null | undefined> {
      if (!selection('branch')) {
        if (!providerId(options.instanceId || options.provider || 'codex')) return
        return runner.branchName?.(options)
      }
      const value = await generate('branch', options.text, options)
      return value && formatBranchName(value, work.maxBranchFragmentChars)
    },
    hasWriter: (): boolean => !!selection('commit'),
    async title(threadId: string, original: string, text: string, options: TextGenerateArgs & { signal: AbortSignal }): Promise<void> {
      const value = await generate('title', text, options)
      if (shutdown.signal.aborted || options.signal.aborted || !value) return
      const title = Array.from(value).slice(0, work.maxTitleChars).join('')
      transaction(() => db.prepare('UPDATE thread SET title=? WHERE id=? AND title=?').run(title, threadId, original))
      push()
    },
  }
}
