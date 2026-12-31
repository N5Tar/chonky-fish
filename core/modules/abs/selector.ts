import { ABS_ACTIONS, resolveActionPolicy, type AbsActionInput, type AbsActionIntent } from './actions.ts'

export { ABS_ACTION_POLICY } from './actions.ts'

export interface AbsSelectorInput extends AbsActionInput {
  mode: string
  policy?: unknown
}

export interface AbsBlockedAction {
  intent: AbsActionIntent
  reason: string | undefined
}

export interface AbsSelectionResult {
  intent: AbsActionIntent | null
  score: number | null
  reason: 'mode_off' | 'owner_session_unavailable' | 'no_candidate' | 'selected'
  blocked?: AbsBlockedAction[]
  workStreakId?: string
  workMinutes?: number
}

interface Candidate {
  intent: AbsActionIntent
  priority: number
  score: number
  workStreakId?: string
  workMinutes?: number
}

const TIE_EPSILON = Number.EPSILON * 4

/**
 * Pure single-intent selector. Every action in the registry (actions.ts) answers the same
 * question: is its signal ready, and at what score. The selector only ranks the answers; it
 * knows no action by name.
 */
export function selectAbsAction(input: AbsSelectorInput): AbsSelectionResult {
  if (!input || !Number.isFinite(input.now) || (input.mode !== 'off' && input.mode !== 'shadow' && input.mode !== 'active')) {
    throw new TypeError('Invalid ABS selector input')
  }
  if (input.mode === 'off') return { intent: null, score: null, reason: 'mode_off' }
  if (typeof input.currentSessionId !== 'string' || !input.currentSessionId) {
    return { intent: null, score: null, reason: 'owner_session_unavailable' }
  }
  const policy = resolveActionPolicy(input.policy)
  const candidates: Candidate[] = []
  const blocked: AbsBlockedAction[] = []
  for (let i = 0; i < ABS_ACTIONS.length; i++) {
    const action = ABS_ACTIONS[i]
    const signal = action.signal({ input, policy })
    if (signal.ready && signal.score !== null) {
      candidates.push({ intent: action.intent, priority: action.priority, score: signal.score, ...signal.extra })
    } else {
      blocked.push({ intent: action.intent, reason: signal.blockedReason })
    }
  }
  if (candidates.length === 0) return { intent: null, score: null, reason: 'no_candidate', blocked }
  // Treat only floating-point representation noise as a mathematical score tie.
  if (candidates.length > 1) {
    candidates.sort((a, b) => {
      const difference = b.score - a.score
      if (Math.abs(difference) > TIE_EPSILON) return difference
      return b.priority - a.priority
    })
  }
  const winner = candidates[0]
  const output: AbsSelectionResult = { intent: winner.intent, score: winner.score, reason: 'selected', blocked }
  if (winner.workStreakId !== undefined) output.workStreakId = winner.workStreakId
  if (winner.workMinutes !== undefined) output.workMinutes = winner.workMinutes
  return output
}
