import { DEFAULT_PANEL_PROMPT } from '../../contracts/spec.ts'
import { validateTimeScale } from '../abs/clock.ts'
import { validRestTime } from '../abs/rest.ts'

export const HELLO_PRESET = Object.freeze({
  id: 'existing-default',
  name: '大肥鱼默认人格',
  body: DEFAULT_PANEL_PROMPT,
  description: '沿用现有主预设及面板补充人格机制；不会替换主预设或覆盖已有设置。',
} as const)

export type HelloOutcome = 'not_applied' | 'unknown'
export type HelloStatus = 'draft' | 'applying' | 'partial' | 'completed'
export type HelloStep = 'welcome' | 'persona' | 'perception' | 'rhythm' | 'review' | 'done'
export type HelloEntryKind = 'new' | 'existing'
export type HelloDingtalkStatus = 'not_started' | 'skipped'
export type HelloOperationStatus = 'applying' | 'partial' | 'completed' | 'abandoned'
export type HelloApplyStepKey = 'panel' | 'abs' | 'perception'
export type HelloApplyStepStatus = 'pending' | 'applying' | 'applied' | 'failed' | 'unknown'

export interface HelloError extends Error {
  code: string
  outcome: HelloOutcome
}

export interface HelloRestHours {
  enabled: boolean
  start: string
  end: string
}

export interface HelloAbsDraft {
  timeScale: number
  restHours: HelloRestHours
}

export interface HelloDraft {
  name: string
  prompt: string
  perceptionRequested: boolean | null
  abs: HelloAbsDraft
}

export interface HelloCompleteDraft extends HelloDraft {
  perceptionRequested: boolean
}

export interface HelloExpectedSources {
  panelGeneration: unknown
  absRevision: unknown
  perceptionRequested: boolean
  perceptionControlRevision: string | number | null
}

export interface HelloOperationStep {
  status: HelloApplyStepStatus
  error?: string
  observed?: unknown
}

export interface HelloOperation {
  id: string
  requestRevision?: number
  input: HelloCompleteDraft
  expectedSources?: HelloExpectedSources
  status: HelloOperationStatus
  steps: Record<HelloApplyStepKey, HelloOperationStep>
  createdAt?: string
  error?: string
}

export interface HelloState {
  schemaVersion: 1
  installationVersion?: 1
  flowVersion: 'hello-v1'
  revision: number
  status: HelloStatus
  step: HelloStep
  entryKind: HelloEntryKind
  draft: HelloDraft
  operations: HelloOperation[]
  baseCompletedAt: string | null
  dingtalk: { status: HelloDingtalkStatus }
}

export const HELLO_APPLY_STEPS: readonly HelloApplyStepKey[] = Object.freeze(['panel', 'abs', 'perception'])
export const HELLO_FLOW_STEPS: readonly HelloStep[] = Object.freeze(['welcome', 'persona', 'perception', 'rhythm', 'review', 'done'])

const STATUSES = new Set<string>(['draft', 'applying', 'partial', 'completed'])
const FLOW_STEP_SET = new Set<string>(HELLO_FLOW_STEPS)
const ENTRY_KINDS = new Set<string>(['new', 'existing'])
const DINGTALK_STATUSES = new Set<string>(['not_started', 'skipped'])
const OP_STATUSES = new Set<string>(['applying', 'partial', 'completed', 'abandoned'])
const STEP_STATUSES = new Set<string>(['pending', 'applying', 'applied', 'failed', 'unknown'])

export const HELLO_DRAFT_KEYS: ReadonlySet<string> = new Set(['name', 'prompt', 'perceptionRequested', 'abs'])
const ABS_KEYS: ReadonlySet<string> = new Set(['timeScale', 'restHours'])
const REST_KEYS: ReadonlySet<string> = new Set(['enabled', 'start', 'end'])

const NAME_CONTROL_RE = /[\x00-\x1f]/
const PROMPT_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/
const MAX_PROMPT_BYTES = 65536
const MAX_SAFE_TRIPLE_BYTES_LEN = Math.floor(MAX_PROMPT_BYTES / 3)

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function clone<T>(value: T): T {
  return structuredClone(value)
}

export function fail(code: string, outcome: HelloOutcome = 'not_applied'): HelloError {
  return Object.assign(new Error(code), { code, outcome })
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function isStringArray(value: readonly string[] | ReadonlySet<string>): value is readonly string[] {
  return Array.isArray(value)
}

export function keys(value: unknown, allowed: readonly string[] | ReadonlySet<string>): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw fail('HELLO_INVALID_DRAFT')
  const allowedSet = isStringArray(allowed) ? new Set(allowed) : allowed
  for (const key in value) {
    if (Object.hasOwn(value, key) && !allowedSet.has(key)) throw fail('HELLO_INVALID_DRAFT')
  }
}

export function isHelloStep(value: unknown): value is HelloStep {
  return typeof value === 'string' && FLOW_STEP_SET.has(value)
}

function isValidPromptByteLength(text: string): boolean {
  if (text.length > MAX_PROMPT_BYTES) return false
  if (text.length <= MAX_SAFE_TRIPLE_BYTES_LEN) return true
  return Buffer.byteLength(text) <= MAX_PROMPT_BYTES
}

