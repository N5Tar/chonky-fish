/**
 * 桌面陪伴共享系统提示词组装（普通聊天与 Pi 驱动复用）。
 * 顺序：内置行为指南 → 面板人格原文 → 职责协调段 → 动态插件能力 → 常驻记忆 → 宿主上下文（含本轮实际可用的动态工具指引）。
 */
import { readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DESKTOP, EPISODES } from '../../../core/contracts/spec.ts'
import { episodeInstructions } from '../../../core/modules/memory/episode-tools.ts'
import { createModulePrompt, DEFAULT_PROMPT_MODULES } from '../../../core/modules/persona/modules.ts'
import { createPanelSupplement } from '../../shared/storage/persona.ts'
import { readProfileOverview } from '../../shared/resources/profile-overview.ts'

export interface PromptToolLike {
  readonly function?: {
    readonly name?: string
  }
}

export interface PersonaContextLike {
  readonly statePath?: string
  readonly profileDirectory?: string
  readonly desktopName?: string
  readonly isActive?: (id: string) => boolean
  readonly isMigrationBusy?: () => boolean
  readonly dingtalk?: unknown
}

export interface HostContextOptions {
  readonly desktopName?: string
  readonly startedAt?: Date
  readonly toolNames?: readonly string[]
  readonly implicitTools?: boolean
}

export interface CompanionBasePromptOptions {
  readonly guide?: string
}

export interface CompanionPromptOptions {
  readonly personaContext?: PersonaContextLike
  readonly tools?: readonly PromptToolLike[]
  readonly residentText?: string
  readonly hostContext?: string
  readonly workInstructions?: string
  readonly guide?: string
}

type DefaultPromptModule = (typeof DEFAULT_PROMPT_MODULES)[number]

interface PanelSupplementLike {
  readState(): { readonly prompt: string; readonly profileDirectory: string }
}

interface CachedSupplement {
  readonly statePath: string
  readonly profileDirectory: string | undefined
  readonly supplement: PanelSupplementLike
}

const GUIDE_PATH = fileURLToPath(new URL('./' + DESKTOP.files.companionGuide, import.meta.url))

export const COMPANION_COORDINATION_SECTION = [
  '## 职责协调',
  '',
  '上面的人格设定决定你平时是谁、怎么和主人相处；下面的能力与工具说明决定你能做什么、怎样把事办妥。',
  '- 始终保持人格的语气与温度，但在处理认真提问、事实核查或工作交办时，必须做到准确、真实、完整。',
  '- 不能用“喜欢摸鱼”“傲娇”“嘴硬”“装傻”或闲聊规则来拒绝合理请求、敷衍查证、伪造进度或误报交办结果。',
  '- 按情境控制长度：闲聊和简单确认可以简短自然；涉及方案比较、风险、阻塞或多项结果时，按需分段写清关键限制，不要为了凑短句遗漏要点。',
  '- 若风格习惯与真实、安全、授权边界或主人本次明确要求冲突，以后者为准。',
].join('\n')

// 只选当前插件实际提供的能力。
const PROMPT_OWNERS = new Map<string, readonly string[]>([
  ['personal-profile', ['companion.persona', 'companion.tools']],
  ['profile-overview', ['companion.persona']],
  ['voice-expression', ['companion.voice']],
  ['memory', ['companion.memory']],
])

let cachedGuideKey = ''
let cachedGuideText = ''
const supplementCache = new WeakMap<PersonaContextLike, CachedSupplement>()

