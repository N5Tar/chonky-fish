/**
 * 桌面版外部 MCP 工具装配：从 resources.paths.mcp 读取用户已配置的 HTTP / stdio 服务，
 * 清洗工具名并注册给鱼鱼（mcp__<server>__<tool>）。Google 服务自动带 OAuth 令牌并在过期时刷新。
 */
import { createHash } from 'node:crypto'
import { callMcpTool, listMcpTools } from '../../shared/mcp/client.js'
import { resolveServerWithAuth } from '../../shared/mcp/auth.js'
import { petIdentity } from '../../shared/mcp/algorithms/identity.js'
import { listServers, serverEnabled, toolEnabled } from '../../shared/mcp/store.js'
import { cleanToolSegment, createDynamicToolManager, uniqueToolName } from './tool-registry.js'

const DEFAULT_SERVER_TIMEOUT_MS = 10_000

export function sanitizeMcpToolName(server, toolName, usedNames = new Set()) {
  const rawSeed = `${server?.id || server?.name || 'server'}:${toolName || 'tool'}`
  const hash = createHash('sha256').update(rawSeed).digest('hex').slice(0, 6)
  const serverPart = cleanToolSegment(server?.name) || cleanToolSegment(server?.id) || `s_${hash}`
  const toolPart = cleanToolSegment(toolName) || `t_${hash}`
  let base = `mcp__${serverPart}__${toolPart}`.replace(/[^a-zA-Z0-9_-]/g, '_')
  if (base.length > 64) {
    base = `${base.slice(0, 57)}_${hash}`
  }
  return uniqueToolName(base, usedNames)
}

function formatMcpCallResult(result) {
  if (result == null) return ''
  if (typeof result === 'string') return result
  const parts = []
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      } else if (block.type === 'resource' && block.resource?.text) {
        parts.push(String(block.resource.text))
      } else {
        try { parts.push(JSON.stringify(block)) } catch { /* ignore */ }
      }
    }
  }
  if (!parts.length && result.structuredContent !== undefined) {
    try { parts.push(JSON.stringify(result.structuredContent, null, 2)) } catch { /* ignore */ }
  }
  const body = parts.length ? parts.join('\n') : JSON.stringify(result)
  return result.isError ? `MCP 工具返回错误：\n${body}` : body
}

function withTimeoutSignal(externalSignal, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('MCP 请求超时')), timeoutMs)
  timer.unref?.()
  const onAbort = () => controller.abort(externalSignal.reason)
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

export async function install(runtime, context = {}) {
  const mcpFile = context.resources?.paths?.mcp
  const fetchImpl = context.fetchImpl || fetch
  const spawnImpl = context.spawnImpl
  const now = context.now || Date.now
  const serverTimeoutMs = Number.isFinite(context.mcpServerTimeoutMs) && context.mcpServerTimeoutMs > 0
    ? context.mcpServerTimeoutMs
    : DEFAULT_SERVER_TIMEOUT_MS
  const warn = (...args) => {
    try { context.logger?.warn?.(...args) } catch { /* ignore */ }
  }

  function buildToolDefinition(serverMeta, mcpTool, registeredName, lifeSignal) {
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
      async execute(args = {}, exec = {}) {
        const currentServers = mcpFile ? listServers(mcpFile) : []
        const latest = currentServers.find(item => item.id === serverMeta.id)
        if (!serverEnabled(latest, 'pet') || !toolEnabled(latest, mcpTool.name)) return `MCP 服务 ${serverMeta.name} 已断开，无法调用`
        const signal = exec?.signal ? AbortSignal.any([lifeSignal, exec.signal]) : lifeSignal
        const timeout = withTimeoutSignal(signal, serverTimeoutMs)
        try {
          const auth = await resolveServerWithAuth(latest, { mcpFile, fetchImpl, now, signal: timeout.signal })
          if (!auth.ok) return `MCP 服务 ${serverMeta.name} 尚未登录，无法调用`
          timeout.signal.throwIfAborted()
          const result = await callMcpTool(auth.server, mcpTool.name, args, {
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
      const identity = mcpFile ? petIdentity(servers) : undefined
      if (!servers.length) return { identity, defs: null }

      const settled = await Promise.allSettled(servers.map(async server => {
        if (!serverEnabled(server, 'pet')) return { server, tools: [], skipped: true }
        const timeout = withTimeoutSignal(signal, serverTimeoutMs)
        try {
          const auth = await resolveServerWithAuth(server, { mcpFile, fetchImpl, now, signal: timeout.signal })
          if (!auth.ok) return { server, tools: [], skipped: true }
          timeout.signal.throwIfAborted()
          const tools = await listMcpTools(auth.server, {
            fetchImpl,
            ...(spawnImpl ? { spawnImpl } : {}),
            signal: timeout.signal,
          })
          return { server, tools }
        } finally {
          timeout.cleanup()
        }
      }))

      const usedNames = new Set()
      const defs = []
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
