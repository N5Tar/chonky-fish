/**
 * Pure per-turn anti-spin calculation for companion tool loops.
 * Stores only SHA-256 digests so raw tool arguments/results are never retained or logged.
 * Blocks only the repeated (tool name + canonical arguments) signature so other args/tools stay usable.
 */
import { createHash } from 'node:crypto'

export function createToolLoopGuardState() {
  return {
    lastCallSig: '',
    lastResultSig: '',
    noProgressStreak: 0,
    lastFailureSig: '',
    failureStreak: 0,
    blockedSigs: new Set(),
    blockedStreak: 0,
  }
}

export function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalizeValue(item))).join(',')}]`
  }
  const entries = Object.keys(value)
    .sort()
    .filter(key => value[key] !== undefined)
    .map(key => `${JSON.stringify(key)}:${canonicalizeValue(value[key])}`)
  return `{${entries.join(',')}}`
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

function normalizeToolName(name) {
  return typeof name === 'string' ? name.trim().slice(0, 64) : ''
}

export function toolCallSignature(name, rawArgs) {
  const toolName = normalizeToolName(name)
  let argsKey
  if (rawArgs === undefined || rawArgs === null || rawArgs === '') {
    argsKey = 'json:{}'
  } else if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (!trimmed) {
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
  return sha256(`${toolName}\0${argsKey}`)
}

export function toolResultFingerprint(resultText, isError = false) {
  return sha256(`${isError ? '1' : '0'}\0${String(resultText ?? '')}`)
}

export function isToolResultError(resultText, explicitError = false) {
  if (explicitError === true) return true
  if (typeof resultText !== 'string') return false
  const trimmed = resultText.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
  try {
    const parsed = JSON.parse(trimmed)
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.ok === false)
  } catch {
    return false
  }
}

export function checkToolStep(state, { name, rawArgs } = {}, limits) {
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

export function evaluateToolStep(state, { name, rawArgs, resultText, isError = false } = {}, limits) {
  const maxIdenticalNoProgress = limits.maxIdenticalNoProgress
  const maxConsecutiveFailures = limits.maxConsecutiveFailures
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
  const hitFailure = failureStreak >= maxConsecutiveFailures
  const hitNoProgress = !hitFailure && noProgressStreak >= maxIdenticalNoProgress
  if (hitFailure || hitNoProgress) {
    const blockedSigs = new Set(state.blockedSigs)
    blockedSigs.add(callSig)
    const reason = hitFailure ? 'repeated_failure' : 'no_progress'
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
      reason,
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