export function loadCompanionGuide(): string {
  const stat = statSync(GUIDE_PATH)
  const key = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`
  if (key === cachedGuideKey && cachedGuideText) return cachedGuideText
  const text = readFileSync(GUIDE_PATH, 'utf8').trim()
  if (!text) throw new Error('Companion AGENTS.md is empty')
  cachedGuideKey = key
  cachedGuideText = text
  return text
}

function activePromptModules(isActive: ((id: string) => boolean) | undefined): DefaultPromptModule[] {
  const modules = DEFAULT_PROMPT_MODULES
  if (!isActive) return [...modules]
  return modules.filter(({ id }) => {
    const owners = PROMPT_OWNERS.get(id) ?? [`companion.${id}`]
    return owners.every(owner => isActive(owner))
  }).map(module => {
    if (module.id !== 'diary' || isActive('companion.schedule')) return module
    // 日记原文包含一段可选日程用法，停用日程后仍保留日记工具说明。
    const renderDiary = module.render as (context?: unknown) => string
    return {
      ...module,
      render: (context?: unknown) => String(renderDiary(context) ?? '')
        .split('\n\n')
        .filter(text => !text.includes('fish_schedule'))
        .join('\n\n'),
    }
  })
}

function readSupplement(context: PersonaContextLike | undefined): PanelSupplementLike | null {
  if (!context?.statePath) return null
  const cached = supplementCache.get(context)
  if (cached && cached.statePath === context.statePath && cached.profileDirectory === context.profileDirectory) {
    return cached.supplement
  }
  const supplement = createPanelSupplement({
    statePath: context.statePath,
    defaultProfileDirectory: context.profileDirectory,
    isMigrationBusy: context.isMigrationBusy,
    keepDefaultPrompt: true,
  }) as PanelSupplementLike
  supplementCache.set(context, {
    statePath: context.statePath,
    profileDirectory: context.profileDirectory,
    supplement,
  })
  return supplement
}

export function formatHostContext({
  desktopName = 'macOS',
  startedAt,
  toolNames = [],
  implicitTools = false,
}: HostContextOptions = {}): string {
  const now = startedAt ?? new Date()
  const uniqueNames = [...new Set(toolNames.filter(name => typeof name === 'string' && name.trim()))]
  const toolsLine = uniqueNames.length
    ? implicitTools
      ? `本轮额外挂载工具：${uniqueNames.join('、')}（另以当前驱动实际提供为准）。需要时直接调用，不要假装调用过。`
      : `可用工具：${uniqueNames.join('、')}。需要时直接调用，不要假装调用过。`
    : implicitTools
      ? '本轮未挂载额外扩展工具；工具范围以当前驱动实际提供为准。'
      : '当前没有可用工具。'
  return [
    '## 桌面宿主',
    `${startedAt ? '本段上下文开始于' : '现在是'} ${now.toLocaleString('zh-CN', { hour12: false })}（${Intl.DateTimeFormat().resolvedOptions().timeZone}）。`,
    `你运行在大肥鱼的 ${desktopName} 桌面版里，会话会一直保留。`,
    toolsLine,
    '带【系统旁白】前缀的消息是日程、主动搭话或内部驱动给你的提示，不是主人说的话；要不要行动、怎么跟主人说由你自己决定。',
  ].join('\n')
}

export function buildCompanionBasePrompt(
  personaContext: PersonaContextLike = {},
  tools: readonly PromptToolLike[] = [],
  { guide }: CompanionBasePromptOptions = {},
): string {
  const guideText = (guide ?? loadCompanionGuide()).trim()
  const personaActive = !personaContext.isActive || personaContext.isActive('companion.persona')
  const supplement = personaActive ? readSupplement(personaContext) : null
  const panel = supplement ? supplement.readState() : { prompt: '', profileDirectory: personaContext.profileDirectory || '' }
  const personaSection = panel.prompt ? `## 人格设定\n\n${panel.prompt}` : ''
  const episodeSearch = tools.some(tool => tool.function?.name === EPISODES.searchTool)
  const workSearch = episodeSearch && tools.some(tool => tool.function?.name === EPISODES.workTool)
  const modules = createModulePrompt({
    modules: activePromptModules(personaContext.isActive).map(module => {
      if (module.id !== 'memory') return module
      return {
        ...module,
        render: () => episodeSearch ? [
          '记忆查询工具为 ' + EPISODES.searchTool + '。',
          episodeInstructions,
          workSearch ? '可以自主查询工作台记忆，只读参考，不复制到其他记忆或文件。' : '',
        ].filter(Boolean).join('\n') : '',
      }
    }),
    readContext: () => ({
      ...panel,
      profileOverview: personaActive && panel.profileDirectory ? readProfileOverview(panel.profileDirectory, () => {}) : '',
      dingtalk: personaContext.dingtalk,
    }),
  })
  const modulesText = String(modules.read({})).trim()
  return [guideText, personaSection, COMPANION_COORDINATION_SECTION, modulesText].filter(Boolean).join('\n\n')
}

export function buildCompanionPrompt({
  personaContext = {},
  tools = [],
  residentText = '',
  hostContext = '',
  workInstructions = '',
  guide,
}: CompanionPromptOptions = {}): string {
  const base = buildCompanionBasePrompt(personaContext, tools, { guide })
  const parts = [base, residentText, hostContext, workInstructions]
    .map(part => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
  return parts.join('\n\n')
}
