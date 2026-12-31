// A clock adjustment must not postpone a pending conversation indefinitely.
export function remainingIdleMs(updatedAt: string, now: number, delay: number): number {
  const elapsed = now - Date.parse(updatedAt)
  return Number.isFinite(elapsed) ? Math.max(0, delay - Math.max(0, elapsed)) : delay
}
