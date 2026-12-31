import { createHash } from 'node:crypto'
import { EPISODES } from '../../../../core/contracts/spec.ts'
import { setImmediate } from 'node:timers/promises'
import type { EpisodeEvidence, EpisodeInput, EpisodeSourceRole } from '../../../../core/modules/memory/types.ts'
import { safeEpisodeText } from './algorithms/redact.ts'

export interface EpisodeEventRef {
  readonly sessionId: string
  readonly epoch: string | number | undefined
}

export interface EpisodeEventMessage {
  readonly id: string | number | readonly unknown[]
  readonly text: string
  readonly role?: EpisodeSourceRole
  readonly at?: string | number
  readonly ids?: readonly string[]
}

export interface EpisodeMessagePart extends EpisodeEventMessage {
  readonly sourceId: string
  readonly partial?: true
}

export interface EpisodeEvent<M extends EpisodeEventMessage = EpisodeEventMessage> extends EpisodeEventRef {
  readonly messages: readonly M[]
}

export interface EpisodeEventSnapshot {
  readonly generation: string
  readonly through?: string | null
  readonly records?: readonly EpisodeEvidence[]
}

export interface EpisodeEventStore {
  snapshot(): EpisodeEventSnapshot | Promise<EpisodeEventSnapshot>
  form(
    generation: string,
    through: string | null,
    inputs: readonly EpisodeInput[],
    cursor?: string | null,
    signal?: AbortSignal,
  ): EpisodeEventSnapshot | void | Promise<EpisodeEventSnapshot | void>
}

export type EpisodeBatchExtractor<M extends EpisodeEventMessage = EpisodeEventMessage> = (
  messages: readonly (M & EpisodeMessagePart)[],
  options: { readonly signal: AbortSignal },
) => readonly EpisodeInput[] | Promise<readonly EpisodeInput[]>

export interface ConsumeEpisodeEventOptions<M extends EpisodeEventMessage = EpisodeEventMessage> {
  readonly signal: AbortSignal
  readonly enabled: () => boolean
  readonly store: EpisodeEventStore
  readonly extract: EpisodeBatchExtractor<M>
  readonly onCommit?: (result: EpisodeEventSnapshot | void, batch: readonly (M & EpisodeMessagePart)[]) => void
  readonly onInterruptedWrite?: (result: EpisodeEventSnapshot | void) => void
}

export interface EpisodeRuntimeEventSource {
  readonly epoch: string | number
  on(
    event: 'context/compaction',
    handler: (event: EpisodeEvent, afterTurn?: Promise<readonly EpisodeEventMessage[]>) => void,
  ): () => void
  on(event: 'reset', handler: () => void): () => void
}

export interface SubscribeEpisodeEventsOptions {
  readonly store: EpisodeEventStore
  readonly extract: EpisodeBatchExtractor
  readonly enabled: () => boolean
  readonly onError?: (code: string) => void
}

export interface EpisodeEventSubscription {
  cancel(): void
  readonly signal: AbortSignal
  idle(): Promise<void>
  close(): void
}

export const sourceKey = (event: EpisodeEventRef, message: { readonly id: unknown }): string =>
  createHash('sha256')
    .update(JSON.stringify([event.sessionId, event.epoch, message.id]))
    .digest('hex')
    .slice(0, 32)

function parts<M extends EpisodeEventMessage>(event: EpisodeEvent<M>, message: M): (M & EpisodeMessagePart)[] {
  const { batchChars } = EPISODES
  const sourceId = sourceKey(event, message)
  const { text } = message
  if (text.length <= batchChars) return [{ ...message, sourceId }]
  // A credential must not become two innocuous fragments at a batch boundary.
  if (!safeEpisodeText(text)) return [{ ...message, text: '', sourceId }]
  const result: (M & EpisodeMessagePart)[] = []
  let start = 0
  while (text.length - start > batchChars) {
    let end = start + batchChars
    const line = text.lastIndexOf('\n', end - 1)
    if (line >= start) end = line + 1
    else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--
    result.push({ ...message, text: text.slice(start, end), partial: true, sourceId: sourceKey(event, { id: [message.id, end] }) })
    start = end
  }
  result.push({ ...message, text: text.slice(start), sourceId })
  return result
}

