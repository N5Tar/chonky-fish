import { drivers } from '../../../work/drivers.ts'
import { createI18n } from '../../../../shared/i18n/index.ts'
import type { StepMessage, WorkTranslate } from '../timeline-types.ts'

export const defaultWorkTranslate: WorkTranslate = createI18n('zh-CN').t

// Exact mapping from step kind to confirmed built-in system title keys
// emitted by codex-steps.ts, agy-steps.ts, codex-computer.ts and OLD_LABELS.
const SYSTEM_STEP_TITLE_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  command: Object.freeze(['activity.stepTitle.command']),
  read: Object.freeze(['activity.stepTitle.read', 'activity.stepTitle.viewImage']),
  list: Object.freeze(['activity.stepTitle.list']),
  search: Object.freeze(['activity.stepTitle.search']),
  edit: Object.freeze([
    'activity.stepTitle.edit',
    'activity.stepTitle.modifyFile',
    'activity.stepTitle.createFile',
    'activity.stepTitle.deleteFile',
    'activity.stepTitle.moveFile',
  ]),
  web: Object.freeze([
    'activity.stepTitle.webSearch',
    'activity.stepTitle.openPage',
    'activity.stepTitle.findInPage',
    'activity.stepTitle.network',
    'activity.stepTitle.browser',
  ]),
  mcp: Object.freeze(['activity.stepTitle.mcp']),
  tool: Object.freeze([
    'activity.stepTitle.callTool',
    'activity.stepTitle.generateImage',
    'activity.stepTitle.review',
    'activity.stepTitle.wait',
    'activity.stepTitle.legacyStep',
  ]),
  reasoning: Object.freeze(['activity.stepTitle.reasoning']),
  plan: Object.freeze(['activity.stepTitle.createPlan', 'activity.stepTitle.executePlan']),
  compaction: Object.freeze(['activity.stepTitle.compaction']),
})

// stepContent() uses this shared fallback when any step lacks a title.
const COMMON_SYSTEM_STEP_TITLE_KEYS: readonly string[] = Object.freeze(['activity.toolStep'])

export function displayStepTitle(
  step: Pick<StepMessage, 'kind' | 'title' | 'provider'>,
  translate: WorkTranslate = defaultWorkTranslate,
): string {
  const raw = step.title ?? ''
  if (!raw) return ''
  if (step.provider && !Object.hasOwn(drivers, step.provider)) return raw
  const kind = step.kind || 'tool'
  const keys = Object.hasOwn(SYSTEM_STEP_TITLE_KEYS, kind) ? SYSTEM_STEP_TITLE_KEYS[kind]! : undefined
  if (keys) {
    for (const key of keys) {
      if (defaultWorkTranslate(key) === raw) return translate(key)
    }
  }
  for (const key of COMMON_SYSTEM_STEP_TITLE_KEYS) {
    if (defaultWorkTranslate(key) === raw) return translate(key)
  }
  return raw
}
