// Track agy subagents across launch (invoke_subagent / swarm) and reuse (send_message).
// ACP v1.5 omits rawOutput on invoke_subagent, so we tail the parent's documented
// transcript.jsonl incrementally with bidirectional bounded matching (never FIFO-guessing
// across parallel cards or discarding early creation/completion entries).
import { createHash } from 'node:crypto'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import {
  completionForSession,
  isUuid,
  normalizeRoleName,
  normalizeSubagentIdentity,
  resolveSubagentBindings,
  summarizePromptForMatch,
} from '../algorithms/agy-subagents.js'
import { stepContent } from '../algorithms/step.js'
import { agyStep } from './agy-steps.js'
import { agyTranscriptPath, createAgyTranscriptTailer } from './agy-transcript.js'
import { isReference, isToken } from './rpc.js'

const limits = DESKTOP.work
const subLimits = DESKTOP.work.agySubagents
const string = value => typeof value === 'string' ? value.trim() : ''
const digest = value => createHash('sha256').update(value).digest('hex')
const body = detail => stepContent({ detail }, limits).detail
const launch = /^Run(?:ning)? (?:start_subagent|invoke_subagent)\??$/
const messageTool = /^Run(?:ning)? send_message\??$/
const embeddedId = /"conversation(?:Id|_id)"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i
const canonicalSession = value => isUuid(value) ? value.trim().toLowerCase() : string(value)
const tentativeSources = new Set(['batch_order', 'standalone_single'])

function rememberBounded(set, value, max) {
  if (set.has(value)) return
  set.add(value)
  if (set.size > max) set.delete(set.values().next().value)
}

function pushBounded(list, item, max) {
  list.push(item)
  if (list.length > max) list.shift()
}

function extractSessionId(event) {
  const direct = event.rawOutput?.conversation_id ?? event.rawOutput?.conversationId
  if (isReference(direct)) return direct
  const texts = []
  const collectBlocks = blocks => {
    if (!Array.isArray(blocks)) return
    for (const part of blocks) {
      if (part?.type === 'content' && part.content?.type === 'text' && typeof part.content.text === 'string') {
        texts.push(part.content.text)
      } else if (part?.type === 'text' && typeof part.text === 'string') {
        texts.push(part.text)
      }
    }
  }
  if (typeof event.rawOutput === 'string') texts.push(event.rawOutput)
  else if (event.rawOutput && typeof event.rawOutput === 'object') {
    for (const key of ['text', 'output', 'result']) {
      if (typeof event.rawOutput[key] === 'string') texts.push(event.rawOutput[key])
    }
    collectBlocks(event.rawOutput.content)
  }
  collectBlocks(event.content)
  for (const sample of texts) {
    const match = embeddedId.exec(sample)
    if (match && isReference(match[1])) return match[1]
  }
}

