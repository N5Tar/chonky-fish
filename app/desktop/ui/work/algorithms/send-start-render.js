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
    previous.status === next.status &&
    previous.turnId === next.turnId &&
    previous.issues === next.issues &&
    (!next.thread?.forkedFrom || previous.providers === next.providers) &&
    previous.cwd === next.cwd &&
    previous.locale === next.locale &&
    previous.forking === next.forking &&
    previous.canRetry === next.canRetry
}
