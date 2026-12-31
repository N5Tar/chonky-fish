/**
 * Cua 桌面操控策略纯算法（无 IO、无宿主依赖）。
 * 负责配置归一化、工作台 Codex 冲突决策、工具过滤、后台投递参数补齐与多模态输出保护。
 */

export type CuaBackendId = 'driver' | 'sandbox'
export type CuaDeliveryMode = 'background' | 'foreground'
export type CuaCodexPolicy = 'auto' | 'prefer_cua'
export type CuaScope = 'work' | 'pet'

export interface CuaScopeConfig {
  readonly enabled: boolean
  readonly disabledTools: readonly string[]
}

export interface CuaConfig {
  readonly schema: number
  readonly backend: CuaBackendId
  readonly binaryPath: string
  readonly deliveryMode: CuaDeliveryMode
  readonly codexPolicy: CuaCodexPolicy
  readonly scopes: {
    readonly work: CuaScopeConfig
    readonly pet: CuaScopeConfig
  }
}

export interface CuaScopeConfigLike {
  readonly enabled?: boolean
  readonly disabledTools?: readonly string[]
}

export interface CuaConfigLike {
  readonly scopes?: Partial<Record<CuaScope, CuaScopeConfigLike>>
}

export interface CuaPolicyLimits {
  readonly schema?: number
  readonly maxBinaryPathChars?: number
  readonly maxDisabledTools?: number
}

export interface CuaToolLike {
  readonly name?: unknown
}

export interface CuaNativeInventoryEntry {
  readonly computer?: unknown
  readonly enabled?: unknown
}

export type WorkCuaAttachmentReason =
  | 'work_scope_disabled'
  | 'backend_unsupported'
  | 'binary_unavailable'
  | 'codex_native_computer'
  | 'ready'

export interface WorkCuaAttachmentDecision {
  readonly attach: boolean
  readonly reason: WorkCuaAttachmentReason
}

export interface ResolveWorkCuaAttachmentInput {
  readonly config?: unknown
  readonly provider?: string
  readonly nativeInventory?: readonly CuaNativeInventoryEntry[]
  readonly binaryAvailable?: boolean
}

export interface FormatCuaOutputOptions {
  readonly maxImageBytes?: number
  readonly maxOutputChars?: number
}

const TOOL_NAME_RE = /^[a-zA-Z0-9_.:-]{1,128}$/
const BAD_BINARY_PATH_RE = /[\r\n\0]/
const WS_TEST_RE = /\s/
const WS_RUN_RE = /\s+/g
const EQUALS_CODE = 61
const TRUNCATED_SUFFIX = '\n…（输出过长已截断）'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

const isUnknownArray = (value: unknown): value is readonly unknown[] => Array.isArray(value)
const isArrayOf = <T>(value: readonly T[] | null | undefined): value is readonly T[] => Array.isArray(value)

function readBackend(value: unknown, fallback: CuaBackendId): CuaBackendId {
  return value === 'driver' || value === 'sandbox' ? value : fallback
}

function readDeliveryMode(value: unknown, fallback: CuaDeliveryMode): CuaDeliveryMode {
  return value === 'background' || value === 'foreground' ? value : fallback
}

function readCodexPolicy(value: unknown, fallback: CuaCodexPolicy): CuaCodexPolicy {
  return value === 'auto' || value === 'prefer_cua' ? value : fallback
}

function isWhitespaceCode(code: number): boolean {
  if (code <= 32) return code === 32 || (code >= 9 && code <= 13)
  if (code < 0xa0) return false
  return code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f ||
    code === 0x3000 || code === 0xfeff
}

function normalizeDisabledTools(raw: unknown, fallback: readonly string[], maxCount: number): string[] {
  const list: readonly unknown[] = Array.isArray(raw) ? raw : fallback
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const name = item.trim()
    if (!name || !TOOL_NAME_RE.test(name) || seen.has(name)) continue
    seen.add(name)
    out.push(name)
    if (out.length >= maxCount) break
  }
  return out
}

