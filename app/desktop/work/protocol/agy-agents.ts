// Track agy subagents across launch (invoke_subagent / swarm) and reuse (send_message).
// ACP v1.5 omits rawOutput on invoke_subagent, so we tail the parent's documented
// transcript.jsonl incrementally with bidirectional bounded matching (never FIFO-guessing
// across parallel cards or discarding early creation/completion entries).
import { createHash } from 'node:crypto'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import {
  completionForSession,
  isUuid,
  normalizeRoleName,
  normalizeSubagentIdentity,
  resolveSubagentBindings,
  summarizePromptForMatch,
  type ListStateEntry,
  type TranscriptBatch,
  type TranscriptCompletionEntry,
  type TranscriptCreatedEntry,
} from '../algorithms/agy-subagents.ts'
import { stepContent } from '../algorithms/step.ts'
import { isTerminalToolStatus, mergeAgyToolFields, projectAgyStepMessage, agyStep } from './agy-steps.ts'
import { extractAgyTextBlocks } from './agy-text.ts'
import { agyTranscriptPath, createAgyTranscriptTailer } from './agy-transcript.ts'
import { isRecord, isReference, isToken } from './rpc.ts'
import type {
  AgyAgentCard,
  AgyAgentEventMessage,
  AgyAgentsRpc,
  AgyToolEvent,
  AgyToolState,
  AgyToolStatus,
} from './agy-types.ts'

const limits = DESKTOP.work
const subLimits = DESKTOP.work.agySubagents
const string = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
const body = (detail: string): string => stepContent({ detail }, limits).detail
const launch = /^Run(?:ning)? (?:start_subagent|invoke_subagent)\??$/
const messageTool = /^Run(?:ning)? send_message\??$/
const embeddedId = /"conversation(?:Id|_id)"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i
const canonicalSession = (value: unknown): string => isUuid(value) ? value.trim().toLowerCase() : string(value)
const tentativeSources = new Set(['batch_order', 'standalone_single'])

interface TaskSpec {
  readonly native: boolean
  readonly asyncLaunch: boolean
  readonly reused?: boolean
  readonly recipient?: string
  readonly toolName: string
  readonly name: string
  readonly prompt: string
}

type EarlyUpdate =
  | { readonly step: true; readonly id: string; readonly event: AgyToolEvent }
  | { readonly step?: false; readonly id: string; readonly text: string; readonly append: boolean }

function rememberBounded(set: Set<string>, value: string, max: number): void {
  if (set.has(value)) return
  set.add(value)
  if (set.size > max) {
    const oldest = set.values().next()
    if (!oldest.done) set.delete(oldest.value)
  }
}

function pushBounded<T>(list: T[], item: T, max: number): void {
  list.push(item)
  if (list.length > max) list.shift()
}

function collectTextBlocks(blocks: unknown, texts: string[]): void {
  if (!Array.isArray(blocks)) return
  for (const part of blocks) {
    if (!isRecord(part)) continue
    if (part.type === 'content' && isRecord(part.content) && part.content.type === 'text' && typeof part.content.text === 'string') {
      texts.push(part.content.text)
    } else if (part.type === 'text' && typeof part.text === 'string') {
      texts.push(part.text)
    }
  }
}

function extractSessionId(event: AgyToolEvent): string | undefined {
  const rawOutput = isRecord(event.rawOutput) ? event.rawOutput : undefined
  const direct = rawOutput?.conversation_id ?? rawOutput?.conversationId
  if (isReference(direct)) return direct
  const texts: string[] = []
  if (typeof event.rawOutput === 'string') texts.push(event.rawOutput)
  else if (rawOutput) {
    for (const key of ['text', 'output', 'result']) {
      if (typeof rawOutput[key] === 'string') texts.push(rawOutput[key])
    }
    collectTextBlocks(rawOutput.content, texts)
  }
  collectTextBlocks(event.content, texts)
  for (const sample of texts) {
    const match = embeddedId.exec(sample)
    if (match && isReference(match[1])) return match[1]
  }
}

