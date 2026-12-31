/**
 * 本机 cua.json 配置的原子读写。
 * 只保存用户偏好（启停、投递模式、禁用工具、Codex 冲突策略与自定义路径），不保存任何截图或凭证。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { cuaRegistry, type CuaConfig } from '../../../core/modules/cua/registry.ts'

export type { CuaConfig }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function readCuaConfig(file: string | null | undefined): CuaConfig {
  if (!file || !existsSync(file)) return cuaRegistry.normalizeConfig(null)
  try {
    return cuaRegistry.normalizeConfig(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return cuaRegistry.normalizeConfig(null)
  }
}

export function writeCuaConfig(file: string, patch: unknown = {}): CuaConfig {
  const current = readCuaConfig(file)
  const source = isRecord(patch) ? patch : {}
  const scopes = isRecord(source.scopes) ? source.scopes : {}
  const next = cuaRegistry.normalizeConfig({
    ...current,
    ...source,
    scopes: {
      work: { ...current.scopes.work, ...(isRecord(scopes.work) ? scopes.work : {}) },
      pet: { ...current.scopes.pet, ...(isRecord(scopes.pet) ? scopes.pet : {}) },
    },
  })
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.cua-${process.pid}-${randomUUID()}.tmp`)
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw error
  }
  return next
}
