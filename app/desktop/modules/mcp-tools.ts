/**
 * 桌面版外部 MCP 工具装配：从 resources.paths.mcp 读取用户已配置的 HTTP / stdio 服务，
 * 清洗工具名并注册给鱼鱼（mcp__<server>__<tool>）。Google 服务自动带 OAuth 令牌并在过期时刷新。
 */
import type { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { petIdentity } from '../../shared/mcp/algorithms/identity.ts'
import { resolveServerWithAuth } from '../../shared/mcp/auth.ts'
import { callMcpTool, listMcpTools } from '../../shared/mcp/client.ts'
import { listServers, serverEnabled, toolEnabled } from '../../shared/mcp/store.ts'
import {
  cleanToolSegment,
  createDynamicToolManager,
  uniqueToolName,
  type DynamicToolDefinition,
  type DynamicToolManager,
  type DynamicToolRuntime,
  type ToolExecContext,
} from './tool-registry.ts'

const DEFAULT_SERVER_TIMEOUT_MS = 10_000

export interface McpServerMeta {
  readonly id?: string
  readonly name?: string
}

export interface McpRemoteTool {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: object | null
}

export interface McpInstallContext {
  readonly resources?: { readonly paths?: { readonly mcp?: string } }
  readonly fetchImpl?: typeof fetch
  readonly spawnImpl?: typeof spawn
  readonly now?: () => number
  readonly mcpServerTimeoutMs?: number
  readonly mcpCacheTtlMs?: number
  readonly logger?: { warn?(...args: unknown[]): void }
}

interface McpContentBlock {
  readonly type?: unknown
  readonly text?: unknown
  readonly resource?: { readonly text?: unknown } | null
}

interface McpCallResultLike {
  readonly content?: unknown
  readonly structuredContent?: unknown
  readonly isError?: unknown
}

function asObject(value: unknown): object | null {
  return value !== null && typeof value === 'object' ? value : null
}

export function sanitizeMcpToolName(server: McpServerMeta | null | undefined, toolName: string, usedNames: Set<string> = new Set()): string {
  const rawSeed = `${server?.id || server?.name || 'server'}:${toolName || 'tool'}`
  const hash = createHash('sha256').update(rawSeed).digest('hex').slice(0, 6)
  const serverPart = cleanToolSegment(server?.name) || cleanToolSegment(server?.id) || `s_${hash}`
  const toolPart = cleanToolSegment(toolName) || `t_${hash}`
  // cleanToolSegment and `s_`/`t_` fallbacks only emit [a-zA-Z0-9_-].
  let base = `mcp__${serverPart}__${toolPart}`
  if (base.length > 64) {
    base = `${base.slice(0, 57)}_${hash}`
  }
  return uniqueToolName(base, usedNames)
}

function formatMcpCallResult(result: unknown): string {
  if (result == null) return ''
  if (typeof result === 'string') return result
  const record: McpCallResultLike | null = asObject(result)
  if (!record) return JSON.stringify(result)
  const parts: string[] = []
  if (Array.isArray(record.content)) {
    for (const rawBlock of record.content) {
      if (!rawBlock || typeof rawBlock !== 'object') continue
      const block: McpContentBlock = rawBlock
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      } else if (block.type === 'resource' && block.resource?.text) {
        parts.push(String(block.resource.text))
      } else {
        try { parts.push(JSON.stringify(block)) } catch { /* ignore */ }
      }
    }
  }
  if (!parts.length && record.structuredContent !== undefined) {
    try { parts.push(JSON.stringify(record.structuredContent, null, 2)) } catch { /* ignore */ }
  }
  const body = parts.length ? parts.join('\n') : JSON.stringify(result)
  return record.isError ? `MCP 工具返回错误：\n${body}` : body
}

function withTimeoutSignal(externalSignal: AbortSignal | undefined, timeoutMs: number): {
  readonly signal: AbortSignal
  cleanup(): void
} {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('MCP 请求超时')), timeoutMs)
  timer.unref?.()
  const onAbort = (): void => controller.abort(externalSignal?.reason)
  if (externalSignal) {
    if (externalSignal.aborted) onAbort()
    else externalSignal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer)
      if (externalSignal) externalSignal.removeEventListener('abort', onAbort)
    },
  }
}

