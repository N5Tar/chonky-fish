import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { isAgyModelWarning } from '../algorithms/agy-outcome.ts'
import { boundStepDetail } from './agy-steps.ts'
import { isRecord, isToken } from './rpc.ts'
import type { RpcMessage } from './rpc-types.ts'
import type { AgyTextRpc, AgyToolEvent } from './agy-types.ts'

// ACP sends two independent client-facing text streams. A chunk appends,
// a full message replaces the current segment, and tools separate segments.
// Only consume text blocks. Never project tool kind=think, signatures or _meta.
const { maxStepChars, pushDelayMs } = DESKTOP.work
const blockText = (block: unknown): string =>
  isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : ''

export function extractAgyTextBlocks(content: unknown, chunk: boolean): string {
  if (chunk) return blockText(content)
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const item of content) {
    const part = blockText(item)
    if (part) out = out ? out + '\n' + part : part
  }
  return out
}

interface TextSegment {
  readonly reasoning: boolean
  readonly id: number
  source: string | null
  detail: string
  last?: number
  pending?: boolean
}

export function agyText(rpc: AgyTextRpc) {
  let current: TextSegment | null = null
  let sequence = 0
  let answerId: number | undefined
  let candidate: string | null = ''
  function publish(status: 'running' | 'completed'): void {
    if (!current) return
    const { id, detail } = current
    if (!detail.trim()) return
    const summary = detail.trim().split('\n', 1)[0].replace(/^\*\*(.+)\*\*$/, '$1')
    rpc.emit({ type: 'step', kind: 'reasoning', id, title: '分析', status, summary, detail })
    current.last = Date.now()
    current.pending = false
  }
  function close(): void {
    if (current?.reasoning) publish('completed')
    current = null
  }
  function receive(event: AgyToolEvent): void {
    const updateKind = typeof event.sessionUpdate === 'string' ? event.sessionUpdate : ''
    const reasoning = updateKind.startsWith('agent_thought')
    const chunk = updateKind.endsWith('_chunk')
    const value = extractAgyTextBlocks(event.content, chunk)
    if (!value) return
    const source = isToken(event.messageId) ? event.messageId : null
    if (current && (current.reasoning !== reasoning || (source && current.source && current.source !== source))) close()
    if (!current) current = { reasoning, source, id: ++sequence, detail: '' }
    current.source ??= source
    if (!reasoning) {
      if (rpc.options.provider === 'agy') {
        answerId ??= current.id
        if (current.id !== answerId) candidate = null
        else if (!chunk || candidate !== null) {
          const next = chunk ? (candidate ?? '') + value : value
          candidate = next.length <= DESKTOP.work.maxStepSummaryChars ? next : null
        }
      }
      rpc.emit({ type: 'delta', id: current.id, text: value, ...(!chunk && { replace: true }) })
      return
    }
    // Bound transient state too. stepContent masks credentials and marks omissions before storage.
    current.detail = boundStepDetail(chunk ? current.detail + value : value, maxStepChars)
    if (!chunk || current.last == null || Date.now() - current.last >= pushDelayMs) publish('running')
    else current.pending = true
  }
  // Flush the end of a burst even if the CLI pauses before its next tool.
  // Keep writes in the turn loop so errors still abort the turn normally.
  async function next(timeout?: number): Promise<RpcMessage | null> {
    const frame = rpc.next(timeout)
    const last = current?.last
    if (!current?.pending || last == null) return frame
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const idle = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), Math.max(0, last + pushDelayMs - Date.now()))
      })
      if (await Promise.race([frame, idle]) === undefined) publish('running')
    } finally { clearTimeout(timer) }
    return frame
  }
  return {
    receive,
    close,
    next,
    suggestRetry: (): boolean => Boolean(candidate && isAgyModelWarning(candidate) && !rpc.options.text.includes(candidate.trim())),
  }
}
