// One catalog. The caller supplies its surface, never an arbitrary project or CLI.
import { GOOGLE_MCP_BY_ID, type McpScope } from '../connections/presets.ts'
import { isPlainObject, type CodedStatusError } from '../http/json-body.ts'
import {
  cleanServer,
  cleanServers,
  publicServer,
  serverEnabled,
  updateMcpDocument,
  type McpServer,
  type McpServerLike,
  type PublicMcpServer,
} from './store.ts'

export interface ScopedMcpServer extends PublicMcpServer {
  readonly enabled: boolean
  readonly google: boolean
  readonly shared: boolean
  readonly disabledTools: readonly string[]
}

const other = (scope: McpScope): McpScope => (scope === 'work' ? 'pet' : 'work')

function fail(message: string): never {
  const error: CodedStatusError = Object.assign(new Error(message), { status: 400 })
  throw error
}

function sameArgs(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export function scopedServer(server: McpServerLike & { readonly id: string }, scope: McpScope): ScopedMcpServer {
  const { workEnabled: _workEnabled, workDisabledTools, ...row } = publicServer(server)
  return {
    ...row,
    enabled: serverEnabled(server, scope),
    google: GOOGLE_MCP_BY_ID.has(row.id),
    shared: serverEnabled(server, other(scope)),
    disabledTools: (scope === 'work' ? workDisabledTools : row.disabledTools) ?? [],
  }
}

function customServer(input: unknown, previous?: McpServer): McpServer {
  if (!input || typeof input !== 'object') fail('请填写服务配置')
  const name = 'name' in input ? input.name : undefined
  const command = 'command' in input ? input.command : undefined
  const args = 'args' in input ? input.args : undefined
  const env = 'env' in input ? input.env : undefined
  const headers = 'headers' in input ? input.headers : undefined
  const url = ('url' in input ? input.url : undefined) ?? ('serverUrl' in input ? input.serverUrl : undefined)
  if (Boolean(command) === Boolean(url)) fail('请指定一个命令或 HTTP 地址')
  if (args != null && (!Array.isArray(args) || args.some((v: unknown) => typeof v !== 'string'))) fail('参数应为字符串数组')
  const server = cleanServer({
    id: previous?.id,
    name,
    command,
    args,
    env,
    headers,
    url,
    transport: command ? 'stdio' : 'http',
  })
  if (!server) fail('请检查服务名称、地址、参数和变量格式')
  if (!previous) return server
  if (GOOGLE_MCP_BY_ID.has(previous.id)) fail('Google 服务由登录授权管理')
  const same = previous.transport === server.transport && previous.url === server.url &&
    previous.command === server.command && sameArgs(previous.args, server.args)
  if (same) {
    if (command && previous.env && env == null) server.env = previous.env
    else if (!command && previous.headers && headers == null) server.headers = previous.headers
  }
  return {
    ...server,
    enabled: previous.enabled,
    workEnabled: previous.workEnabled,
    disabledTools: previous.disabledTools,
    workDisabledTools: previous.workDisabledTools,
  }
}

// Modify just one row against the latest document. A stale window cannot undo
// another window's toggle, tool exclusions or OAuth renewal.
export function changeServers(file: string, scope: McpScope, rawInput: unknown): void {
  if (!rawInput || typeof rawInput !== 'object') fail('未知 MCP 设置操作')
  const input = rawInput
  updateMcpDocument(file, document => {
    const rows = cleanServers(document.servers)
    const id = 'id' in input ? input.id : undefined
    const action = 'action' in input ? input.action : undefined
    const current = rows.find(row => row.id === id)
    if (id != null && !current) fail('服务已移除，请刷新')
    const key = scope === 'work' ? 'workEnabled' : 'enabled'
    const toolsKey = scope === 'work' ? 'workDisabledTools' : 'disabledTools'
    const existingNames = new Set(rows.map(row => row.name))
    function insert(data: unknown): void {
      const server = customServer(data)
      if (existingNames.has(server.name)) fail('已有同名服务，请直接启用或更换名称')
      existingNames.add(server.name)
      rows.push({ ...server, enabled: scope === 'pet', workEnabled: scope === 'work' })
    }
    if (action === 'import') {
      const config = 'config' in input && input.config && typeof input.config === 'object' ? input.config : undefined
      const items = (config && 'mcpServers' in config ? config.mcpServers : undefined)
        ?? (config && 'mcp_servers' in config ? config.mcp_servers : undefined)
      if (!isPlainObject(items)) fail('需要包含 mcpServers 的 JSON 对象')
      const keys = Object.keys(items)
      if (!keys.length) fail('需要包含 mcpServers 的 JSON 对象')
      for (const name of keys) {
        const entry = items[name]
        insert({ ...(entry && typeof entry === 'object' ? entry : {}), name })
      }
    } else if (action === 'save' && !current) {
      insert('server' in input ? input.server : undefined)
    } else if (!current) {
      fail('请指定服务')
    } else if (action === 'save') {
      const next = customServer('server' in input ? input.server : undefined, current)
      if (rows.some(row => row !== current && row.name === next.name)) fail('已有同名服务')
      rows[rows.indexOf(current)] = next
    } else if (action === 'remove') {
      if (serverEnabled(current, other(scope))) fail('另一端仍在使用该服务，可在这里停用')
      if (GOOGLE_MCP_BY_ID.has(current.id)) fail('请先解除 Google 授权')
      rows.splice(rows.indexOf(current), 1)
    } else if (action === 'toggle' && 'enabled' in input && typeof input.enabled === 'boolean') {
      current[key] = input.enabled
    } else if (
      action === 'tool' &&
      'name' in input && typeof input.name === 'string' &&
      'enabled' in input && typeof input.enabled === 'boolean'
    ) {
      const names = new Set(current[toolsKey])
      if (input.enabled) names.delete(input.name)
      else names.add(input.name)
      current[toolsKey] = [...names]
    } else {
      fail('未知 MCP 设置操作')
    }
    return { write: true, document: { ...document, servers: cleanServers(rows) }, value: undefined }
  })
}
