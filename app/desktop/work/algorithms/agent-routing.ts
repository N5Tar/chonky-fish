import { isValidAgentAvatarId } from './agent-avatars.ts'
import type {
  AgentConcurrencyLimits,
  AgentRoleNormalizeContext,
  DefaultAgentRole,
  NormalizedAgentRole,
} from '../background-types.ts'

const ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

export const defaultAgentRoles: readonly DefaultAgentRole[] = Object.freeze([
  Object.freeze({ id: 'coding', title: '主力编码', whenToUse: '复杂代码实现、重构、调试与测试修复' }),
  Object.freeze({ id: 'ui', title: 'UI 与前端', whenToUse: '界面设计、视觉布局、样式打磨与前端交互' }),
  Object.freeze({ id: 'review', title: '独立审查', whenToUse: '只读审查代码改动与方案，定位边缘问题并给出带证据的问题清单' }),
  Object.freeze({ id: 'fast', title: '快速检索', whenToUse: '批量读文件、资料整理与信息摘要' }),
])

export function isValidAgentConcurrency(
  value: unknown,
  { minConcurrent, maxConcurrent }: AgentConcurrencyLimits,
): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= minConcurrent && value <= maxConcurrent
}

const isValidRoleText = (value: unknown): value is string =>
  typeof value === 'string' && value.isWellFormed() && !CONTROL_CHAR_RE.test(value)

export function normalizeAgentRole(
  role: unknown,
  { now, driverOf, resolveProvider, models, isEffort }: AgentRoleNormalizeContext,
): NormalizedAgentRole | null {
  if (!role || typeof role !== 'object' || Array.isArray(role)) return null
  const candidate = role as {
    id?: unknown
    title?: unknown
    whenToUse?: unknown
    providerId?: unknown
    model?: unknown
    effort?: unknown
    avatarId?: unknown
  }
  const id = String(candidate.id ?? '').toLowerCase()
  if (!ROLE_ID_RE.test(id)) return null
  if (!isValidRoleText(candidate.title) || !candidate.title.trim() || candidate.title.length > 80 ||
      !isValidRoleText(candidate.whenToUse) || candidate.whenToUse.length > 1000) return null
  if (typeof candidate.providerId !== 'string' || typeof candidate.model !== 'string' || typeof candidate.effort !== 'string') return null
  const hasAvatar = Object.hasOwn(candidate, 'avatarId')
  if (hasAvatar && !isValidAgentAvatarId(candidate.avatarId)) return null
  const avatar = hasAvatar && isValidAgentAvatarId(candidate.avatarId) ? { avatarId: candidate.avatarId } : {}
  let providerId = candidate.providerId
  if (providerId) {
    const resolved = resolveProvider(providerId)
    if (!resolved) return null
    providerId = resolved
  }
  if (!providerId) {
    return {
      id,
      title: candidate.title.trim(),
      providerId: '',
      model: '',
      effort: '',
      whenToUse: candidate.whenToUse.trim(),
      ...avatar,
      updatedAt: now(),
    }
  }
  const driver = driverOf(providerId)
  const availableModels = models(providerId)
  const requested = candidate.model
  const model = availableModels.some(item => item.id === requested) ? requested : ''
  const effort = driver === 'codex' && model && isEffort(candidate.effort) ? candidate.effort : ''
  return {
    id,
    title: candidate.title.trim(),
    providerId,
    model,
    effort,
    whenToUse: candidate.whenToUse.trim(),
    ...avatar,
    updatedAt: now(),
  }
}