function normalizeScope(raw: unknown, fallback: CuaScopeConfig, maxDisabledTools: number): CuaScopeConfig {
  const source = isPlainObject(raw) ? raw : {}
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : fallback.enabled,
    disabledTools: normalizeDisabledTools(source.disabledTools, fallback.disabledTools, maxDisabledTools),
  }
}

export function normalizeCuaConfig(raw: unknown, defaults: CuaConfig, limits?: CuaPolicyLimits): CuaConfig {
  const source = isPlainObject(raw) ? raw : {}
  const scopes = isPlainObject(source.scopes) ? source.scopes : {}
  const maxPath = limits?.maxBinaryPathChars || 1024
  const maxDisabled = limits?.maxDisabledTools || 128
  const rawBinary = typeof source.binaryPath === 'string' ? source.binaryPath.trim() : ''
  const binaryPath = rawBinary.length <= maxPath && !BAD_BINARY_PATH_RE.test(rawBinary) ? rawBinary : ''
  const backend = readBackend(source.backend, defaults.backend)
  const deliveryMode = readDeliveryMode(source.deliveryMode, defaults.deliveryMode)
  const codexPolicy = readCodexPolicy(source.codexPolicy, defaults.codexPolicy)
  return {
    schema: limits?.schema || defaults.schema,
    backend,
    binaryPath,
    deliveryMode,
    codexPolicy,
    scopes: {
      work: normalizeScope(scopes.work, defaults.scopes.work, maxDisabled),
      pet: normalizeScope(scopes.pet, defaults.scopes.pet, maxDisabled),
    },
  }
}

export function isCuaToolEnabled(toolName: unknown, config: CuaConfigLike | null | undefined, scope: CuaScope): boolean {
  const entry = config?.scopes?.[scope]
  if (!entry?.enabled || typeof toolName !== 'string') return false
  const name = toolName.trim()
  if (!name) return false
  return !entry.disabledTools?.includes(name)
}

export function filterCuaTools<T extends CuaToolLike>(
  tools: readonly T[] | null | undefined,
  config: CuaConfigLike | null | undefined,
  scope: CuaScope,
): T[] {
  const entry = config?.scopes?.[scope]
  if (!isArrayOf(tools) || !entry?.enabled) return []
  const disabledList = entry.disabledTools
  if (!disabledList || disabledList.length === 0) {
    return tools.filter((tool): tool is T => Boolean(tool) && typeof tool === 'object' && typeof tool.name === 'string')
  }
  const disabled = new Set(disabledList)
  return tools.filter((tool): tool is T => Boolean(tool) && typeof tool === 'object' && typeof tool.name === 'string' && !disabled.has(tool.name))
}

export function resolveWorkCuaAttachment({
  config,
  provider,
  nativeInventory = [],
  binaryAvailable = false,
}: ResolveWorkCuaAttachmentInput): WorkCuaAttachmentDecision {
  const cfg = isPlainObject(config) ? config : null
  const scopes = cfg && isPlainObject(cfg.scopes) ? cfg.scopes : null
  const work = scopes && isPlainObject(scopes.work) ? scopes.work : null
  if (!work?.enabled) {
    return { attach: false, reason: 'work_scope_disabled' }
  }
  if (cfg?.backend !== 'driver') {
    return { attach: false, reason: 'backend_unsupported' }
  }
  if (!binaryAvailable) {
    return { attach: false, reason: 'binary_unavailable' }
  }
  if (provider === 'codex' && cfg.codexPolicy === 'auto') {
    const hasNativeComputer = isArrayOf(nativeInventory) && nativeInventory.some(item => item?.computer && item?.enabled)
    if (hasNativeComputer) {
      return { attach: false, reason: 'codex_native_computer' }
    }
  }
  return { attach: true, reason: 'ready' }
}