function tasks(tool: AgyToolState, event: AgyToolEvent, parent: string): TaskSpec[] | undefined {
  const meta = isRecord(event._meta) ? event._meta : undefined
  const antiMeta = isRecord(meta?.antigravity) ? meta.antigravity : undefined
  const swarm = isRecord(antiMeta?.swarm) ? antiMeta.swarm : undefined
  const input = isRecord(event.rawInput) ? event.rawInput : undefined
  const title = string(tool.title)
  const rawToolName = string(tool.name)
  if (swarm?.tool === 'swarm' || /^Run(?:ning)? swarm\??$/.test(title)) {
    if (string(swarm?.action ?? input?.action).toLowerCase() !== 'add') return
    const names = Array.isArray(input?.tasks) ? input.tasks : []
    const n = typeof input?.n === 'number' && Number.isSafeInteger(input.n) ? input.n : 0
    const count = Math.min(limits.maxHistoryAgents, Math.max(names.length, n, 1))
    return Array.from({ length: count }, (_, index) => ({
      native: true,
      asyncLaunch: true,
      toolName: 'swarm',
      name: string(input?.name) || string(input?.role),
      prompt: [string(input?.brief), string(names[index])].filter(Boolean).join('\n\n'),
    }))
  }
  if (messageTool.test(title) || rawToolName === 'send_message') {
    const recipient = string(input?.Recipient ?? input?.recipient)
    if (!isUuid(recipient) || canonicalSession(recipient) === canonicalSession(parent)) return
    return [{
      native: true,
      asyncLaunch: true,
      reused: true,
      toolName: 'send_message',
      recipient: canonicalSession(recipient),
      name: '',
      prompt: string(input?.Message ?? input?.message),
    }]
  }
  const native = launch.test(title) || /^(invoke_subagent|start_subagent)$/.test(rawToolName)
  if (!native && !/^(spawn_agent|delegate_task|subagent)$/i.test(rawToolName)) return
  const toolName = /^(start_subagent)$/i.test(rawToolName) || /start_subagent/.test(title) ? 'start_subagent' : 'invoke_subagent'
  const list: unknown[] = Array.isArray(input?.Subagents) && input.Subagents.length ? input.Subagents : [input]
  return list.slice(0, limits.maxHistoryAgents).map(entry => {
    const obj = isRecord(entry) ? entry : undefined
    return {
      native,
      asyncLaunch: native && list.length === 1,
      toolName: native ? toolName : '',
      name: string(obj?.Role) || (launch.test(title) ? '' : title),
      prompt: string(obj?.Prompt),
    }
  })
}

