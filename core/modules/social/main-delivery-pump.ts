import { publicError } from './core.ts'

export interface DeliveryConversation {
  readonly type: 'direct' | 'group' | 'channel'
  readonly id: string
  readonly guildId?: string
}

export interface DeliveryNotice {
  readonly unreadCount: number
  readonly connectionId: string
  readonly conversation: DeliveryConversation
}

export interface DeliveryPumpService {
  listNotices(): Promise<readonly DeliveryNotice[]>
  subscribe(listener: () => void): (() => void) | void
}

export interface DeliveryBridge {
  view(input: { readonly connectionId: string; readonly conversation: DeliveryConversation }): Promise<{ readonly status?: string } | null | undefined>
  processReplies?(): Promise<{ readonly pending?: boolean } | null | undefined>
}

export type DeliveryPumpOptions<TTimer = ReturnType<typeof setTimeout>> = {
  readonly service: DeliveryPumpService
  readonly bridge: DeliveryBridge
  readonly retryMs?: number
} & (
  | { readonly setTimer?: undefined; readonly clearTimer?: undefined }
  | {
      readonly setTimer: (fn: () => void, delay: number) => TTimer
      readonly clearTimer?: (timer: TTimer) => void
    }
)

export interface DeliveryPumpStatus {
  automatic: true
  delivering: boolean
  pending: boolean
  lastResult: string | null
  lastError: string | null
}

export interface DeliveryPump {
  wake(): void
  run(): Promise<void>
  inspect(): DeliveryPumpStatus
  close(): Promise<void>
}

/** Arrival-driven, bounded draining; a busy/unavailable main session retains the inbox. */
export function createMainDeliveryPump<TTimer = ReturnType<typeof setTimeout>>(
  options: DeliveryPumpOptions<TTimer>,
): DeliveryPump {
  const { service, bridge, retryMs = 2000 } = options
  let closed = false
  let timer: { cancel(): void } | null = null
  let running: Promise<void> | null = null
  let requested = false
  let lastError: string | null = null
  let lastResult: string | null = null
  let cursor = 0

  function schedule(delay: number): void {
    if (closed || timer !== null) return
    const fire = (): void => { timer = null; void run() }
    if (options.setTimer !== undefined) {
      const { setTimer, clearTimer } = options
      const handle = setTimer(fire, delay)
      if (typeof handle === 'object' && handle !== null && 'unref' in handle && typeof handle.unref === 'function') {
        handle.unref()
      }
      timer = { cancel: () => { clearTimer?.(handle) } }
    } else {
      const handle = setTimeout(fire, delay)
      handle.unref?.()
      timer = { cancel: () => { clearTimeout(handle) } }
    }
  }

  function wake(): void {
    if (closed) return
    requested = true
    if (!running) schedule(0)
  }

  function run(): Promise<void> {
    if (closed) return Promise.resolve()
    if (running) { requested = true; return running }
    requested = false
    running = (async () => {
      let retry = false
      try {
        const replyState = await bridge.processReplies?.()
        retry = replyState?.pending === true
        const all = (await service.listNotices()).filter(row => row.unreadCount > 0)
        const total = all.length
        const span = Math.min(32, total)
        const start = total > 0 ? cursor % total : 0
        cursor = total > 0 ? (start + span) % total : 0
        lastError = null
        for (let index = 0; index < span; index++) {
          if (closed) break
          const notice = all[(start + index) % total]
          try {
            const result = await bridge.view({ connectionId: notice.connectionId, conversation: notice.conversation })
            lastResult = result?.status ?? null
            if (result?.status === 'busy' || result?.status === 'pending') { retry = true; continue }
          } catch (error) { lastError = publicError(error); retry = true }
        }
        if (!closed) retry ||= (await service.listNotices()).some(row => row.unreadCount > 0)
      } catch (error) { lastError = publicError(error); retry = true }
      finally {
        running = null
        // Backoff applies even to repeated arrival notifications while the target is busy.
        if (!closed && (retry || requested)) schedule(retry ? retryMs : 0)
      }
    })()
    return running
  }

  const unsubscribe = service.subscribe(wake)
  wake() // Recover any still-unread arrivals on Host restart, never create a target session.
  return {
    wake,
    run,
    inspect: () => ({ automatic: true, delivering: running !== null, pending: lastResult === 'busy' || lastResult === 'pending', lastResult, lastError }),
    async close() {
      if (closed) { await running; return }
      closed = true
      timer?.cancel()
      timer = null
      unsubscribe?.()
      await running
    },
  }
}
