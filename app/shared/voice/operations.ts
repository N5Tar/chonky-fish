import { createHash } from 'node:crypto'
import { LIMITS } from '../../../core/contracts/spec.ts'
import { codedError, isPlainObject, readErrorCode } from '../http/json-body.ts'
import type { VoiceOwner, VoiceSource } from '../storage/voice/repository.ts'
import type { VoiceAudioFormat, VoiceProviderBinding, VoiceProviderEvent } from './providers/aliyun-qwen-tts.ts'

const MAX_ACTIVE = 16
const MAX_COMPLETED = 256

export interface VoiceOperationWriter {
  append(data: Uint8Array): Promise<unknown>
  commit(): Promise<{ readonly audio?: unknown } | null | undefined>
  abort(): Promise<unknown>
}

export interface VoiceOperationRepository {
  beginAudio?(input: {
    owner: VoiceOwner
    source: VoiceSource
    textDigest: string
    voiceId: string
    format: VoiceAudioFormat
    operationId: string
  }): Promise<VoiceOperationWriter | null | undefined>
}

export interface VoiceOperationProvider {
  readonly id?: string
  synthesize(input: {
    binding: VoiceProviderBinding
    text: string
    expressionTag: string | null
    operationId: string
    signal: AbortSignal
    format: 'pcm'
  }): AsyncIterable<VoiceProviderEvent>
}

export interface VoiceOperationLogger {
  warn?(...args: unknown[]): void
}

export interface CreateVoiceOperationManagerOptions {
  readonly repository?: VoiceOperationRepository | null
  readonly now?: () => number
  readonly maxActive?: number
  readonly operationTtlMs?: number
  readonly logger?: VoiceOperationLogger | null
}

export interface VoiceOperationRunOptions {
  readonly operationId: string
  readonly owner: VoiceOwner
  readonly source: VoiceSource
  readonly text: string
  readonly voiceId: string
  readonly provider: VoiceOperationProvider
  readonly binding: VoiceProviderBinding
  readonly signal?: AbortSignal
  readonly isCurrent?: () => boolean
  readonly save?: boolean
  readonly expressionTag?: string | null
}

export interface VoiceOperationHandle {
  readonly events: AsyncIterable<VoiceProviderEvent>
  cancel(reason?: string): void
  readonly signal: AbortSignal
}

export interface VoiceOperationManager {
  run(options: VoiceOperationRunOptions): VoiceOperationHandle
  setRepository(value: VoiceOperationRepository | null | undefined): void
  cancel(operationId: string, reason?: string): boolean
  abortAll(reason?: string): void
  close(): void
  readonly activeCount: number
}

interface ActiveOperation {
  readonly operationId: string
  readonly controller: AbortController
  readonly digest: string
  readonly source: unknown
  readonly startedAt: number
  updatedAt: number
}

interface CompletedOperation {
  readonly digest: string
  readonly source: unknown
  readonly updatedAt: number
  readonly audio: unknown
}

function isAudioFormat(value: unknown): value is VoiceAudioFormat {
  return isPlainObject(value) && typeof value.codec === 'string'
}

/**
 * Owns one provider operation and its optional archive writer. Provider events
 * are forwarded immediately; persistence errors only disable this archive.
 */
