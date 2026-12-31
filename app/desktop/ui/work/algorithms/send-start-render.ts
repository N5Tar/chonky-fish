import type { IssueSummary, TimelineMessage, TimelineThread, UserMessage } from '../timeline-types.ts'

export interface FollowUpEntry {
  readonly id: string
}

export interface SendStartThread extends Pick<TimelineThread, 'id' | 'status' | 'turnId' | 'forkedFrom' | 'messages'> {
  readonly followUps?: readonly FollowUpEntry[]
}

export interface SendStartSnapshot {
  readonly fromWorkspace?: boolean
  readonly reason?: string
  readonly ready: boolean
  readonly disconnected: boolean
  readonly sending: boolean
  readonly thread: SendStartThread | null | undefined
  readonly threads: readonly unknown[]
  readonly messages: readonly TimelineMessage[] | undefined
  readonly pendingMessage: UserMessage | null | undefined
  readonly status: string | undefined
  readonly turnId: string | undefined
  readonly issues: readonly IssueSummary[] | undefined
  readonly providers: unknown
  readonly cwd: string | undefined
  readonly locale: string
  readonly forking: string | undefined
  readonly canRetry: boolean
}

export interface PendingStartTask {
  readonly inputId: string
  readonly row: UserMessage
}

export interface PendingFollowUpTask {
  readonly type: string
  readonly body: {
    readonly inputId: string
  }
}

// Only skip full timeline reconciliation on the single !sending -> sending transition
// from workspace.changed when every timeline input reference/scalar is unchanged.
export function isSendStartLayoutOnly(
  previous: SendStartSnapshot | null | undefined,
  next: SendStartSnapshot | null | undefined,
): boolean {
  if (!previous || !next || !next.fromWorkspace || next.reason !== undefined) return false
  if (previous.sending || !next.sending) return false
  return previous.ready === next.ready &&
    previous.disconnected === next.disconnected &&
    previous.thread === next.thread &&
    previous.threads === next.threads &&
    previous.messages === next.messages &&
    previous.pendingMessage === next.pendingMessage &&
    previous.status === next.status &&
    previous.turnId === next.turnId &&
    previous.issues === next.issues &&
    (!next.thread?.forkedFrom || previous.providers === next.providers) &&
    previous.cwd === next.cwd &&
    previous.locale === next.locale &&
    previous.forking === next.forking &&
    previous.canRetry === next.canRetry
}

export function isTurnStartMessage(msg: TimelineMessage | null | undefined, inputId: string): boolean {
  return msg?.role === 'user' && !msg.steeredAt && msg.inputId === inputId
}

export function isPendingStartCommitted(
  inputId: string | null | undefined,
  messages: readonly TimelineMessage[] | null | undefined,
): boolean {
  return Boolean(inputId && messages?.some(msg => isTurnStartMessage(msg, inputId)))
}

export function pendingUserBubble(
  task: PendingStartTask | null | undefined,
  thread: Pick<SendStartThread, 'messages'> | null | undefined,
): UserMessage | null {
  return !task || isPendingStartCommitted(task.inputId, thread?.messages) ? null : task.row
}

export function isPendingFollowUpVisible(
  task: PendingFollowUpTask | null | undefined,
  thread: Pick<SendStartThread, 'followUps' | 'messages'> | null | undefined,
): boolean {
  if (!task || task.type !== 'followUp') return false
  const id = task.body.inputId
  return !thread?.followUps?.some(item => item.id === id) &&
    !thread?.messages?.some(msg => msg?.role === 'user' && (msg.id === id || (!msg.steeredAt && msg.inputId === id)))
}
