export type WorkTurnObservation = {
  readonly kind: 'started' | 'settled' | 'compacted'
  readonly threadId: string
  readonly projectId: string
  readonly turnId: string
  readonly inputId?: string
  readonly sessionId?: string | null
  readonly retryOfTurnId?: string
  readonly waitStartedAt?: string
  readonly status?: string
}