function tasks(tool, event, parent) {
  const meta = event._meta
  const input = event.rawInput
  const swarm = meta?.antigravity?.swarm
  const title = string(tool.title)
  if (swarm?.tool === 'swarm' || /^Run(?:ning)? swarm\??$/.test(title)) {
    if (string(swarm?.action ?? input?.action).toLowerCase() !== 'add') return
    const names = Array.isArray(input?.tasks) ? input.tasks : []
    const count = Math.min(limits.maxHistoryAgents, Math.max(names.length, Number.isSafeInteger(input?.n) ? input.n : 0, 1))
    return Array.from({ length: count }, (_, index) => ({
      native: true,
      asyncLaunch: true,
      toolName: 'swarm',
      name: string(input?.name) || string(input?.role),
      prompt: [string(input?.brief), string(names[index])].filter(Boolean).join('\n\n'),
    }))
  }
  if (messageTool.test(title) || tool.name === 'send_message') {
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
  const native = launch.test(title) || /^(invoke_subagent|start_subagent)$/.test(tool.name)
  if (!native && !/^(spawn_agent|delegate_task|subagent)$/i.test(tool.name)) return
  const toolName = /^(start_subagent)$/i.test(tool.name) || /start_subagent/.test(title) ? 'start_subagent' : 'invoke_subagent'
  const list = Array.isArray(input?.Subagents) && input.Subagents.length ? input.Subagents : [input]
  return list.slice(0, limits.maxHistoryAgents).map(entry => ({
    native,
    asyncLaunch: native && list.length === 1,
    toolName: native ? toolName : '',
    name: string(entry?.Role) || (launch.test(title) ? '' : title),
    prompt: string(entry?.Prompt),
  }))
}

// Scoped to one parent prompt. Do not route permission requests, host
// messages, reasoning, arbitrary tool payloads or guessed transcript paths.
export function agyAgents(rpc) {
  const parent = rpc.identity.sessionId
  const parentCanonical = canonicalSession(parent)
  const sessions = new Map(), early = new Map(), launching = new Set()
  const active = new Set(), unbound = new Set(), allCards = []
  const conflictedSessions = new Set(), seenCreated = new Set(), consumedCompletions = new Set()
  const batches = [], standaloneCreated = [], completions = [], listStates = new Map(), createdLineById = new Map()
  const transcriptPath = rpc.options.provider === 'agy' ? agyTranscriptPath(parent, rpc.options.runtime) : null
  const tailer = transcriptPath ? createAgyTranscriptTailer(transcriptPath) : null
  const turnStartedAtMs = Date.now()
  let activeBatch = null, batchSeq = 0, minTimestampMs = null
  let buffered = 0, pollTimer = null, closed = false

  function emit(child, message, extra) {
    const { agentId, name, status } = child
    rpc.emit({
      type: 'agent', agentId, name, status,
      ...(child.session && { nativeSessionId: child.session }),
      ...extra,
      ...(message && { message }),
    })
  }
  function flushPrompt(child) {
    if (!child.prompt) return false
    const text = child.prompt
    child.prompt = ''
    emit(child, { id: 'task', role: 'user', text })
    return true
  }
  function clearEarly() {
    early.clear()
    buffered = 0
  }
  function drainEarly(session) {
    const queued = early.get(session)
    if (!queued?.length) return []
    early.delete(session)
    for (const item of queued) buffered = Math.max(0, buffered - item.text.length)
    return queued
  }
  function revokeBinding(child, markConflict = true) {
    const oldSession = child?.session
    if (!oldSession) return
    if (markConflict) rememberBounded(conflictedSessions, oldSession, subLimits.maxTrackedIds)
    sessions.set(oldSession, null)
    child.session = ''
    child.bindingSource = ''
    emit(child, null, { nativeSessionId: '', clearNativeSession: true })
  }
  function bindSession(child, rawSession, { allowReuse = false, source = 'acp' } = {}) {
    if (!isReference(rawSession) || child.failed) return false
    const session = canonicalSession(rawSession)
    if (!session || session === parentCanonical) return false
    if (child.session) {
      if (child.session === session) {
        if (source === 'acp' && tentativeSources.has(child.bindingSource)) child.bindingSource = 'acp'
        return false
      }
      if (source === 'acp') {
        rememberBounded(conflictedSessions, session, subLimits.maxTrackedIds)
        if (tentativeSources.has(child.bindingSource)) {
          revokeBinding(child, true)
          const holder = sessions.get(session)
          if (holder && tentativeSources.has(holder.bindingSource)) revokeBinding(holder, true)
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
  function stopPolling() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null }
  }
  function clearTranscriptBuffers() {
    batches.length = 0
    standaloneCreated.length = 0
    completions.length = 0
    listStates.clear()
    seenCreated.clear()
    createdLineById.clear()
    consumedCompletions.clear()
    activeBatch = null
  }
  function recordListState(item, lineIndex) {
    if (listStates.has(item.sessionId)) listStates.delete(item.sessionId)
    listStates.set(item.sessionId, { ...item, lineIndex })
    if (listStates.size > subLimits.maxPendingLists) {
      listStates.delete(listStates.keys().next().value)
    }
  }
  function ingestTranscript() {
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
            createdLineById.delete(createdLineById.keys().next().value)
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
  function finishBoundChild(child, session, queuedEarly) {
    if (queuedEarly.length) {
      for (const message of queuedEarly) deliver(child, message)
    } else {
      flushPrompt(child)
    }
  }
  function applyCompletions() {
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
  function reconcile() {
    if (unbound.size) {
      const candidates = allCards.filter(card => !card.reused && card.native)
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
        const child = candidates.find(item => item.agentId === binding.cardKey)
        if (!child || !bindSession(child, binding.sessionId, { source: binding.source })) continue
        const queuedEarly = drainEarly(binding.sessionId)
        emit(child)
        finishBoundChild(child, binding.sessionId, queuedEarly)
      }
    }
    applyCompletions()
    if (!launching.size && !unbound.size) clearEarly()
  }
  function sync() {
    if (closed || !tailer || (!unbound.size && !active.size)) return
    ingestTranscript()
    reconcile()
  }
  function schedulePoll(ms = subLimits.pollIntervalMs) {
    if (closed || !tailer || (!unbound.size && !active.size)) return
    if (pollTimer) return
    pollTimer = setTimeout(() => {
      pollTimer = null
      sync()
      if (!closed && (unbound.size || active.size)) schedulePoll(subLimits.pollIntervalMs)
    }, ms)
    pollTimer.unref?.()
  }
  function deliver(child, update) {
    flushPrompt(child)
    if (update.step) {
      const id = update.id
      const tool = child.tools.get(id) ?? { status: 'pending' }
      if (tool.status === 'completed' || tool.status === 'failed') return
      for (const key of ['name', 'kind', 'title', 'status']) {
        if (update.event[key] != null) tool[key] = update.event[key]
      }
      if (Array.isArray(update.event.locations)) {
        tool.locations = update.event.locations.slice(0, limits.maxEntries).map(({ path, line }) => ({ path, line }))
      }
      const status = ['completed', 'failed'].includes(tool.status) ? tool.status : 'running'
      child.tools.set(id, status === 'running' ? tool : { status })
      const step = agyStep(rpc.options.cwd, tool, update.event, status)
      if (!step) return
      const content = stepContent(step, limits)
      emit(child, {
        id: 'step:' + id, role: 'step', kind: step.kind, title: content.title, summary: content.summary,
        text: content.detail, status: step.status,
        ...(content.exitCode != null && { exitCode: content.exitCode }),
        ...(content.durationMs != null && { durationMs: content.durationMs }),
        ...(content.viewedImagePath && { viewedImagePath: content.viewedImagePath }),
        ...(content.appId && { appId: content.appId }),
      })
      return
    }
    const { id, text, append } = update
    const next = (append && child.lastId === id ? child.text + text : text).slice(0, limits.maxMessageChars)
    if (next === child.text && child.lastId === id) return
    child.lastId = id
    child.text = next
    emit(child, { id, role: 'assistant', text: body(next) })
  }
  function receive(rawSession, event) {
    if (!isReference(rawSession)) return false
    const session = canonicalSession(rawSession)
    if (!session || session === parentCanonical) return false
    if (['tool_call', 'tool_call_update'].includes(event?.sessionUpdate) && isToken(event.toolCallId)) {
      const child = sessions.get(session)
      if (child) deliver(child, { step: true, id: event.toolCallId, event })
      return sessions.has(session)
    }
    const append = event?.sessionUpdate === 'agent_message_chunk'
    const blocks = append ? [event.content] : event?.sessionUpdate === 'agent_message' ? event.content : []
    if (!Array.isArray(blocks)) return sessions.has(session)
    const text = blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
    if (!text) return sessions.has(session)
    const id = isToken(event.messageId) ? digest(event.messageId) : 'reply'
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
  function observe(tool, event, status) {
    if (event._meta?.is_mcp_tool_call === true) tool.mcp = true
    if ((tool.kind && tool.kind !== 'other') || tool.mcp || /^mcp[_./:]/i.test(tool.name)) return false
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
      finishBoundChild(child, session, queued)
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
  function close(finalStatus = 'completed') {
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
    owns: id => sessions.has(canonicalSession(id)),
  }
}
