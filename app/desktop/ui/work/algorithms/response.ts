// T3 Code v0.1.13: deriveTerminalAssistantMessageIds, readResponseSubagents,
// captureAssistantMessageOpening and assistantCitationLabel. See ../T3-LICENSE.txt.
import type {
  AssistantMessage,
  DraftCitationEntry,
  ReplyReference,
  TimelineMessage,
  TimelineRow,
  TimelineThread,
} from '../timeline-types.ts'

declare const __WORK_COMPOSER__: {
  readonly replyPreviewChars: number
  readonly replyLabelChars: number
  readonly replyAgents: number
}

const ACTIVE_STATUSES = new Set(['starting', 'running', 'waiting', 'cancelling', 'unknown'])

export function responseRows(
  rows: readonly TimelineRow[],
  thread: TimelineThread | null | undefined,
  forking?: string | null,
  canRetry?: boolean,
): TimelineRow[] {
  const terminal = new Map<string | number, AssistantMessage>()
  let unkeyed = 0
  for (const row of rows) {
    if (row.role === 'user') unkeyed += 1
    if (row.role === 'assistant') terminal.set(row.turnId ?? unkeyed, row)
  }
  const last = new Set(terminal.values())
  const completedTurns = thread?.completedTurns
  const threadStatus = thread?.status ?? ''
  return rows.map(row => {
    if (row.role === 'user') return { ...row, forking: row.id === forking }
    if (row.role !== 'assistant') return row
    const current = !row.turnId || row.turnId === thread?.turnId
    if (!last.has(row) || (current && ACTIVE_STATUSES.has(threadStatus))) return { ...row, hideMeta: true }
    const completed = row.turnId && completedTurns && Object.hasOwn(completedTurns, row.turnId)
      ? completedTurns[row.turnId]
      : undefined
    return {
      ...row,
      completedAt: completed?.completedAt ?? row.updatedAt,
      forkable: Boolean(row.turnId) && row.status !== 'continuation' && (Boolean(completed) || (current && threadStatus === 'completed')),
      retry: row.turnId && current && thread?.retrySuggested && thread?.canRetry ? (canRetry ? 'ready' : 'disabled') : null,
      forking: row.id === forking,
    }
  })
}

const EXCLUDED_SELECTOR =
  'button,input,textarea,select,[role=button],[contenteditable],[hidden],[aria-hidden=true],svg,script,style,template,noscript,.chat-markdown-codeblock-header'
const BLOCK_SELECTOR =
  'address,article,aside,blockquote,br,dd,div,dl,dt,figcaption,figure,footer,h1,h2,h3,h4,h5,h6,header,hr,li,main,nav,ol,p,pre,section,table,td,th,tr,ul'
const clip = (text: string, length: number): string => text.slice(0, length).replace(/[\uD800-\uDBFF]$/, '')

// Native completion and dictation still replace plain text in the textarea.
// Move only atoms outside the replaced slice, never infer new ones from pasted text.
export function moveCitations(
  citations: readonly DraftCitationEntry[] | undefined,
  start: number,
  end: number,
  inserted: number,
): DraftCitationEntry[] | undefined {
  return citations?.flatMap(entry => {
    if (entry.offset < start) return [entry]
    if (entry.offset < end) return []
    return [{ ...entry, offset: entry.offset + inserted - (end - start) }]
  })
}

export function replaceDraftText(
  { text, citations }: { readonly text: string; readonly citations?: readonly DraftCitationEntry[] },
  next: string,
): readonly DraftCitationEntry[] | undefined {
  if (!citations || text === next) return citations
  let start = 0
  let after = 0
  const common = Math.min(text.length, next.length)
  while (start < common && text[start] === next[start]) start += 1
  while (after < common - start && text.at(-after - 1) === next.at(-after - 1)) after += 1
  return moveCitations(citations, start, text.length - after, next.length - start - after)
}

// Read the rendered opening and its range together. A real text selection
// belongs to the user, even when a quote is being revealed.
export function responseOpening(root: Node): { text: string; range: Range } {
  const limit = __WORK_COMPOSER__
  let text = ''
  let separator = false
  const range = document.createRange()
  function visit(node: Node): void {
    if (text.length >= limit.replyPreviewChars) return
    if (node.nodeType === Node.TEXT_NODE) {
      const textNode = node as Text
      const start = text ? 0 : textNode.length - textNode.data.trimStart().length
      if (start >= textNode.length) return
      if (!text) range.setStart(textNode, start)
      const prefix = separator && text ? '\n' : ''
      const part = clip(textNode.data.slice(start), limit.replyPreviewChars - text.length - prefix.length)
      if (!part) return
      text += prefix + part
      separator = false
      range.setEnd(textNode, start + part.length)
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const element = node as Element
    if (element.matches(EXCLUDED_SELECTOR)) return
    const boundary = element.matches(BLOCK_SELECTOR)
    if (boundary) separator = true
    for (const child of element.childNodes) visit(child)
    if (boundary) separator = true
  }
  visit(root)
  return { text: text.trim().replace(/\s+/g, ' '), range }
}

export function responseReference(
  root: Node,
  message: Pick<AssistantMessage, 'id' | 'turnId' | 'text'>,
  messages: readonly TimelineMessage[],
): ReplyReference {
  const limit = __WORK_COMPOSER__
  const agents = new Set<string>()
  for (let i = messages.findIndex(row => row.id === message.id) - 1; i >= 0; i -= 1) {
    const row = messages[i]!
    if (row.role === 'user' || row.turnId !== message.turnId) break
    if (row.role === 'agent') agents.add(row.agentHistory ? row.summary || '子智能体' : row.title || '子智能体')
  }
  const text = responseOpening(root).text || clip(message.text.trim(), limit.replyPreviewChars).replace(/\s+/g, ' ')
  return { messageId: message.id, text, agents: [...agents].reverse().slice(0, limit.replyAgents) }
}

export function responseLabel({ text }: { readonly text: string }): string {
  const limit = __WORK_COMPOSER__
  return text.length > limit.replyLabelChars ? clip(text, limit.replyLabelChars) + '…' : text
}

export function responseTime(value: string | number | Date | null | undefined): { text: string; title: string } | undefined {
  if (value == null) return undefined
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return undefined
  const now = new Date()
  const day = now.toDateString() !== date.toDateString()
  return {
    text: date.toLocaleString(undefined, {
      ...(day && { month: 'short', day: 'numeric' }),
      hour: 'numeric',
      minute: '2-digit',
    }),
    title: date.toLocaleString(),
  }
}

export function responseOpacity(elapsed: number, reduced: boolean): string | undefined {
  if (elapsed >= 3000) return undefined
  const intensity = !reduced && elapsed < 975 ? 0.7 + 0.3 * Math.sin((elapsed / 650) * 2 * Math.PI) : 1
  return 45 * intensity * Math.min(1, (3000 - elapsed) / 450) + '%'
}
