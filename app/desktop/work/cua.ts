/**
 * 工作台 Cua 桥接计划生成器。
 * 复用 core/modules/cua 策略算法与 work/mcp.ts 的原生清单探测，防止与 Codex 原生 Computer Use 冲突。
 */
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { cuaRegistry } from '../../../core/modules/cua/registry.ts'
import { readCuaConfig } from '../../shared/cua/store.ts'
import { resolveCuaBinary } from '../../shared/cua/driver.ts'
import { workMcpInventory, type McpInventoryEntry, type McpRuntimeLike, type WorkMcpServerPlan } from './mcp.ts'

export interface WorkCuaPlanOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly checkExecutable?: (filePath: string) => boolean
  readonly nativeInventory?: readonly McpInventoryEntry[]
}

const bridge = fileURLToPath(new URL('./cua-bridge.ts', import.meta.url))

export function workCuaPlan(
  cuaFile: string | null | undefined,
  provider: string,
  cwd: string | null | undefined,
  runtime: McpRuntimeLike | null | undefined,
  home = homedir(),
  options: WorkCuaPlanOptions = {},
): WorkMcpServerPlan[] {
  if (!cuaFile) return []
  const config = readCuaConfig(cuaFile)
  const binary = resolveCuaBinary(config, { home, ...options })
  const nativeInventory = provider === 'codex'
    ? (options.nativeInventory ?? workMcpInventory(provider, cwd, runtime, home))
    : []
  const decision = cuaRegistry.resolveWorkAttachment({
    config,
    provider,
    nativeInventory,
    binaryAvailable: binary.found,
  })
  if (!decision.attach) return []
  return [{
    name: DESKTOP.cua.serverName,
    command: process.execPath,
    args: [bridge, cuaFile],
    env: [],
  }]
}