export async function install(runtime: DynamicToolRuntime, context: McpInstallContext = {}): Promise<{
  refresh: DynamicToolManager['refresh']
  changed: DynamicToolManager['changed']
  listRegistered: DynamicToolManager['listRegistered']
  close: DynamicToolManager['close']
}> {
  const mcpFile = context.resources?.paths?.mcp
  const fetchImpl = context.fetchImpl || fetch
  const spawnImpl = context.spawnImpl
  const now = context.now || Date.now
  const serverTimeoutMs = typeof context.mcpServerTimeoutMs === 'number' && Number.isFinite(context.mcpServerTimeoutMs) && context.mcpServerTimeoutMs > 0
    ? context.mcpServerTimeoutMs
    : DEFAULT_SERVER_TIMEOUT_MS
  const warn = (...args: unknown[]): void => {
    try { context.logger?.warn?.(...args) } catch { /* ignore */ }
  }

  function buildToolDefinition(
    serverMeta: McpServerMeta & { readonly id?: string; readonly name?: string },
    mcpTool: McpRemoteTool,
    registeredName: string,
    lifeSignal: AbortSignal,
  ): DynamicToolDefinition {
    const parameters = mcpTool.inputSchema && typeof mcpTool.inputSchema === 'object'
      ? mcpTool.inputSchema
      : { type: 'object', properties: {} }
    return {
      name: registeredName,
      description: [
        `[MCP:${serverMeta.name}] ${mcpTool.description || mcpTool.name}`.trim(),
        `原始工具名：${mcpTool.name}`,
      ].join('\n'),
      parameters,
      output: {
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : formatMcpCallResult(value) }],
      },
      async execute(args: unknown = {}, exec: ToolExecContext = {}) {
        const currentServers = mcpFile ? listServers(mcpFile) : []
        const latest = currentServers.find(item => item.id === serverMeta.id)
        if (!latest || !serverEnabled(latest, 'pet') || !toolEnabled(latest, mcpTool.name)) {
          return `MCP 服务 ${serverMeta.name} 已断开，无法调用`
        }
        const signal = exec.signal ? AbortSignal.any([lifeSignal, exec.signal]) : lifeSignal
        const timeout = withTimeoutSignal(signal, serverTimeoutMs)
        try {
          const auth = await resolveServerWithAuth(latest, { mcpFile, fetchImpl, now, signal: timeout.signal })
          if (!auth.ok) return `MCP 服务 ${serverMeta.name} 尚未登录，无法调用`
          timeout.signal.throwIfAborted()
          const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
          const result: unknown = await callMcpTool(auth.server, mcpTool.name, safeArgs, {
            fetchImpl,
            ...(spawnImpl ? { spawnImpl } : {}),
            signal: timeout.signal,
          })
          return formatMcpCallResult(result)
        } finally {
          timeout.cleanup()
        }
      },
    }
  }

  const manager = createDynamicToolManager(runtime, {
    file: mcpFile,
    cacheTtlMs: context.mcpCacheTtlMs,
    now,
    warn,
    logTag: '[desktop/mcp]',
    readIdentity: () => (mcpFile ? petIdentity(listServers(mcpFile)) : undefined),
    async load({ signal }) {
      const servers = mcpFile ? listServers(mcpFile) : []
      const identity: string | undefined = mcpFile ? petIdentity(servers) : undefined
      if (!servers.length) return { identity, defs: null }

      const settled = await Promise.allSettled(servers.map(async server => {
        if (!serverEnabled(server, 'pet')) return { server, tools: [] as McpRemoteTool[], skipped: true }
        const timeout = withTimeoutSignal(signal, serverTimeoutMs)
        try {
          const auth = await resolveServerWithAuth(server, { mcpFile, fetchImpl, now, signal: timeout.signal })
          if (!auth.ok) return { server, tools: [] as McpRemoteTool[], skipped: true }
          timeout.signal.throwIfAborted()
          const tools: McpRemoteTool[] = await listMcpTools(auth.server, {
            fetchImpl,
            ...(spawnImpl ? { spawnImpl } : {}),
            signal: timeout.signal,
          })
          return { server, tools }
        } finally {
          timeout.cleanup()
        }
      }))

      const usedNames = new Set<string>()
      const defs: DynamicToolDefinition[] = []
      settled.forEach((entry, index) => {
        const server = servers[index]
        if (entry.status === 'rejected') {
          warn(`[desktop/mcp] 服务 ${server.name || server.id} 工具刷新失败`, entry.reason)
          return
        }
        for (const tool of entry.value.tools) {
          if (!toolEnabled(server, tool.name)) continue
          defs.push(buildToolDefinition(server, tool, sanitizeMcpToolName(server, tool.name, usedNames), signal))
        }
      })
      return { identity, defs }
    },
  })

  await manager.init()

  return {
    refresh: manager.refresh,
    changed: manager.changed,
    listRegistered: manager.listRegistered,
    close: manager.close,
  }
}
