// Only skip full timeline reconciliation on the single !sending -> sending transition
// from workspace.changed when every timeline input reference/scalar is unchanged.
export function isSendStartLayoutOnly(previous, next) {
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

export const isTurnStartMessage = (msg, inputId) =>
  msg?.role === 'user' && !msg.steeredAt && msg.inputId === inputId

export const isPendingStartCommitted = (inputId, messages) =>
  Boolean(inputId && messages?.some(msg => isTurnStartMessage(msg, inputId)))

export const pendingUserBubble = (task, thread) =>
  !task || isPendingStartCommitted(task.inputId, thread?.messages) ? null : task.row

export function isPendingFollowUpVisible(task, thread) {
  if (!task || task.type !== 'followUp') return false
  const id = task.body.inputId
  return !thread?.followUps?.some(item => item.id === id) &&
    !thread?.messages?.some(msg => msg?.role === 'user' && (msg.id === id || (!msg.steeredAt && msg.inputId === id)))
}
