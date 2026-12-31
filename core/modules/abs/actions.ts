/**
 * ABS action registry: the single place that defines what an action is.
 *
 * One entry per action type. Everything else derives from this list: the selector
 * evaluates `signal`, the prompt renderer calls `prompt`, storage and the Host accept
 * `ABS_ACTION_INTENTS`, and the UI shows `label` / `basis`. Adding an action means adding
 * one entry here (plus its tests); no other file lists action names.
 */
import { immunityCurve, type ImmunityCeiling, type ImmunityCurveInput, type ImmunityCurveParameters, type ImmunityCurveResult, type LastEnqueuedRecord } from './algorithms/immunity-curve.ts'
import { WORK_STREAK_POLICY, workStreakSignal, type WorkStreakRecord, type WorkStreakSignalInput, type WorkStreakSignalResult } from './algorithms/work-streak.ts'
import { buildChatHook, comparisonText, formatCstTime, type ExplorationSummary } from './review.ts'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const STUDY_IMMUNITY_MS = 40 * MINUTE
const DEFAULT_IMMUNITY_MS = 2 * HOUR

export type AbsActionIntent = 'remind_rest' | 'review_pending' | 'study' | 'browse' | 'chat_owner'

export interface AbsActionPolicy {
  minimumGap: number
}

interface AbsActionPolicyOverride {
  readonly minimumGap?: unknown
}

export interface AbsOwnerInteraction {
  sessionId?: string | null
  realAt?: string | null
  sourceKind?: string | null
}

export interface AbsActionInput extends WorkStreakSignalInput {
  currentSessionId?: string | null
  ownerInteraction?: AbsOwnerInteraction | null
  socialGap?: number | null
  lastEnqueued?: Readonly<Record<string, LastEnqueuedRecord | null | undefined>>
}

export interface AbsActionSignalResult {
  ready: boolean
  score: number | null
  value?: number | null
  min?: number | null
  blockedReason?: string
  extra?: { workStreakId?: string; workMinutes?: number }
}

export interface AbsActionPromptContext {
  intent?: string
  ownerInteraction?: AbsOwnerInteraction | null
  currentSessionId?: string | null
  socialGap?: number | null
  previousSocialGap?: number | null
  now?: number | string | Date | null
  lastExploration?: ExplorationSummary | null
  workMinutes?: number | null
}

export interface AbsActionView {
  readonly label: string
  readonly retired?: true
}

export interface AbsActionSignalView {
  intent: AbsActionIntent
  label: string
  basis: string
  value: number | null
  min: number | null
  score: number | null
  ready: boolean
}

type ActionAlgorithm =
  | ((input: ImmunityCurveInput, parameters: ImmunityCurveParameters) => ImmunityCurveResult)
  | ((context: { input: WorkStreakSignalInput }) => WorkStreakSignalResult)

export interface AbsActionEntry {
  readonly intent: AbsActionIntent
  readonly label: string
  readonly priority: number
  readonly basis?: string
  readonly history?: true
  readonly feedback?: false
  readonly algorithm: ActionAlgorithm
  readonly immunityMs?: number
  readonly ceiling?: ImmunityCeiling
  readonly signal: (context: { input: AbsActionInput; policy: AbsActionPolicy }) => AbsActionSignalResult
  readonly prompt: (context: AbsActionPromptContext) => string
}

interface RawImmunityAction {
  intent: AbsActionIntent
  label: string
  priority: number
  basis?: string
  history: true
  feedback?: false
  algorithm: typeof immunityCurve
  immunityMs: number
  ceiling: ImmunityCeiling
  prompt: (context: AbsActionPromptContext) => string
}

interface RawWorkStreakAction {
  intent: AbsActionIntent
  label: string
  priority: number
  algorithm: typeof workStreakSignal
  prompt: (context: AbsActionPromptContext) => string
}

export const ABS_ACTION_POLICY = Object.freeze({
  ...WORK_STREAK_POLICY,
  minimumGap: 0.65,
})

