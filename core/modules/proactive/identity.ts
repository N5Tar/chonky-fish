/**
 * 大肥鱼主动消息 · 会话身份判定（Host 侧）。
 *
 * 鱼鱼会话 =（项目, preset）配对。
 *
 *     cwd 落在鱼鱼工作区之内   且   header.agentPreset === 'chonkyfish'
 *     且不是 subagent 子会话
 *
 * 工作区根只认资源管理模块提供的 paths.workspace。
 */
import { resolve } from 'node:path'

import { PRESET } from '../../contracts/spec.ts'

/** 鱼鱼会话的 preset 半边，来自资源规格（单一事实源）。 */
export const FISH_PRESET = PRESET

export interface PathSemantics {
  isSamePath(left: string, right: string): boolean
  isWithin(base: string, candidate: string): boolean
}

export interface FishHeaderOptions {
  workspaceRoot?: string
  preset?: string
  pathSemantics?: PathSemantics
}

/**
 * 会话 header 是否属于鱼鱼对话。
 */
export function isFishHeader(header: unknown, { workspaceRoot, preset = FISH_PRESET, pathSemantics }: FishHeaderOptions = {}): boolean {
  if (!header || typeof header !== 'object') return false
  if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) return false
  if (!pathSemantics || typeof pathSemantics.isSamePath !== 'function' || typeof pathSemantics.isWithin !== 'function') return false
  const origin = 'origin' in header ? header.origin : undefined
  const delegationDepth = 'delegationDepth' in header ? header.delegationDepth : undefined
  const agentPreset = 'agentPreset' in header ? header.agentPreset : undefined
  const rawCwd = 'cwd' in header ? header.cwd : undefined
  // 鱼鱼派出去干活的孩子不是和主人的对话（它们继承父会话的 cwd）
  if (origin === 'subagent') return false
  if (Number(delegationDepth ?? 0) > 0) return false
  if (agentPreset !== preset) return false
  const cwd = typeof rawCwd === 'string' ? resolve(rawCwd) : ''
  if (cwd === '') return false
  const base = resolve(workspaceRoot)
  return pathSemantics.isSamePath(base, cwd) || pathSemantics.isWithin(base, cwd)
}