export function injectDeliveryMode(
  toolName: unknown,
  args: unknown,
  deliveryMode: unknown,
  supportedTools?: ReadonlySet<string>,
): Record<string, unknown> {
  const input = isPlainObject(args) ? { ...args } : {}
  if (deliveryMode !== 'background' || typeof toolName !== 'string') return input
  if (!supportedTools?.has(toolName)) return input
  if (typeof input.delivery_mode === 'string' && input.delivery_mode.trim()) return input
  input.delivery_mode = 'background'
  return input
}

// Use V8's native whitespace scan fast path; when whitespace exists, sum run lengths without allocating a 900KB copy.
function estimateBase64Bytes(data: unknown): number {
  if (typeof data !== 'string' || !data) return 0
  let nonWsLen = data.length
  let last1 = 0
  let last2 = 0
  if (!WS_TEST_RE.test(data)) {
    last1 = data.charCodeAt(nonWsLen - 1)
    if (nonWsLen >= 2) last2 = data.charCodeAt(nonWsLen - 2)
  } else {
    let wsLen = 0
    WS_RUN_RE.lastIndex = 0
    for (let match: RegExpExecArray | null; (match = WS_RUN_RE.exec(data));) {
      wsLen += match[0].length
    }
    nonWsLen -= wsLen
    for (let i = data.length - 1; i >= 0 && last2 === 0; i--) {
      const code = data.charCodeAt(i)
      if (isWhitespaceCode(code)) continue
      if (last1 === 0) last1 = code
      else last2 = code
    }
  }
  const padding = last1 === EQUALS_CODE ? (last2 === EQUALS_CODE ? 2 : 1) : 0
  return Math.max(0, Math.floor((nonWsLen * 3) / 4) - padding)
}

function safeJsonStringify(value: unknown, space?: number): string {
  try {
    return JSON.stringify(value, null, space) ?? ''
  } catch {
    return ''
  }
}

function clipOutput(text: string, maxOutputChars: number): string {
  return text.length > maxOutputChars ? text.slice(0, maxOutputChars) + TRUNCATED_SUFFIX : text
}

export function formatCuaToolOutput(
  result: unknown,
  { maxImageBytes = 512 * 1024, maxOutputChars = 16000 }: FormatCuaOutputOptions = {},
): string {
  if (result == null) return ''
  if (typeof result === 'string') return clipOutput(result, maxOutputChars)
  if (typeof result !== 'object') return clipOutput(safeJsonStringify(result), maxOutputChars)
  const parts: string[] = []
  const content = 'content' in result ? result.content : undefined
  if (isUnknownArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const blockType = 'type' in block ? block.type : undefined
      if (blockType === 'text' && 'text' in block && typeof block.text === 'string') {
        parts.push(block.text)
      } else if (blockType === 'resource' && 'resource' in block && block.resource && typeof block.resource === 'object') {
        if ('text' in block.resource && typeof block.resource.text === 'string') parts.push(block.resource.text)
      } else if (blockType === 'image') {
        const bytes = estimateBase64Bytes('data' in block ? block.data : undefined)
        const kb = Math.max(1, Math.round(bytes / 1024))
        const rawMime = 'mimeType' in block ? block.mimeType : undefined
        const mime = typeof rawMime === 'string' && rawMime ? rawMime : 'image/png'
        parts.push(bytes > maxImageBytes
          ? `[已省略超大桌面截图（约 ${kb} KB，${mime}），请优先使用无障碍树并传 include_screenshot: false]`
          : `[已捕获桌面截图（约 ${kb} KB，${mime}）；文本工具通道已剥离原始图片字节，请优先使用无障碍树字段]`)
      } else {
        const serialized = safeJsonStringify(block)
        if (serialized) parts.push(serialized)
      }
    }
  }
  const structuredContent = 'structuredContent' in result ? result.structuredContent : undefined
  if (!parts.length && structuredContent !== undefined) {
    const serialized = safeJsonStringify(structuredContent, 2)
    if (serialized) parts.push(serialized)
  }
  const body = clipOutput(parts.length ? parts.join('\n') : safeJsonStringify(result), maxOutputChars)
  return 'isError' in result && result.isError ? `桌面操控工具返回错误：\n${body}` : body
}