function finiteTime(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** Clamp a (possibly partial or invalid) override against the defaults. Idempotent. */
export function resolveActionPolicy(override?: unknown): AbsActionPolicy {
  const source: AbsActionPolicyOverride | null = typeof override === 'object' && override !== null && !Array.isArray(override)
    ? override
    : null
  const rawMinimumGap = source?.minimumGap
  return {
    minimumGap: typeof rawMinimumGap === 'number' && Number.isFinite(rawMinimumGap)
      ? Math.min(1, Math.max(0, rawMinimumGap))
      : ABS_ACTION_POLICY.minimumGap,
  }
}

// ---- signals -------------------------------------------------------------

function boundImmunitySignal(action: RawImmunityAction): AbsActionEntry['signal'] {
  return ({ input, policy }) => {
    if (action.ceiling === 'social') {
      const interaction = input.ownerInteraction
      if (!interaction || interaction.sourceKind !== 'user' || interaction.sessionId !== input.currentSessionId) {
        return { ready: false, score: null, blockedReason: 'owner_interaction_unknown' }
      }
      const interactionAt = finiteTime(interaction.realAt)
      if (interactionAt == null || interactionAt > input.now) {
        return { ready: false, score: null, blockedReason: 'owner_interaction_unknown' }
      }
      return immunityCurve(
        { now: input.now, lastEnqueued: input.lastEnqueued?.[action.intent], socialGap: input.socialGap },
        { immunityMs: action.immunityMs, ceiling: action.ceiling, minimumGap: policy.minimumGap },
      )
    }
    return immunityCurve(
      { now: input.now, lastEnqueued: input.lastEnqueued?.[action.intent] },
      { immunityMs: action.immunityMs, ceiling: action.ceiling },
    )
  }
}

// ---- prompts ---------------------------------------------------------------

function chatPrompt({ ownerInteraction = null, currentSessionId = null, socialGap = null, previousSocialGap = null, now = null, lastExploration = null }: AbsActionPromptContext): string {
  const ownerTime = typeof ownerInteraction?.realAt === 'string' ? Date.parse(ownerInteraction.realAt) : NaN
  if (ownerInteraction?.sourceKind !== 'user' || typeof currentSessionId !== 'string' || !currentSessionId
      || ownerInteraction.sessionId !== currentSessionId || !Number.isFinite(ownerTime)) {
    throw new TypeError('Verified same-session owner timestamp is required for chat')
  }
  const comparison = comparisonText(socialGap, previousSocialGap)
  const hook = buildChatHook({ ownerTime, now, lastExploration })
  return `唔……有点想找主人聊两句。${comparison}我这边记着上次交流是 ${formatCstTime(ownerInteraction.realAt)}。${hook}光在会话里自言自语不算找到他；要是 social_send_owner_message 可用，我就用它给主人捎一句轻松的话。发不出去或渠道不可用时，我再老实记下，不要假装已经找到他。`
}

function restPrompt({ workMinutes = null }: AbsActionPromptContext): string {
  if (typeof workMinutes !== 'number' || !Number.isFinite(workMinutes) || workMinutes < 60) {
    throw new TypeError('Verified work duration is required for a rest prompt')
  }
  return `我留意到主人已经连续工作了大约${Math.floor(workMinutes)}分钟。忙了这么久，我要不要去提醒他歇一会儿？`
}

// ---- registry --------------------------------------------------------------

const RAW_ACTIONS: readonly (RawImmunityAction | RawWorkStreakAction)[] = [
  { intent: 'remind_rest', label: '休息提醒', priority: 3, algorithm: workStreakSignal, prompt: restPrompt },
  { intent: 'review_pending', label: '代办回看', priority: 2, basis: '距上次回看的免疫曲线', history: true, feedback: false,
    algorithm: immunityCurve, immunityMs: DEFAULT_IMMUNITY_MS, ceiling: 'elapsed',
    prompt: () => '我想回头看一下自己的日程和待办，看看有没有还没收尾的地方。' },
  { intent: 'study', label: '学习', priority: 2, basis: '距上次学习的免疫曲线', history: true,
    algorithm: immunityCurve, immunityMs: STUDY_IMMUNITY_MS, ceiling: 'elapsed',
    prompt: () => '我想看看前面记下的学习线，接着想想。' },
  { intent: 'browse', label: '逛网站', priority: 2, basis: '距上次逛网站的免疫曲线', history: true,
    algorithm: immunityCurve, immunityMs: DEFAULT_IMMUNITY_MS, ceiling: 'elapsed',
    prompt: () => '我想去网上逛逛，看看有没有新鲜的东西。' },
  { intent: 'chat_owner', label: '与主人交流', priority: 1, history: true,
    algorithm: immunityCurve, immunityMs: DEFAULT_IMMUNITY_MS, ceiling: 'social',
    prompt: chatPrompt },
]

function isImmunityAction(action: RawImmunityAction | RawWorkStreakAction): action is RawImmunityAction {
  return action.algorithm === immunityCurve
}

// Order is the evaluation order: it decides blocked-list order and ties between equal score and priority.
export const ABS_ACTIONS: readonly AbsActionEntry[] = Object.freeze(RAW_ACTIONS.map((action): AbsActionEntry => Object.freeze({
  ...action,
  signal: isImmunityAction(action) ? boundImmunitySignal(action) : action.algorithm,
})))

const BASIS_ACTIONS: readonly (AbsActionEntry & { readonly basis: string })[] = Object.freeze(
  ABS_ACTIONS.filter((action): action is AbsActionEntry & { readonly basis: string } => typeof action.basis === 'string'),
)

export const ABS_ACTION_BY_INTENT: ReadonlyMap<string, AbsActionEntry> = new Map(ABS_ACTIONS.map(action => [action.intent, action]))
export const ABS_ACTION_INTENTS: readonly AbsActionIntent[] = Object.freeze(ABS_ACTIONS.map(action => action.intent))
/** Intents whose evidence is recorded but never moves a drive. */
export const ABS_NO_FEEDBACK_INTENTS: readonly AbsActionIntent[] = Object.freeze(ABS_ACTIONS.filter(action => action.feedback === false).map(action => action.intent))
/** Intents whose signal reads `lastEnqueued[intent]`. */
export const ABS_HISTORY_INTENTS: readonly AbsActionIntent[] = Object.freeze(ABS_ACTIONS.filter(action => action.history).map(action => action.intent))
/** Retired actions: never selected, but old history rows still show a name. */
export const ABS_RETIRED_ACTION_LABELS: Readonly<Record<string, string>> = Object.freeze({ continue_interest: '旧探索' })

/** What the browser needs: intent -> label, for every active and retired action. */
const retiredView = (label: string): AbsActionView => Object.freeze({ label, retired: true })
export const ABS_ACTION_VIEWS: Readonly<Record<string, AbsActionView>> = Object.freeze({
  ...Object.fromEntries(Object.entries(ABS_RETIRED_ACTION_LABELS).map(([intent, label]) => [intent, retiredView(label)])),
  ...Object.fromEntries(ABS_ACTIONS.map(action => [action.intent, Object.freeze({ label: action.label })])),
})

/**
 * Signals of the actions the lab shows (those with a `basis`). Read-only: the same
 * functions the selector uses, so the display can never drift from selection.
 */
export function actionSignals(input: AbsActionInput, policyOverride?: unknown): AbsActionSignalView[] {
  const policy = resolveActionPolicy(policyOverride)
  const out = new Array<AbsActionSignalView>(BASIS_ACTIONS.length)
  for (let i = 0; i < BASIS_ACTIONS.length; i++) {
    const action = BASIS_ACTIONS[i]
    const signal = action.signal({ input, policy })
    out[i] = {
      intent: action.intent,
      label: action.label,
      basis: action.basis,
      value: signal.value ?? null,
      min: signal.min ?? null,
      score: signal.score ?? null,
      ready: signal.ready,
    }
  }
  return out
}

/** Render one already-selected, app-authored first-person action prompt. */
export function renderActionPrompt(context: AbsActionPromptContext = {}): string {
  const action = typeof context.intent === 'string' ? ABS_ACTION_BY_INTENT.get(context.intent) : undefined
  if (!action) throw new TypeError('Invalid ABS action prompt intent')
  return action.prompt(context)
}

export type { WorkStreakRecord }
