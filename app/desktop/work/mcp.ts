import { fileURLToPath } from 'node:url'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { listServers, serverEnabled } from '../../shared/mcp/store.ts'
import { endpoint, workDeclarations } from '../../shared/mcp/algorithms/identity.ts'
import { isComputerServer } from './algorithms/codex-computer.ts'
import { providerNames } from './drivers.ts'

export type NativeMcpProvider = keyof typeof DESKTOP.mcp.native

export interface McpRuntimeLike {
  readonly homePath?: string
  readonly env?: {
    readonly CODEX_HOME?: string
    readonly GROK_HOME?: string
  }
  readonly args?: readonly string[]
}

export interface McpInventoryEntry {
  readonly name: string
  readonly enabled: boolean
  readonly endpoint?: string | null
  readonly computer: boolean
}

export interface NativeMcpService {
  readonly name: string
  readonly enabled: boolean
  readonly provider: string
}

export type WorkMcpServerPlan = {
  readonly name: string
  readonly command: string
  readonly args: string[]
  readonly env: string[]
}

const bridge = fileURLToPath(new URL('./mcp-bridge.ts', import.meta.url))
const NATIVE_PROVIDERS: readonly NativeMcpProvider[] = ['codex', 'agy', 'cursor', 'grok']
const isNativeProvider = (provider: string): provider is NativeMcpProvider =>
  Object.hasOwn(DESKTOP.mcp.native, provider)

// Only inspect local declarations. Do not start a CLI, call a model, or send
// any command, credential or endpoint from the native config to the WebView.
function inventory(provider: string, cwd: string | null | undefined, runtime: McpRuntimeLike | null | undefined, home: string): McpInventoryEntry[] {
  if (!isNativeProvider(provider)) return []
  const spec = DESKTOP.mcp.native[provider]
  const root = provider === 'codex' ? runtime?.homePath || runtime?.env?.CODEX_HOME || process.env.CODEX_HOME
    : provider === 'grok' ? runtime?.env?.GROK_HOME || process.env.GROK_HOME : null
  const files = [root && 'file' in spec ? join(root, spec.file) : join(home, spec.home)]
  if (cwd) files.push(join(cwd, spec.project))
  const rows = new Map<string, McpInventoryEntry>()
  for (const file of files) {
    try {
      const stat = statSync(file)
      if (!stat.isFile() || stat.size > DESKTOP.mcp.maxConfigBytes) continue
      const text = readFileSync(file, 'utf8')
      const parsed: unknown = file.endsWith('.toml') ? parse(text) : JSON.parse(text)
      if (!parsed || typeof parsed !== 'object') continue
      const servers: unknown = ('mcp_servers' in parsed && parsed.mcp_servers != null)
        ? parsed.mcp_servers
        : ('mcpServers' in parsed ? parsed.mcpServers : undefined)
      if (servers && typeof servers === 'object') {
        for (const [name, item] of Object.entries(servers)) {
          if (!item || typeof item !== 'object') continue
          const enabled = (!('enabled' in item) || item.enabled !== false) && !('disabled' in item && item.disabled)
          rows.set(name, {
            name,
            enabled,
            endpoint: endpoint(item) as string | null,
            computer: provider === 'codex' && isComputerServer(name),
          })
        }
      }
      if (provider === 'codex' && 'plugins' in parsed && parsed.plugins && typeof parsed.plugins === 'object') {
        for (const [name, plugin] of Object.entries(parsed.plugins)) {
          if (isComputerServer(name.split('@')[0]) && plugin && typeof plugin === 'object' && 'enabled' in plugin && plugin.enabled) {
            rows.set(name, { name, computer: true, enabled: true })
          }
        }
      }
    } catch { /* Optional config files are owned by the CLI. */ }
  }
  return [...rows.values()]
}

export function workMcpInventory(
  provider: string,
  cwd: string | null | undefined,
  runtime: McpRuntimeLike | null | undefined,
  home = homedir(),
): McpInventoryEntry[] {
  return inventory(provider, cwd, runtime, home)
}

export function nativeServices(home = homedir()): NativeMcpService[] {
  return NATIVE_PROVIDERS.flatMap(provider =>
    inventory(provider, null, null, home).map(({ name, enabled }) => ({ name, enabled, provider: providerNames[provider] })))
}

export function workMcpPlan(
  file: string,
  provider: string,
  cwd: string | null | undefined,
  runtime: McpRuntimeLike | null | undefined,
  home = homedir(),
): WorkMcpServerPlan[] {
  const servers = listServers(file)
  const enabled = servers.filter(server => serverEnabled(server, 'work'))
  if (!enabled.length) return []
  const native = inventory(provider, cwd, runtime, home)
  const declarations: readonly { readonly key: string; readonly identity: string }[] = workDeclarations(enabled, native)
  return declarations.map(({ key, identity }) => ({
    name: key, command: process.execPath, args: [bridge, file, identity], env: [],
  }))
}

export function withMcpOverrides<T extends McpRuntimeLike | undefined>(
  runtime: T,
  servers: readonly Pick<WorkMcpServerPlan, 'name' | 'command' | 'args'>[],
): T extends undefined ? { args: string[] } : T & { args: string[] }
export function withMcpOverrides(
  runtime: McpRuntimeLike | undefined,
  servers: readonly Pick<WorkMcpServerPlan, 'name' | 'command' | 'args'>[],
): McpRuntimeLike | undefined {
  if (!servers.length) return runtime
  const args = [...(runtime?.args ?? [])]
  for (const { name, command, args: parameters } of servers) {
    const key = 'mcp_servers.' + name
    args.push('-c', key + '.command=' + JSON.stringify(command), '-c', key + '.args=' + JSON.stringify(parameters))
  }
  return { ...runtime, args }
}
