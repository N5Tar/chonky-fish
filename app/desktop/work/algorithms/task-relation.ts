import { DESKTOP } from '../../../../core/contracts/spec.ts'
import type { DecisionReply } from './jev-choice.ts'

export type TaskRelation = 'new' | 'continue' | 'refine' | 'review' | 'rework' | 'unknown'
export type TaskDecision = TaskRelation | 'ignore'

export const TASK_DECISIONS: readonly TaskDecision[] = Object.freeze([
  'new', 'continue', 'refine', 'review', 'rework', 'ignore', 'unknown',
])

export function taskRelation(reply: DecisionReply): TaskDecision {
  if (!Number.isInteger(reply.index) || reply.index < 0 || reply.index >= TASK_DECISIONS.length) return 'unknown'
  const confidence = reply.probabilities?.[reply.index]
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < DESKTOP.work.taskAnalysis.minimumConfidence) return 'unknown'
  return TASK_DECISIONS[reply.index]
}