// Scoped to one parent prompt. Do not route permission requests, host
// messages, reasoning, arbitrary tool payloads or guessed transcript paths.
export function agyAgents(rpc: AgyAgentsRpc) {
  const parent = rpc.identity.sessionId ?? ''
  const parentCanonical = canonicalSession(parent)
  const sessions = new Map<string, AgyAgentCard | null>()
  const early = new Map<string, Array<{ readonly step?: false; readonly id: string; readonly text: string; readonly append: boolean }>>()
  const launching = new Set<AgyAgentCard>()
  const active = new Set<AgyAgentCard>()
  const unbound = new Set<AgyAgentCard>()
  const allCards: AgyAgentCard[] = []
  const conflictedSessions = new Set<string>()
  const seenCreated = new Set<string>()
  const consumedCompletions = new Set<string>()
  const batches: TranscriptBatch[] = []
  const standaloneCreated: TranscriptCreatedEntry[] = []
  const completions: TranscriptCompletionEntry[] = []
  const listStates = new Map<string, ListStateEntry>()
  const createdLineById = new Map<string, number>()
  const transcriptPath = rpc.options.provider === 'agy' ? agyTranscriptPath(parent, rpc.options.runtime) : null
  const tailer = transcriptPath ? createAgyTranscriptTailer(transcriptPath) : null
  const turnStartedAtMs = Date.now()
  let activeBatch: TranscriptBatch | null = null
  let batchSeq = 0
  let minTimestampMs: number | null = null
  let buffered = 0
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let closed = false

  function emit(child: AgyAgentCard, message?: AgyAgentEventMessage | null, extra?: { nativeSessionId?: string; clearNativeSession?: true }): void {
    const { agentId, name, status } = child
    rpc.emit({
      type: 'agent', agentId, name, status,
      ...(child.session && { nativeSessionId: child.session }),
      ...extra,
      ...(message && { message }),
    })
  }
  function flushPrompt(child: AgyAgentCard): boolean {
    if (!child.prompt) return false
    const text = child.prompt
    child.prompt = ''
    emit(child, { id: 'task', role: 'user', text })
    return true
  }
  function clearEarly(): void {
    early.clear()
    buffered = 0
  }
  function drainEarly(session: string) {
    const queued = early.get(session)
    if (!queued?.length) return []
    early.delete(session)
    for (const item of queued) buffered = Math.max(0, buffered - item.text.length)
    return queued
  }
  function revokeBinding(child: AgyAgentCard | null | undefined, markConflict = true): void {
    const oldSession = child?.session
    if (!oldSession || !child) return
    if (markConflict) rememberBounded(conflictedSessions, oldSession, subLimits.maxTrackedIds)
    sessions.set(oldSession, null)
    child.session = ''
    child.bindingSource = ''
    emit(child, null, { nativeSessionId: '', clearNativeSession: true })
  }
  function bindSession(child: AgyAgentCard, rawSession: unknown, { allowReuse = false, source = 'acp' } = {}): boolean {
    if (!isReference(rawSession) || child.failed) return false
    const session = canonicalSession(rawSession)
    if (!session || session === parentCanonical) return false
    if (child.session) {
      if (child.session === session) {
        if (source === 'acp' && tentativeSources.has(child.bindingSource ?? '')) child.bindingSource = 'acp'
        return false
      }
      if (source === 'acp') {
        rememberBounded(conflictedSessions, session, subLimits.maxTrackedIds)
        if (tentativeSources.has(child.bindingSource ?? '')) {
          revokeBinding(child, true)
          const holder = sessions.get(session)
          if (holder && tentativeSources.has(holder.bindingSource ?? '')) revokeBinding(holder, true)
        }
      }
      return false
    }
    if (!allowReuse && conflictedSessions.has(session)) return false
    if (sessions.has(session) && !allowReuse) {
      const conflict = sessions.get(session)
      sessions.set(session, null)
      rememberBounded(conflictedSessions, session, subLimits.maxTrackedIds)
      if (conflict) revokeBinding(conflict, true)
      return false
    }
    const previous = sessions.get(session)
    if (allowReuse && previous?.name && (!child.name || child.name === '子智能体')) {
      child.name = previous.name
    }
    child.session = session
    child.bindingSource = source
    child.promptForMatch = ''
    child.minCompletionLine = createdLineById.get(session) ?? -1
    sessions.set(session, child)
    unbound.delete(child)
    launching.delete(child)
    return true
  }
  function stopPolling(): void {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null }
  }
  function clearTranscriptBuffers(): void {
    batches.length = 0
    standaloneCreated.length = 0
    completions.length = 0
    listStates.clear()
    seenCreated.clear()
    createdLineById.clear()
    consumedCompletions.clear()
    activeBatch = null
  }
  function recordListState(item: Omit<ListStateEntry, 'lineIndex'>, lineIndex: number): void {
    if (listStates.has(item.sessionId)) listStates.delete(item.sessionId)
    listStates.set(item.sessionId, { ...item, lineIndex })
    if (listStates.size > subLimits.maxPendingLists) {
      const oldest = listStates.keys().next()
      if (!oldest.done) listStates.delete(oldest.value)
    }
  }
  function ingestTranscript(): void {
    if (!tailer) return
    const { events, reset } = tailer.poll(subLimits.maxBytesPerPoll)
    if (reset) {
      clearTranscriptBuffers()
      minTimestampMs = turnStartedAtMs - limits.agentHistoryClockSkewMs
    }
    for (const entry of events) {
      if (minTimestampMs != null && entry.timestampMs != null && entry.timestampMs < minTimestampMs) continue
      if (entry.kind === 'boundary') {
        if (activeBatch) activeBatch.sealed = true
        activeBatch = null
      } else if (entry.kind === 'planner') {
        if (activeBatch) activeBatch.sealed = true
        if (entry.calls.length) {
          activeBatch = { id: ++batchSeq, lineIndex: entry.lineIndex, calls: entry.calls, created: [], sealed: false }
          pushBounded(batches, activeBatch, subLimits.maxPendingBatches)
        } else {
          activeBatch = null
        }
      } else if (entry.kind === 'created') {
        if (seenCreated.has(entry.sessionId)) continue
        rememberBounded(seenCreated, entry.sessionId, subLimits.maxTrackedIds)
        if (!createdLineById.has(entry.sessionId)) {
          if (createdLineById.size >= subLimits.maxTrackedIds) {
            const oldest = createdLineById.keys().next()
            if (!oldest.done) createdLineById.delete(oldest.value)
          }
          createdLineById.set(entry.sessionId, entry.lineIndex)
        }
        const holder = sessions.get(entry.sessionId)
        if (holder && holder.minCompletionLine < 0) holder.minCompletionLine = entry.lineIndex
        if (activeBatch && !activeBatch.sealed) {
          pushBounded(activeBatch.created, entry, subLimits.maxPendingCreated)
        } else {
          pushBounded(standaloneCreated, entry, subLimits.maxPendingCreated)
        }
      } else if (entry.kind === 'list') {
        for (const item of entry.items) recordListState(item, entry.lineIndex)
      } else if (entry.kind === 'completion') {
        pushBounded(completions, entry, subLimits.maxPendingCompletions)
      }
    }
  }
  function finishBoundChild(child: AgyAgentCard, queuedEarly: readonly EarlyUpdate[]): void {
    if (queuedEarly.length) {
      for (const message of queuedEarly) deliver(child, message)
    } else {
      flushPrompt(child)
    }
  }
  function applyCompletions(): void {
    for (const child of [...active]) {
      if (!child.session || child.status !== 'running') continue
      const match = completionForSession(
        child.session,
        child.minCompletionLine ?? -1,
        completions,
        listStates,
        consumedCompletions,
      )
      if (!match) continue
      rememberBounded(consumedCompletions, match.entryKey, subLimits.maxTrackedIds)
      if (match.outcome === 'completed' || match.outcome === 'failed' || match.outcome === 'cancelled') {
        child.status = match.outcome
        child.terminal = true
        child.promptForMatch = ''
        active.delete(child)
        unbound.delete(child)
        launching.delete(child)
        flushPrompt(child)
        emit(child)
      }
    }
  }
  function reconcile(): void {
    if (unbound.size) {
      const candidates = allCards.filter(card => !card.reused && card.native)
      const candidateById = new Map(candidates.map(item => [item.agentId, item]))
      const bindings = resolveSubagentBindings({
        cards: candidates.map(card => ({
          cardKey: card.agentId,
          sessionId: card.session || '',
          failed: !!card.failed,
          toolCallId: card.toolCallId || '',
          toolName: card.identity.toolName,
          name: card.identity.name,
          promptDigest: card.identity.promptDigest,
          promptText: card.promptForMatch || '',
          promptSummary: card.promptSummary || null,
          hasPrompt: card.identity.hasPrompt,
        })),
        batches,
        standaloneCreated,
        listStates,
        parentSessionId: parentCanonical,
        conflictedSessions,
        allowOrderPairing: true,
        allowStandaloneSingle: batches.length === 0,
      })
      for (const binding of bindings) {
        const child = candidateById.get(binding.cardKey)
        if (!child || !bindSession(child, binding.sessionId, { source: binding.source })) continue
        const queuedEarly = drainEarly(binding.sessionId)
        emit(child)
        finishBoundChild(child, queuedEarly)
      }
    }
    applyCompletions()
    if (!launching.size && !unbound.size) clearEarly()
  }
  function sync(): void {
    if (closed || !tailer || (!unbound.size && !active.size)) return
    ingestTranscript()
    reconcile()
  }
  function schedulePoll(ms: number = subLimits.pollIntervalMs): void {
    if (closed || !tailer || (!unbound.size && !active.size)) return
    if (pollTimer) return
    pollTimer = setTimeout(() => {
      pollTimer = null
      sync()
      if (!closed && (unbound.size || active.size)) schedulePoll(subLimits.pollIntervalMs)
    }, ms)
    pollTimer.unref?.()
  }
  function deliver(child: AgyAgentCard, update: EarlyUpdate): void {
    flushPrompt(child)
    if (update.step) {
      const id = update.id
      const tool = child.tools.get(id) ?? { status: 'pending' }
      if (isTerminalToolStatus(tool.status)) return
      mergeAgyToolFields(tool, update.event, limits.maxEntries)
      const status: AgyToolStatus = isTerminalToolStatus(tool.status) ? tool.status : 'running'
      child.tools.set(id, status === 'running' ? tool : { status })
      const step = agyStep(rpc.options.cwd, tool, update.event, status)
      if (!step) return
      emit(child, projectAgyStepMessage(step, limits, 'step:' + id))
      return
    }
    const { id, text, append } = update
    const next = (append && child.lastId === id ? (child.text ?? '') + text : text).slice(0, limits.maxMessageChars)
    if (next === child.text && child.lastId === id) return
    child.lastId = id
    child.text = next
    emit(child, { id, role: 'assistant', text: body(next) })
  }
  function receive(rawSession: unknown, event: AgyToolEvent | undefined): boolean {
    if (!isReference(rawSession)) return false
    const session = canonicalSession(rawSession)
    if (!session || session === parentCanonical) return false
    const kind = event?.sessionUpdate
    if ((kind === 'tool_call' || kind === 'tool_call_update') && event && isToken(event.toolCallId)) {
      const child = sessions.get(session)
      if (child) deliver(child, { step: true, id: event.toolCallId, event })
      return sessions.has(session)
    }
    const append = kind === 'agent_message_chunk'
    if (!append && kind !== 'agent_message') return sessions.has(session)
    if (!append && !Array.isArray(event?.content)) return sessions.has(session)
    const text = extractAgyTextBlocks(event?.content, append)
    if (!text) return sessions.has(session)
    const id = isToken(event?.messageId) ? digest(event.messageId) : 'reply'
    const update = { id, text, append }
    if (sessions.has(session)) {
      const child = sessions.get(session)
      if (child) deliver(child, update)
      return true
    }
    if ((launching.size || unbound.size) && buffered + text.length <= limits.maxMessageChars && early.size < limits.maxEntries) {
      // Some versions deliver child text before the parent tool or transcript acknowledges its id.
      const queue = early.get(session) ?? []
      if (queue.length >= limits.historyRows) return false
      queue.push(update)
      buffered += text.length
      early.set(session, queue)
      return true
    }
    return false
  }
  function observe(tool: AgyToolState, event: AgyToolEvent, status: string): boolean {
    if (event._meta?.is_mcp_tool_call === true) tool.mcp = true
    if ((tool.kind && tool.kind !== 'other') || tool.mcp || /^mcp[_./:]/i.test(string(tool.name))) return false
    if (!tool.children) {
      const batch = tasks(tool, event, parent)
      if (!batch) return false
      tool.children = batch.map(({ name, prompt, native, asyncLaunch, reused, recipient, toolName }, index) => {
        const displayName = normalizeRoleName((name || '子智能体') +
          (batch.some((other, n) => n !== index && other.name === name) ? ' ' + (index + 1) : ''), limits)
        const promptText = body(prompt)
        return {
          native,
          asyncLaunch: !!asyncLaunch,
          reused: !!reused,
          recipient: recipient || '',
          toolCallId: isToken(event.toolCallId) ? event.toolCallId : '',
          agentId: digest(JSON.stringify([parent, event.toolCallId, index])),
          name: displayName,
          prompt: promptText,
          promptForMatch: promptText,
          promptSummary: summarizePromptForMatch(promptText, limits, subLimits.truncatedPrefixBytes),
          identity: normalizeSubagentIdentity({ toolName: toolName || '', name, prompt }, limits),
          tools: new Map(),
          minCompletionLine: -1,
          terminal: false,
        }
      })
      if (tool.children.length === 1 && tool.children[0].native && !tool.children[0].reused && allCards.length < limits.maxEntries) {
        allCards.push(tool.children[0])
      }
    }
    const [child] = tool.children
    const rawSession = child.recipient || extractSessionId(event)
    const session = isReference(rawSession) ? canonicalSession(rawSession) : ''
    const bindable = tool.children.length === 1 && child.native
    let newlyBound = false
    if (bindable) {
      if (status === 'running' && !child.session && !session && !child.terminal) launching.add(child)
      else launching.delete(child)
      if (status === 'failed') {
        child.failed = true
        child.terminal = true
        child.promptForMatch = ''
        unbound.delete(child)
        active.delete(child)
      } else if (session && session !== parentCanonical) {
        newlyBound = bindSession(child, session, {
          allowReuse: child.reused,
          source: child.reused ? 'reused' : 'acp',
        })
      }
      if (child.asyncLaunch && status !== 'failed' && !child.session && !child.failed && !child.terminal) {
        unbound.add(child)
      }
    }
    for (const item of tool.children) {
      // A late launch ACK (completed/running) must never reopen a child that already
      // reached a terminal state from transcript completion or failure.
      if (item.terminal && (status === 'running' || status === 'completed')) {
        if (item === child && newlyBound) emit(item)
        continue
      }
      // invoke_subagent / send_message return immediately after queueing the child;
      // keep the child in "running" until it replies or the parent turn ends.
      const nextStatus = item.asyncLaunch && status === 'completed' ? 'running' : status
      if (status === 'failed' || status === 'cancelled') item.terminal = true
      if (item.asyncLaunch) {
        if (nextStatus === 'running') active.add(item)
        else active.delete(item)
      }
      if (item.status === nextStatus && !(item === child && newlyBound)) continue
      item.status = nextStatus
      emit(item)
    }
    if (newlyBound) {
      const queued = drainEarly(session)
      finishBoundChild(child, queued)
    } else if (bindable && status !== 'failed' && child.prompt) {
      // Flush the task prompt right away so opening the drawer is never blank before transcript binding arrives.
      flushPrompt(child)
    }
    if (bindable && !launching.size && !unbound.size) clearEarly()
    if (unbound.size || active.size) {
      sync()
      schedulePoll(subLimits.pollInitialMs)
    }
    return true
  }
  function close(finalStatus = 'completed'): void {
    if (closed) return
    sync()
    closed = true
    stopPolling()
    const terminal = finalStatus === 'completed' ? 'completed' : finalStatus === 'cancelled' ? 'cancelled' : 'failed'
    for (const child of [...active]) {
      active.delete(child)
      if (child.status === 'running') {
        child.status = terminal
        emit(child)
      }
    }
    for (const child of allCards) {
      child.promptForMatch = ''
      child.promptSummary = null
    }
    unbound.clear()
    launching.clear()
    clearEarly()
    allCards.length = 0
    clearTranscriptBuffers()
  }
  return {
    receive,
    observe,
    sync,
    close,
    owns: (id: unknown): boolean => sessions.has(canonicalSession(id)),
  }
}
