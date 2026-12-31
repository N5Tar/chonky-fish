/**
 * 模型厂商登记。只保存 OpenAI 兼容接口的接入参数和当前选中的默认模型，不发起请求。
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface ModelProvider {
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly model: string
  readonly apiKey: string
  readonly contextWindow?: number
  readonly models?: string[]
}

export interface ModelProviderInput {
  readonly id?: unknown
  readonly name?: unknown
  readonly baseUrl?: unknown
  readonly model?: unknown
  readonly apiKey?: unknown
  readonly clearKey?: unknown
  readonly contextWindow?: unknown
  readonly models?: unknown
}

export interface ModelsState {
  readonly providers: ModelProvider[]
  readonly activeId: string
}

export interface SaveModelsStateInput {
  readonly providers?: readonly unknown[]
  readonly activeId?: unknown
}

export interface PublicModelProvider {
  readonly id: string
  readonly name: string
  readonly baseUrl: string
  readonly model: string
  readonly contextWindow?: number
  readonly hasApiKey: boolean
  readonly apiKeyMask?: string
  readonly models?: string[]
}

const MAX_MODELS = 200

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const isUnknownArray = (value: unknown): value is readonly unknown[] => Array.isArray(value)

function readRawObject(file: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return isRecord(parsed) ? parsed : { providers: [], activeId: '' }
  } catch {
    return { providers: [], activeId: '' }
  }
}

function cleanModelsList(list: unknown): string[] {
  if (!isUnknownArray(list)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    const id = typeof item === 'string' ? item.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= MAX_MODELS) break
  }
  return out
}

function clean(row: unknown, existingById?: Map<string, ModelProvider>): ModelProvider | null {
  if (!isRecord(row)) return null
  const name = typeof row.name === 'string' ? row.name.trim() : ''
  const baseUrl = typeof row.baseUrl === 'string' ? row.baseUrl.trim().replace(/\/$/, '') : ''
  const model = typeof row.model === 'string' ? row.model.trim() : ''
  const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : randomUUID()
  const prev = existingById?.get(id)
  let apiKey = typeof row.apiKey === 'string' ? row.apiKey.trim() : ''
  if (!apiKey && prev?.apiKey && row.clearKey !== true) {
    apiKey = prev.apiKey
  }
  if (!name || !baseUrl || !model) return null
  const url = URL.parse(baseUrl)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null
  const models = cleanModelsList(row.models !== undefined ? row.models : prev?.models)
  const window = row.contextWindow === undefined && prev?.model === model && prev.baseUrl === baseUrl
    ? prev.contextWindow
    : row.contextWindow
  const context = typeof window === 'number' && Number.isSafeInteger(window) && window > 0
    ? { contextWindow: window }
    : {}
  return { id, name, baseUrl, model, apiKey, ...context, ...(models.length ? { models } : {}) }
}

function writeAtomic(file: string, payload: ModelsState): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n')
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw error
  }
}

export function readModelsState(file: string): ModelsState {
  const raw = readRawObject(file)
  const rawList = isUnknownArray(raw.providers) ? raw.providers : []
  const providers: ModelProvider[] = []
  for (const row of rawList) {
    const cleaned = clean(row)
    if (cleaned) providers.push(cleaned)
  }
  const rawActive = typeof raw.activeId === 'string' ? raw.activeId.trim() : ''
  const activeId = providers.some(item => item.id === rawActive)
    ? rawActive
    : (providers[0]?.id || '')
  return { providers, activeId }
}

export function listProviders(file: string): ModelProvider[] {
  return readModelsState(file).providers
}

export function getActiveProvider(file: string): ModelProvider | null {
  const { providers, activeId } = readModelsState(file)
  return providers.find(item => item.id === activeId) || providers[0] || null
}

export function saveModelsState(file: string, { providers, activeId }: SaveModelsStateInput = {}): ModelsState {
  const current = readModelsState(file)
  const existingById = new Map(current.providers.map(item => [item.id, item]))
  let nextList: ModelProvider[]
  if (providers !== undefined) {
    nextList = []
    if (isUnknownArray(providers)) {
      for (const row of providers) {
        const cleaned = clean(row, existingById)
        if (cleaned) nextList.push(cleaned)
      }
    }
  } else {
    nextList = current.providers
  }
  const candidateActive = typeof activeId === 'string' ? activeId.trim() : current.activeId
  const resolvedActive = nextList.some(item => item.id === candidateActive)
    ? candidateActive
    : (nextList[0]?.id || '')
  const state: ModelsState = { providers: nextList, activeId: resolvedActive }
  writeAtomic(file, state)
  return state
}

export function saveProviders(file: string, providers: readonly unknown[]): ModelProvider[] {
  return saveModelsState(file, { providers }).providers
}

export function maskApiKey(key: unknown): string {
  const value = typeof key === 'string' ? key.trim() : ''
  if (!value) return ''
  if (value.length <= 8) return value.slice(0, 2) + '…' + value.slice(-2)
  return value.slice(0, 4) + '…' + value.slice(-4)
}

export function publicProvider(provider: ModelProvider | null | undefined): PublicModelProvider | null {
  if (!provider) return null
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    model: provider.model,
    ...(provider.contextWindow ? { contextWindow: provider.contextWindow } : {}),
    hasApiKey: Boolean(provider.apiKey),
    ...(provider.apiKey ? { apiKeyMask: maskApiKey(provider.apiKey) } : {}),
    ...(isUnknownArray(provider.models) && provider.models.length ? { models: provider.models } : {}),
  }
}
