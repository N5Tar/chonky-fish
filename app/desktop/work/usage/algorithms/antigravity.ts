// Adapted from T3 Code bc0f04d (MIT), see app/desktop/ui/work/T3-LICENSE.txt.
import type { UsageRecord, UsageTokenTotals } from './pricing.ts'
import { monitorEvidenceDigest } from './monitor-evidence.ts'

type ProtoValue = number | bigint | Uint8Array
type ProtoFields = Map<number, ProtoValue[]>
export interface AntigravityDb { prepare(sql: string): { all(): unknown[]; iterate(): Iterable<unknown> } }
interface ParsedMetadata { model: string; modelId: number; timestampMs: number | null; usages: ProtoFields[] }
interface IndexedMetadata { idx: number; entry: ParsedMetadata }
export interface AntigravityCandidate { record: UsageRecord; modelId: number; modelQuality: number; keys: string[]; timestampQuality: number }
export interface AntigravityMetadata { models: Map<number, string | null>; candidates: AntigravityCandidate[] }
type MonitorValue = number | null | undefined // undefined = missing, null = conflicting/invalid
interface CandidateGroup extends AntigravityCandidate {
  parent: number; size: number; owner: number; identityKeys: Set<string>
  monitorValues: { input: MonitorValue; read: MonitorValue; write: MonitorValue; output: MonitorValue }
}

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

function fields(bytes: Uint8Array): ProtoFields {
  let offset = 0
  const result: ProtoFields = new Map()
  const varint = (): number | bigint => {
    let value = 0, factor = 1
    for (let i = 0; i < 7; i++) {
      const byte = bytes[offset++]
      if (byte === undefined) throw new Error('Invalid Antigravity protobuf varint')
      value += (byte & 127) * factor
      if (byte < 128) return value
      factor *= 128
    }
    let big = BigInt(value)
    for (let shift = 49n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++]
      if (byte === undefined || (shift === 63n && byte > 1)) throw new Error('Invalid Antigravity protobuf varint')
      big |= BigInt(byte & 127) << shift
      if (byte < 128) return big > MAX_SAFE_BIGINT ? big : Number(big)
    }
    throw new Error('Invalid Antigravity protobuf varint')
  }
  while (offset < bytes.length) {
    const tag = varint()
    if (typeof tag !== 'number') throw new Error('Invalid protobuf field')
    const number = Math.floor(tag / 8), wire = tag % 8
    if (number === 0) throw new Error('Invalid protobuf field')
    let value: ProtoValue
    if (wire === 0) {
      value = varint()
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4
      if (typeof length !== 'number') throw new Error('Invalid protobuf field length')
      if (length > bytes.length - offset) throw new Error('Truncated protobuf field')
      value = bytes.subarray(offset, offset + length)
      offset += length
      if (wire !== 2) continue
    } else throw new Error('Unsupported protobuf wire type')
    const entries = result.get(number)
    if (entries === undefined) result.set(number, [value])
    else entries.push(value)
  }
  return result
}

const numberAt = (value: ProtoFields, key: number): number => {
  const entry = value.get(key)?.[0]
  return typeof entry === 'number' ? entry : 0
}
const reportedNumber = (value: ProtoFields, key: number): number | undefined => {
  const entries = value.get(key)
  if (!entries?.length || entries.some(item => typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0)) return undefined
  const first = entries[0]
  if (typeof first !== 'number' || entries.some(item => item !== first)) return undefined
  return first
}
const bytesAt = (value: ProtoFields, key: number): Uint8Array | undefined => {
  const entry = value.get(key)?.[0]
  return entry instanceof Uint8Array ? entry : undefined
}
const nested = (value: ProtoFields, key: number): ProtoFields => {
  const bytes = bytesAt(value, key)
  return bytes === undefined ? new Map() : fields(bytes)
}
const textAt = (value: ProtoFields, key: number): string => {
  const bytes = bytesAt(value, key)
  return bytes === undefined ? '' : UTF8_DECODER.decode(bytes).trim()
}
const timestamp = (value: ProtoFields): number | null => {
  const seconds = numberAt(value, 1)
  return seconds > 0 ? seconds * 1e3 + Math.floor(numberAt(value, 2) / 1e6) : null
}