export function validateDraft(draft: unknown, complete: true): HelloCompleteDraft
export function validateDraft(draft: unknown, complete?: boolean): HelloDraft
export function validateDraft(draft: unknown, complete = false): HelloDraft {
  keys(draft, HELLO_DRAFT_KEYS)
  if (typeof draft.name !== 'string' || !draft.name.trim() || draft.name.length > 80 || NAME_CONTROL_RE.test(draft.name)) {
    throw fail('HELLO_INVALID_NAME')
  }
  if (typeof draft.prompt !== 'string' || !isValidPromptByteLength(draft.prompt) || PROMPT_CONTROL_RE.test(draft.prompt)) {
    throw fail('HELLO_INVALID_PROMPT')
  }
  const perceptionRequested = draft.perceptionRequested
  if (perceptionRequested !== null && typeof perceptionRequested !== 'boolean') {
    throw fail('HELLO_INVALID_PERCEPTION')
  }
  if (complete && perceptionRequested === null) throw fail('HELLO_PERCEPTION_REQUIRED')
  keys(draft.abs, ABS_KEYS)
  const timeScale = draft.abs.timeScale
  try {
    validateTimeScale(timeScale)
  } catch {
    throw fail('HELLO_INVALID_TIME_SCALE')
  }
  if (typeof timeScale !== 'number') throw fail('HELLO_INVALID_TIME_SCALE')
  const rest = draft.abs.restHours
  keys(rest, REST_KEYS)
  if (
    typeof rest.enabled !== 'boolean' ||
    typeof rest.start !== 'string' || !validRestTime(rest.start) ||
    typeof rest.end !== 'string' || !validRestTime(rest.end) ||
    rest.start === rest.end
  ) {
    throw fail('HELLO_INVALID_REST_HOURS')
  }
  return {
    name: draft.name,
    prompt: draft.prompt,
    perceptionRequested,
    abs: {
      timeScale,
      restHours: { enabled: rest.enabled, start: rest.start, end: rest.end },
    },
  }
}

function isHelloOperationStep(step: unknown): step is HelloOperationStep {
  return isRecord(step) && typeof step.status === 'string' && STEP_STATUSES.has(step.status)
}

function validateOperation(op: unknown): op is HelloOperation {
  if (
    !isRecord(op) ||
    typeof op.id !== 'string' ||
    !op.input ||
    !isRecord(op.steps) ||
    typeof op.status !== 'string' ||
    !OP_STATUSES.has(op.status)
  ) {
    throw fail('HELLO_CORRUPT_STATE')
  }
  validateDraft(op.input, true)
  for (const key of HELLO_APPLY_STEPS) {
    if (!isHelloOperationStep(op.steps[key])) throw fail('HELLO_CORRUPT_STATE')
  }
  return true
}

function isValidHelloState(state: unknown): state is HelloState {
  if (
    !isRecord(state) ||
    state.schemaVersion !== 1 ||
    typeof state.revision !== 'number' ||
    !Number.isSafeInteger(state.revision) ||
    state.revision < 0 ||
    !isUnknownArray(state.operations) ||
    typeof state.status !== 'string' ||
    !STATUSES.has(state.status)
  ) {
    throw fail('HELLO_CORRUPT_STATE')
  }
  const dingtalk = isRecord(state.dingtalk) ? state.dingtalk : null
  if (
    state.flowVersion !== 'hello-v1' ||
    !isHelloStep(state.step) ||
    typeof state.entryKind !== 'string' ||
    !ENTRY_KINDS.has(state.entryKind) ||
    typeof dingtalk?.status !== 'string' ||
    !DINGTALK_STATUSES.has(dingtalk.status) ||
    state.operations.length > 128
  ) {
    throw fail('HELLO_CORRUPT_STATE')
  }
  if (state.installationVersion !== undefined && state.installationVersion !== 1) {
    throw fail('HELLO_CORRUPT_STATE')
  }
  validateDraft(state.draft)
  for (const op of state.operations) validateOperation(op)
  return true
}

export function validateState(state: unknown): HelloState {
  if (!isValidHelloState(state)) throw fail('HELLO_CORRUPT_STATE')
  return state
}

export function initialHelloState({ existing = false, panel = {}, abs }: {
  existing?: boolean
  panel?: { name?: unknown; prompt?: unknown }
  abs: HelloAbsDraft
}): HelloState {
  const prompt = typeof panel.prompt === 'string' && panel.prompt.trim() ? panel.prompt : HELLO_PRESET.body
  const name = typeof panel.name === 'string' && panel.name ? panel.name : '大肥鱼'
  const state: HelloState = {
    schemaVersion: 1,
    installationVersion: 1,
    flowVersion: 'hello-v1',
    revision: 0,
    status: 'draft',
    step: 'welcome',
    entryKind: existing ? 'existing' : 'new',
    draft: {
      name,
      prompt,
      perceptionRequested: null,
      abs: { timeScale: abs.timeScale, restHours: clone(abs.restHours) },
    },
    operations: [],
    baseCompletedAt: null,
    dingtalk: { status: 'not_started' },
  }
  return validateState(state)
}