// Each host selects the new conversation messages and supplies its own extractor.
// An empty list is a successful pass. Failure leaves the cursor unchanged for the next event.
export async function consumeEpisodeEvent<M extends EpisodeEventMessage>(
  event: EpisodeEvent<M>,
  { signal, enabled, store, extract, onCommit, onInterruptedWrite }: ConsumeEpisodeEventOptions<M>,
): Promise<void> {
  await setImmediate()
  const active = () => !signal.aborted && enabled()
  if (!active() || !event.messages.length) return
  const snapshot = await store.snapshot()
  const { generation, through } = snapshot
  if (!active()) return
  const messages = event.messages.flatMap(item => parts(event, item))
  let index = messages.findIndex(item => item.sourceId === through) + 1
  // The file cursor can survive a crash before the host acknowledged the batch.
  if (index) onCommit?.(snapshot, messages.slice(0, index).filter(item => !item.partial))
  let cursor = through
  while (index < messages.length && active()) {
    const batch: (M & EpisodeMessagePart)[] = []
    let chars = 0
    while (index < messages.length && chars + messages[index].text.length <= EPISODES.batchChars) {
      const item = messages[index++]
      batch.push(item)
      chars += item.text.length
    }
    const last = batch.at(-1)!.sourceId
    const inputs = await extractBatch(extract, batch.filter(item => item.text), { signal })
    if (!active()) return
    const result = await store.form(generation, last, inputs, cursor, signal)
    if (active()) onCommit?.(result, batch.filter(item => !item.partial))
    else onInterruptedWrite?.(result)
    cursor = last
  }
}

export function subscribeEpisodeEvents(
  runtime: EpisodeRuntimeEventSource,
  { store, extract, enabled, onError }: SubscribeEpisodeEventsOptions,
): EpisodeEventSubscription {
  let pending: Promise<void> = Promise.resolve()
  let controller = new AbortController()
  const off = runtime.on('context/compaction', (event, afterTurn) => {
    const { signal } = controller
    function enqueue(messages: readonly EpisodeEventMessage[]): void {
      if (signal.aborted || !messages.length) return
      pending = pending.then(() => consumeEpisodeEvent({ ...event, messages }, {
        signal, store, extract, enabled: () => runtime.epoch === event.epoch && enabled(),
      })).catch(() => {
        if (!signal.aborted) onError?.('EPISODE_EXTRACTION_FAILED')
      })
    }
    if (afterTurn) afterTurn.then(enqueue)
    else enqueue(event.messages)
  })
  function cancel(): void {
    controller.abort()
    controller = new AbortController()
  }
  const offReset = runtime.on('reset', cancel)
  return {
    cancel, get signal() { return controller.signal },
    idle: () => pending,
    close() { controller.abort(); off(); offReset() },
  }
}

async function extractBatch<M extends EpisodeEventMessage>(
  extract: EpisodeBatchExtractor<M>,
  messages: readonly (M & EpisodeMessagePart)[],
  options: { readonly signal: AbortSignal },
): Promise<EpisodeInput[]> {
  if (!messages.length) return []
  const inputs = await extract(messages, options)
  if (!Array.isArray(inputs)) throw new Error('INVALID_BATCH')
  const seen = new Map(messages.map(item => [item.sourceId, new Set<string>()]))
  const accepted: EpisodeInput[] = []
  for (const input of inputs) {
    const bodies = seen.get(input?.sourceId)
    if (!bodies || bodies.has(input.body) || bodies.size >= EPISODES.maxPerMessage) continue
    const index = bodies.size
    bodies.add(input.body)
    const sourceId = index ? createHash('sha256').update(input.sourceId + '/' + index).digest('hex').slice(0, 32) : input.sourceId
    accepted.push({ ...input, sourceId })
  }
  if (inputs.length && !accepted.length) throw new Error('INVALID_SOURCE')
  return accepted
}