const MODEL_IDS: Readonly<Record<number, string | undefined>> = {
  246: 'gemini-2.5-pro', 312: 'gemini-2.5-flash', 313: 'gemini-2.5-flash-thinking', 329: 'gemini-2.5-flash-thinking',
  330: 'gemini-2.5-flash-lite', 281: 'claude-sonnet-4', 282: 'claude-sonnet-4', 290: 'claude-opus-4', 291: 'claude-opus-4',
  333: 'claude-sonnet-4-5', 334: 'claude-sonnet-4-5', 340: 'claude-haiku-4-5', 341: 'claude-haiku-4-5',
  342: 'gpt-oss-120b-medium', 1026: 'claude-opus-4-6', 1035: 'claude-sonnet-4-6',
  1016: 'gemini-3.1-pro', 1036: 'gemini-3.1-pro', 1037: 'gemini-3.1-pro',
  1018: 'gemini-3-flash-preview', 1084: 'gemini-3-flash-preview', 1047: 'gemini-3-flash-preview',
  1020: 'gemini-3.5-flash-medium', 1021: 'gemini-3.1-flash-image', 1050: 'gemini-3.1-flash-lite',
  1071: 'gemini-3.6-flash-high', 1072: 'gemini-3.6-flash-medium', 1073: 'gemini-3.6-flash-low',
  1132: 'gemini-3.5-flash-high', 1133: 'gemini-3.5-flash-high', 1187: 'gemini-3.5-flash-extra-low',
  1196: 'gemini-3.6-flash', 1266: 'gemini-3.6-flash',
  1298: 'gemini-3.7-flash-high', 1299: 'gemini-3.7-flash-medium', 1300: 'gemini-3.7-flash-low', 1301: 'gemini-3.7-flash-tiered',
  1318: 'gemini-3.8-flash-high', 1319: 'gemini-3.8-flash-medium', 1320: 'gemini-3.8-flash-low', 1322: 'gemini-3.8-flash-tiered',
  1402: 'claude-opus-5-5', 1417: 'gemini-4-argon', 1418: 'gemini-4-argon', 1419: 'gemini-4-argon',
  1427: 'gemini-4-carbon', 1437: 'gemini-4-carbon',
  1525: 'gemini-4-hydrogen', 1526: 'gemini-4-hydrogen', 1527: 'gemini-4-hydrogen',
  1532: 'gemini-4-neon', 1533: 'gemini-4-neon',
  1537: 'gemini-pro-orchestrator-neon', 1667: 'gemini-pro-orchestrator', 1669: 'gemini-4-hydrogen-orchestrator',
}

export const antigravityRateModel = (model: string): string => {
  const base = model.replace(/-(?:extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator|trial|n|r)$/, '')
  return /^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model) ? 'gemini-3.5-flash'
    : model === 'gemini-3.7-flash-safety-le' ? 'gemini-3.7-flash'
    : model === 'gemini-pro-orchestrator-neon' ? 'gemini-4-neon'
    : model === 'gemini-pro-orchestrator-g1-pro' ? 'gemini-4-argon'
    : model === 'gemini-pro-orchestrator' ? 'gemini-4-carbon'
    : base === 'gemini-3-flash' ? 'gemini-3-flash-preview' : base
}

const withRateModel = (record: UsageRecord): UsageRecord => {
  const rateModel = antigravityRateModel(record.model)
  return rateModel === record.model ? record : { ...record, rateModel }
}

function modelName(name: string): string {
  if (!name) return ''
  const normalized = name.toLowerCase().replace(/\s*\(([^)]*)\)\s*$/, '-$1').replace(/\s+/g, '-')
  return normalized.startsWith('claude-')
    ? normalized.replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, 'claude-$2-$1').replaceAll('.', '-')
    : normalized
}

const isConcreteModel = (model: string): boolean =>
  /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) && !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)

function rememberModel(models: Map<number, string | null>, id: number, model: string | null): void {
  const previous = models.get(id)
  if (previous === undefined) models.set(id, model)
  else if (previous !== model && (previous === null || model === null || antigravityRateModel(previous) !== antigravityRateModel(model))) {
    models.set(id, null)
  }
}

function metadata(bytes: Uint8Array, step: boolean): ParsedMetadata {
  const root = fields(bytes)
  if (!step && bytesAt(root, 1) === undefined) throw new Error('Missing Antigravity generation metadata')
  const data = step ? root : nested(root, 1), model = step ? nested(data, 24) : data
  const usage = bytesAt(data, step ? 9 : 4)
  const primaryUsage = usage === undefined ? undefined : fields(usage)
  const usages = primaryUsage === undefined ? [] : [primaryUsage]
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error('Invalid retry metadata')
    const retryUsage = bytesAt(fields(retry), 2)
    if (retryUsage !== undefined) usages.push(fields(retryUsage))
  }
  const names = [modelName(textAt(model, step ? 12 : 19)), modelName(textAt(model, step ? 8 : 21))]
  return {
    model: names.find(isConcreteModel) ?? names.find(name => name && !/^model[_-]/.test(name)) ?? '',
    modelId: numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : numberAt(primaryUsage, 1)),
    timestampMs: step ? timestamp(nested(data, 8)) ?? timestamp(nested(data, 1)) : timestamp(nested(nested(data, 9), 4)),
    usages,
  }
}

