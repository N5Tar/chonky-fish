/**
 * Pure per-turn anti-spin calculation for companion tool loops.
 * Stores only SHA-256 digests so raw tool arguments/results are never retained or logged.
 * Blocks only the repeated (tool name + canonical arguments) signature so other args/tools stay usable.
 */
import { createHash } from 'node:crypto'

export interface ToolLoopGuardLimits {
  readonly maxIdenticalNoProgress: number
  readonly maxConsecutiveFailures: number
  readonly maxBlockedRetries: number
}

export interface ToolLoopGuardState {
  readonly lastCallSig: string
  readonly lastResultSig: string
  readonly noProgressStreak: number
  readonly lastFailureSig: string
  readonly failureStreak: number
  readonly blockedSigs: Set<string>
  readonly blockedStreak: number
}

export interface ToolStepInput {
  readonly name?: unknown
  readonly rawArgs?: unknown
}

export interface ToolEvalInput extends ToolStepInput {
  readonly resultText?: unknown
  readonly isError?: boolean
}

export interface ToolLoopGuardCheckResult {
  readonly state: ToolLoopGuardState
  readonly blocked: boolean
  readonly exhausted: boolean
  readonly message: string
}

export interface ToolLoopGuardEvalResult {
  readonly state: ToolLoopGuardState
  readonly newlyBlocked: boolean
  readonly reason: '' | 'repeated_failure' | 'no_progress'
  readonly toolName: string
  readonly message: string
}

const isUnknownArray = (value: unknown): value is readonly unknown[] => Array.isArray(value)
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function createToolLoopGuardState(): ToolLoopGuardState {
  return {
    lastCallSig: '',
    lastResultSig: '',
    noProgressStreak: 0,
    lastFailureSig: '',
    failureStreak: 0,
    blockedSigs: new Set<string>(),
    blockedStreak: 0,
  }
}

export function canonicalizeValue(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (isUnknownArray(value)) {
    const len = value.length
    if (len === 0) return '[]'
    let out = '['
    for (let i = 0; i < len; i += 1) {
      if (i > 0) out += ','
      const item = value[i]
      if (item === undefined) out += 'null'
      else {
        const part: string | undefined = canonicalizeValue(item)
        if (part !== undefined) out += part
      }
    }
    return out + ']'
  }
  const record = isRecord(value) ? value : {}
  const keys = Object.keys(record)
  const keyCount = keys.length
  if (keyCount === 0) return '{}'
  if (keyCount > 1) keys.sort()
  let out = '{'
  let emitted = false
  for (let i = 0; i < keyCount; i += 1) {
    const key = keys[i]
    const entry = record[key]
    if (entry === undefined) continue
    if (emitted) out += ','
    emitted = true
    out += JSON.stringify(key) + ':' + canonicalizeValue(entry)
  }
  return out + '}'
}

function sha256Pair(prefix: string, body: string): string {
  return createHash('sha256').update(prefix).update('\0').update(body).digest('hex')
}

function normalizeToolName(name: unknown): string {
  return typeof name === 'string' ? name.trim().slice(0, 64) : ''
}

export function toolCallSignature(name: unknown, rawArgs: unknown): string {
  const toolName = normalizeToolName(name)
  let argsKey: string
  if (rawArgs === undefined || rawArgs === null || rawArgs === '') {
    argsKey = 'json:{}'
  } else if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (!trimmed || trimmed === '{}') {
      argsKey = 'json:{}'
    } else {
      try {
        argsKey = `json:${canonicalizeValue(JSON.parse(trimmed))}`
      } catch {
        argsKey = `raw:${trimmed}`
      }
    }
  } else {
    try {
      argsKey = `json:${canonicalizeValue(rawArgs)}`
    } catch {
      argsKey = `raw:${String(rawArgs)}`
    }
  }
  return sha256Pair(toolName, argsKey)
}

export function toolResultFingerprint(resultText: unknown, isError = false): string {
  return sha256Pair(isError ? '1' : '0', String(resultText ?? ''))
}

export function isToolResultError(resultText: unknown, explicitError = false): boolean {
  if (explicitError === true) return true
  if (typeof resultText !== 'string') return false
  const trimmed = resultText.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) && parsed.ok === false
  } catch {
    return false
  }
}

export function checkToolStep(
  state: ToolLoopGuardState,
  { name, rawArgs }: ToolStepInput = {},
  limits: ToolLoopGuardLimits,
): ToolLoopGuardCheckResult {
  const callSig = toolCallSignature(name, rawArgs)
  if (!state.blockedSigs.has(callSig)) {
    return { state, blocked: false, exhausted: false, message: '' }
  }
  const blockedStreak = state.blockedStreak + 1
  return {
    state: { ...state, blockedStreak },
    blocked: true,
    exhausted: blockedStreak >= limits.maxBlockedRetries,
    message: '该重复操作此前已因连续无进展或连续失败在本轮被阻止，未再次执行；其他参数和其他工具仍可正常使用。请修改参数、改用其他可用工具，或直接向主人说明情况。',
  }
}

export function evaluateToolStep(
  state: ToolLoopGuardState,
  { name, rawArgs, resultText, isError = false }: ToolEvalInput = {},
  limits: ToolLoopGuardLimits,
): ToolLoopGuardEvalResult {
  const toolName = normalizeToolName(name)
  const failed = isToolResultError(resultText, isError)
  const callSig = toolCallSignature(toolName, rawArgs)
  const resultSig = toolResultFingerprint(resultText, failed)

  const noProgressStreak = callSig === state.lastCallSig && resultSig === state.lastResultSig
    ? state.noProgressStreak + 1
    : 1
  const failureStreak = failed
    ? (callSig === state.lastFailureSig ? state.failureStreak + 1 : 1)
    : 0

  const label = toolName ? `工具「${toolName}」` : '该操作'
  const hitFailure = failureStreak >= limits.maxConsecutiveFailures
  const hitNoProgress = !hitFailure && noProgressStreak >= limits.maxIdenticalNoProgress
  if (hitFailure || hitNoProgress) {
    const blockedSigs = new Set(state.blockedSigs)
    blockedSigs.add(callSig)
    return {
      state: {
        lastCallSig: '',
        lastResultSig: '',
        noProgressStreak: 0,
        lastFailureSig: '',
        failureStreak: 0,
        blockedSigs,
        blockedStreak: 0,
      },
      newlyBlocked: true,
      reason: hitFailure ? 'repeated_failure' : 'no_progress',
      toolName,
      message: hitFailure
        ? `${label}已连续多次以相同参数失败，本轮已阻止再次执行完全相同的调用；这不影响修改参数或使用其他工具。请换用正确参数、改用其他可用工具，或直接向主人说明失败情况。`
        : `${label}已连续多次以相同参数调用且均无新进展，本轮已阻止再次执行完全相同的调用；这不影响修改参数或使用其他工具。请换用正确参数、改用其他可用工具，或直接向主人说明现状。`,
    }
  }

  return {
    state: {
      ...state,
      lastCallSig: callSig,
      lastResultSig: resultSig,
      noProgressStreak,
      lastFailureSig: failed ? callSig : '',
      failureStreak,
      blockedStreak: 0,
    },
    newlyBlocked: false,
    reason: '',
    toolName,
    message: '',
  }
}
