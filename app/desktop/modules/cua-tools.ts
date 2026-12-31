/**
 * companion.cua-tools 插件装配：
 * 为大肥鱼陪伴对话注册 cua__* 桌面操控工具，复用按需拉起的长连接 stdio 会话，
 * 并在返回层通过 cuaRegistry.formatOutput 保护上下文不被原始截图 base64 撑爆。
 */
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { cuaRegistry } from '../../../core/modules/cua/registry.ts'
import { resolveCuaBinary } from '../../shared/cua/driver.ts'
import { createCuaSession, type CuaSession, type CuaSpawnFn, type CuaToolDescriptor } from '../../shared/cua/session.ts'
import { readCuaConfig, type CuaConfig } from '../../shared/cua/store.ts'
import {
  cleanToolSegment,
  createDynamicToolManager,
  uniqueToolName,
  type DynamicToolDefinition,
  type DynamicToolManager,
  type DynamicToolRuntime,
  type ToolExecContext,
} from './tool-registry.ts'

export interface CuaToolsContext {
  readonly resources?: { readonly paths?: { readonly cua?: string } }
  readonly now?: () => number
  readonly spawnImpl?: CuaSpawnFn
  readonly cuaIdleMs?: number
  readonly cuaTimeoutMs?: number
  readonly cuaCacheTtlMs?: number
  readonly logger?: { warn?(...args: unknown[]): void }
}

export function sanitizeCuaToolName(rawName: unknown, usedNames: Set<string> = new Set()): string {
  const part = cleanToolSegment(rawName) || 'tool'
  const base = `${DESKTOP.cua.toolPrefix}${part}`.slice(0, 64)
  return uniqueToolName(base, usedNames)
}

function petFingerprint(config: CuaConfig): string {
  return JSON.stringify({
    backend: config.backend,
    binaryPath: config.binaryPath,
    deliveryMode: config.deliveryMode,
    pet: config.scopes.pet,
  })
}

export async function install(runtime: DynamicToolRuntime, context: CuaToolsContext = {}): Promise<{
  refresh: DynamicToolManager['refresh']
  changed: DynamicToolManager['changed']
  listRegistered: DynamicToolManager['listRegistered']
  close: DynamicToolManager['close']
}> {
  const cuaFile = context.resources?.paths?.cua
  const now = context.now || Date.now
  const spawnImpl = context.spawnImpl
  const idleMs = typeof context.cuaIdleMs === 'number' && Number.isFinite(context.cuaIdleMs)
    ? context.cuaIdleMs
    : DESKTOP.cua.idleSessionMs
  const requestTimeoutMs = typeof context.cuaTimeoutMs === 'number' && Number.isFinite(context.cuaTimeoutMs)
    ? context.cuaTimeoutMs
    : DESKTOP.cua.toolTimeoutMs
  const warn = (...args: unknown[]): void => {
    try { context.logger?.warn?.(...args) } catch { /* ignore */ }
  }

  let session: CuaSession | null = null
  let sessionBinaryPath = ''

  function disposeSession(): void {
    if (session) {
      try { session.close() } catch { /* ignore */ }
      session = null
      sessionBinaryPath = ''
    }
  }

  function ensureSession(binaryPath: string): CuaSession {
    if (session && sessionBinaryPath === binaryPath) return session
    disposeSession()
    sessionBinaryPath = binaryPath
    session = createCuaSession({
      binaryPath,
      idleMs,
      requestTimeoutMs,
      ...(spawnImpl ? { spawnImpl } : {}),
      logger: context.logger,
    })
    return session
  }

  function buildToolDefinition(
    cuaTool: CuaToolDescriptor,
    registeredName: string,
    lifeSignal: AbortSignal,
  ): DynamicToolDefinition {
    const parameters = cuaTool.inputSchema && typeof cuaTool.inputSchema === 'object'
      ? cuaTool.inputSchema
      : { type: 'object', properties: {} }
    return {
      name: registeredName,
      description: [
        `[Cua 桌面操控] ${cuaTool.description || cuaTool.name}`.trim(),
        `原始工具名：${cuaTool.name}。优先使用无障碍树字段（如传 include_screenshot: false），减少不必要的截图。`,
      ].join('\n'),
      parameters,
      output: {
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : cuaRegistry.formatOutput(value) }],
      },
      async execute(args: unknown = {}, exec: ToolExecContext = {}) {
        const latest = readCuaConfig(cuaFile)
        if (!cuaRegistry.isToolEnabled(cuaTool.name, latest, 'pet')) {
          return `桌面操控或工具 ${cuaTool.name} 已在陪伴端关闭，无法调用`
        }
        const binary = resolveCuaBinary(latest)
        if (!binary.found) {
          return '本机未检测到 cua-driver，无法执行桌面操控'
        }
        const signal = exec.signal ? AbortSignal.any([lifeSignal, exec.signal]) : lifeSignal
        const activeSession = ensureSession(binary.path)
        const effectiveArgs = cuaRegistry.applyDeliveryMode(cuaTool.name, args, latest.deliveryMode)
        const result = await activeSession.callTool(cuaTool.name, effectiveArgs, { signal, timeoutMs: requestTimeoutMs })
        return cuaRegistry.formatOutput(result)
      },
    }
  }

  const manager = createDynamicToolManager(runtime, {
    file: cuaFile,
    cacheTtlMs: context.cuaCacheTtlMs,
    now,
    warn,
    logTag: '[desktop/cua]',
    readIdentity: () => petFingerprint(readCuaConfig(cuaFile)),
    async load({ signal }) {
      const config = readCuaConfig(cuaFile)
      const identity = petFingerprint(config)
      const binary = config.scopes.pet.enabled && config.backend === 'driver' ? resolveCuaBinary(config) : null
      if (!binary?.found) {
        disposeSession()
        return { identity, defs: null }
      }
      let rawTools: CuaToolDescriptor[]
      try {
        rawTools = await ensureSession(binary.path).listTools({ signal, timeoutMs: DESKTOP.cua.doctorTimeoutMs })
      } catch (error) {
        warn('[desktop/cua] 拉取 cua-driver 工具失败', error)
        return { identity, defs: null }
      }
      const allowed = cuaRegistry.filterTools(rawTools, config, 'pet')
      const usedNames = new Set<string>()
      return {
        identity,
        defs: allowed.map(tool => buildToolDefinition(tool, sanitizeCuaToolName(tool.name, usedNames), signal)),
      }
    },
    onClose: disposeSession,
  })

  await manager.init()

  return {
    refresh: manager.refresh,
    changed: manager.changed,
    listRegistered: manager.listRegistered,
    close: manager.close,
  }
}