export function createVoiceOperationManager({
  repository = null,
  now = Date.now,
  maxActive = MAX_ACTIVE,
  operationTtlMs = LIMITS.voiceOperationTtlMs,
  logger = null,
}: CreateVoiceOperationManagerOptions = {}): VoiceOperationManager {
  const active = new Map<string, ActiveOperation>()
  const completed = new Map<string, CompletedOperation>()
  let archive: VoiceOperationRepository | null = repository
  let closed = false
  const warn = (error: unknown) => {
    try {
      logger?.warn?.('[chonkyfish/voice] audio archive failed', readErrorCode(error) || error)
    } catch {
      /* ignore logger errors */
    }
  }
  function prune(): void {
    const cutoff = now() - operationTtlMs
    for (const [id, value] of completed) {
      if (value.updatedAt < cutoff) completed.delete(id)
    }
    while (completed.size > MAX_COMPLETED) {
      const oldest = completed.keys().next().value
      if (oldest === undefined) break
      completed.delete(oldest)
    }
  }
  function run({
    operationId,
    owner,
    source,
    text,
    voiceId,
    provider,
    binding,
    signal,
    isCurrent = () => true,
    save = true,
    expressionTag = null,
  }: VoiceOperationRunOptions): VoiceOperationHandle {
    if (closed) throw codedError('VOICE_OPERATION_CLOSED')
    prune()
    if (typeof operationId !== 'string' || !operationId || operationId.length > 128 || active.size >= maxActive) {
      throw codedError(active.size >= maxActive ? 'VOICE_BUSY' : 'INVALID_ARGUMENT')
    }
    if (active.has(operationId)) throw codedError('VOICE_OPERATION_IN_PROGRESS')
    const existing = completed.get(operationId)
    const digest = createHash('sha256').update(text).digest('hex')
    if (existing) {
      if (existing.digest !== digest || JSON.stringify(existing.source) !== JSON.stringify(source)) {
        throw codedError('VOICE_OPERATION_CONFLICT')
      }
      throw codedError('VOICE_OPERATION_ALREADY_COMPLETED')
    }
    const controller = new AbortController()
    const abort = () => controller.abort(signal?.reason)
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
    const startedAt = now()
    const operation: ActiveOperation = { operationId, controller, digest, source, startedAt, updatedAt: startedAt }
    active.set(operationId, operation)
    const events = (async function* (): AsyncGenerator<VoiceProviderEvent, void, unknown> {
      let writer: VoiceOperationWriter | null = null
      let successful = false
      let archived: { readonly audio?: unknown } | null = null
      let bytes = 0
      const target = save ? archive : null
      try {
        if (controller.signal.aborted) throw codedError('TTS_CANCELLED')
        if (save && (repository || target) && provider.id !== 'aliyun-qwen-tts' && provider.id !== 'windows-system-speech') {
          throw codedError('VOICE_PROVIDER_UNSUPPORTED')
        }
        for await (const event of provider.synthesize({
          binding,
          text,
          expressionTag,
          operationId,
          signal: controller.signal,
          format: 'pcm',
        })) {
          if (controller.signal.aborted) throw codedError('TTS_CANCELLED')
          if (event?.type === 'audio') {
            if (!(event.data instanceof Uint8Array) || !event.data.length || !isAudioFormat(event.format)) {
              throw codedError('TTS_INVALID_AUDIO')
            }
            const first = bytes === 0
            bytes += event.data.byteLength
            if (bytes > LIMITS.voiceAudioBytes) throw codedError('TTS_LIMIT_EXCEEDED')
            // Never retry an archive after losing its prefix, or write into a replacement store.
            if (first && target === archive && target?.beginAudio) {
              try {
                const opened = await target.beginAudio({
                  owner,
                  source,
                  textDigest: digest,
                  voiceId,
                  format: event.format,
                  operationId,
                })
                writer = opened ?? null
              } catch (error) {
                warn(error)
                writer = null
              }
            }
            if (writer) {
              try {
                await writer.append(event.data)
              } catch (error) {
                warn(error)
                try {
                  await writer.abort()
                } catch {
                  /* ignore abort error */
                }
                writer = null
              }
            }
            yield event
          } else if (event?.type === 'complete') {
            if (successful || !bytes) throw codedError('TTS_INVALID_RESPONSE')
            if (controller.signal.aborted || !isCurrent()) throw codedError('TTS_CANCELLED')
            successful = true
            if (writer) {
              try {
                archived = (await writer.commit()) ?? null
                writer = null
              } catch (error) {
                warn(error)
                try {
                  await writer?.abort()
                } catch {
                  /* ignore abort error */
                }
                writer = null
              }
            }
            operation.updatedAt = now()
            yield {
              type: 'complete',
              receipt: {
                ...(event.receipt || {}),
                archived: Boolean(archived?.audio),
                audio: archived?.audio || null,
              },
            }
            return
          } else {
            throw codedError('TTS_INVALID_RESPONSE')
          }
        }
        if (!successful) throw codedError('TTS_INCOMPLETE')
      } finally {
        // Also release an incomplete archive when the consumer stops iterating.
        if (writer) {
          try { await writer.abort() } catch (error) { warn(error) }
        }
        signal?.removeEventListener('abort', abort)
        active.delete(operationId)
        if (successful) {
          completed.set(operationId, { digest, source, updatedAt: now(), audio: archived?.audio || null })
        }
      }
    })()
    return {
      events,
      cancel(reason = 'cancelled') {
        if (!controller.signal.aborted) controller.abort(codedError('TTS_CANCELLED', reason))
      },
      get signal() {
        return controller.signal
      },
    }
  }
  return {
    run,
    setRepository(value) {
      archive = value || null
    },
    cancel(operationId, reason) {
      const item = active.get(operationId)
      if (!item) return false
      item.controller.abort(codedError('TTS_CANCELLED', reason || 'cancelled'))
      return true
    },
    abortAll(reason = 'closed') {
      for (const item of active.values()) item.controller.abort(codedError('TTS_CANCELLED', reason))
    },
    close() {
      if (closed) return
      closed = true
      this.abortAll('closed')
      active.clear()
      completed.clear()
    },
    get activeCount() {
      return active.size
    },
  }
}