const blob = (value: unknown): Uint8Array => {
  if (!(value instanceof Uint8Array)) throw new Error('Invalid Antigravity metadata blob')
  return value
}
const isRow = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const asRow = (value: unknown): Record<string, unknown> => {
  if (!isRow(value)) throw new Error('Invalid Antigravity database row')
  return value
}

function usageCandidates(
  sessionId: string, generations: IndexedMetadata[], steps: IndexedMetadata[],
  trajectoryTimestamp: number | null, fallbackTimestamp: number,
): AntigravityCandidate[] {
  const records: AntigravityCandidate[] = []
  const generationModels = new Map(generations.map(({ idx, entry }) => [idx, entry]))
  for (const [source, entries] of [['step', steps], ['generation', generations]] as const) {
    for (const [index, { idx, entry }] of entries.entries()) {
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const modelId = numberAt(usage, 1) || entry.modelId
        const generation = source === 'step' ? generationModels.get(idx) : undefined
        const matches = (item: ParsedMetadata): boolean => modelId === 0 || item.modelId === modelId
        const model = matches(entry) && entry.model ? entry.model : generation && matches(generation) ? generation.model : ''
        const field3 = reportedNumber(usage, 3), field9 = reportedNumber(usage, 9), field10 = reportedNumber(usage, 10)
        const outputTokens = Math.max(numberAt(usage, 3), numberAt(usage, 9) + numberAt(usage, 10))
        const totals: UsageTokenTotals = {
          uncachedInputTokens: numberAt(usage, 2), cachedInputTokens: numberAt(usage, 5),
          cacheCreationTokens: numberAt(usage, 4), outputTokens, reasoningTokens: Math.min(outputTokens, numberAt(usage, 9)),
        }
        const inputReported = [2, 5, 4].every(key => reportedNumber(usage, key) !== undefined)
        const readReported = reportedNumber(usage, 5) !== undefined
        const writeReported = reportedNumber(usage, 4) !== undefined
        const outputReported = field3 !== undefined || (field9 !== undefined && field10 !== undefined)
        if (totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens + outputTokens === 0) continue
        const keys: string[] = []
        for (const key of [11, 12, 7]) { const id = textAt(usage, key); if (id) keys.push(`antigravity:${key}:${id}`) }
        const identity = [...keys].sort()
        records.push({
          record: {
            provider: 'antigravity', sessionId, timestampMs: entry.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp,
            model, totals, reportedCostUsd: null, speed: 'standard',
            dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`,
            monitor: {
              requestDigest: monitorEvidenceDigest('antigravity-request', sessionId,
                ...(identity.length ? identity : [source, String(index), String(usageIndex)])),
              inputReported, readReported, writeReported, outputReported,
            },
          },
          modelId, modelQuality: isConcreteModel(model) ? 4 : model ? 1 : 0, keys,
          timestampQuality: entry.timestampMs !== null ? 2 : trajectoryTimestamp !== null ? 1 : 0,
        })
      }
    }
  }
  return records
}

export function readMetadata(db: AntigravityDb, sessionId: string, fallbackTimestamp: number): AntigravityMetadata {
  const tables = new Set<string>()
  for (const raw of db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()) {
    const name = asRow(raw)['name']
    if (typeof name === 'string') tables.add(name)
  }
  const rows = (table: string, query: string): Iterable<unknown> => tables.has(table) ? db.prepare(query).iterate() : []
  const get = (table: string, query: string, step: boolean): IndexedMetadata[] =>
    Array.from(rows(table, query), raw => { const row = asRow(raw); return { idx: Number(row['idx']), entry: metadata(blob(row['data']), step) } })
  const generations = get('gen_metadata', 'SELECT idx,data FROM gen_metadata ORDER BY idx', false)
  const steps = get('steps', 'SELECT idx,metadata AS data FROM steps ORDER BY idx', true)
  let time: number | null = null
  for (const raw of rows('trajectory_metadata_blob', 'SELECT data FROM trajectory_metadata_blob')) {
    time ??= timestamp(nested(fields(blob(asRow(raw)['data'])), 2))
  }
  const models = new Map<number, string | null>()
  for (const list of [generations, steps]) {
    for (const { entry } of list) if (entry.modelId > 0 && isConcreteModel(entry.model)) rememberModel(models, entry.modelId, entry.model)
  }
  return { models, candidates: usageCandidates(sessionId, generations, steps, time, fallbackTimestamp) }
}

export function combineDatabases(databases: readonly AntigravityMetadata[]): UsageRecord[] {
  const models = new Map<number, string | null>()
  for (const data of databases) for (const [id, model] of data.models) rememberModel(models, id, model)
  const identities = new Map<string, number>(), groups: CandidateGroup[] = []
  const mergeValue = (left: MonitorValue, right: MonitorValue): MonitorValue => {
    if (left === null || right === null) return null
    if (left === undefined) return right
    if (right === undefined) return left
    return left === right ? left : null
  }
  const find = (index: number): number => {
    let root = index
    while (groups[root].parent !== root) root = groups[root].parent
    while (index !== root) { const parent = groups[index].parent; groups[index].parent = root; index = parent }
    return root
  }
  const merge = (left: number, right: number): number => {
    let a = find(left), b = find(right)
    if (a === b) return a
    if (groups[a].size < groups[b].size) [a, b] = [b, a]
    const target = groups[a], source = groups[b]
    const first = target.owner < source.owner ? target : source
    const bestModel = source.modelQuality === target.modelQuality ? first : source.modelQuality > target.modelQuality ? source : target
    const bestTime = source.timestampQuality > target.timestampQuality ||
      (source.timestampQuality === target.timestampQuality && source.record.timestampMs < target.record.timestampMs) ? source : target
    const x = target.record.totals, y = source.record.totals
    for (const key of ['input', 'read', 'write', 'output'] as const) {
      target.monitorValues[key] = mergeValue(target.monitorValues[key], source.monitorValues[key])
    }
    for (const key of source.identityKeys) target.identityKeys.add(key)
    target.record = {
      ...first.record, model: bestModel.record.model, timestampMs: bestTime.record.timestampMs,
      totals: {
        uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
        cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
        cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
        outputTokens: Math.max(x.outputTokens, y.outputTokens),
        reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
      },
    }
    target.timestampQuality = bestTime.timestampQuality; target.modelQuality = bestModel.modelQuality
    target.owner = first.owner; target.size += source.size; source.parent = a
    return a
  }
  for (const data of databases) {
    for (const candidate of data.candidates) {
      const learned = models.get(candidate.modelId), fallback = learned === null ? undefined : MODEL_IDS[candidate.modelId]
      const model = (candidate.modelQuality === 4 ? candidate.record.model : '') || learned || fallback ||
        candidate.record.model || (candidate.modelId > 0 ? `antigravity-model-${candidate.modelId}` : 'antigravity-unknown')
      const index = groups.length
      groups.push({
        ...candidate, record: { ...candidate.record, model },
        modelQuality: candidate.modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : candidate.modelQuality,
        parent: index, size: 1, owner: index,
        identityKeys: new Set(candidate.keys.length ? candidate.keys : [candidate.record.dedupeKey ?? `${index}`]),
        monitorValues: {
          input: candidate.record.monitor?.inputReported ? candidate.record.totals.uncachedInputTokens + candidate.record.totals.cachedInputTokens + candidate.record.totals.cacheCreationTokens : undefined,
          read: candidate.record.monitor?.readReported ? candidate.record.totals.cachedInputTokens : undefined,
          write: candidate.record.monitor?.writeReported ? candidate.record.totals.cacheCreationTokens : undefined,
          output: candidate.record.monitor?.outputReported ? candidate.record.totals.outputTokens : undefined,
        },
      })
      for (const key of candidate.keys) {
        const existing = identities.get(key)
        if (existing !== undefined) merge(index, existing)
        else identities.set(key, index)
      }
    }
  }
  const out: UsageRecord[] = []
  for (let i = 0; i < groups.length; i++) if (groups[i].parent === i) {
    const group = groups[i], values = group.monitorValues
    const totals = group.record.totals
    const finalInput = totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens
    const requestDigest = monitorEvidenceDigest('antigravity-request', group.record.sessionId, ...[...group.identityKeys].sort())
    out.push(withRateModel({ ...group.record, monitor: {
      requestDigest,
      inputReported: typeof values.input === 'number' && values.input === finalInput,
      readReported: typeof values.read === 'number' && values.read === totals.cachedInputTokens,
      writeReported: typeof values.write === 'number' && values.write === totals.cacheCreationTokens,
      outputReported: typeof values.output === 'number' && values.output === totals.outputTokens,
    } }))
  }
  return out
}
