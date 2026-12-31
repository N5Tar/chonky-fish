// The parent holds a link, never a copy of a child's response. Provider ids
// stay on this side of the bridge, including when a child is reused.
import { randomUUID } from 'node:crypto'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { isFixedAgentAvatarId } from './algorithms/agent-avatars.ts'
import {
  canRecoverHistoricalCard,
  identityFromStoredCard,
  isUuid,
  planHistoricalSubagentRecovery,
  type RecoveryCard,
} from './algorithms/agy-subagents.ts'
import { stepContent } from './algorithms/step.ts'
import { agyTranscriptPath, readAgyTranscriptEntries, statAgyTranscript } from './protocol/agy-transcript.ts'
import type { AgyRuntime } from './protocol/agy-types.ts'
import type {
  AgentAvatarId,
  AgentThreadEvent,
  AgentThreadMessage,
  AgentThreadRecordResult,
  SqlRow,
  TransactionFn,
  WorkDatabase,
  WorkStatement,
} from './background-types.ts'

const limits = DESKTOP.work
const subLimits = DESKTOP.work.agySubagents
const recoveryLimits = { ...limits, ...subLimits }
const title = (value: string | null | undefined): string => stepContent({ title: value || '子智能体' }, limits).title
const publicItem = ({ role, text, kind, title, summary, status, exitCode, durationMs, viewedImagePath, appId, truncated }: AgentThreadMessage) =>
  role === 'step'
    ? { role, text, kind, title, summary, status, exitCode, durationMs, viewedImagePath, appId }
    : { role, text, ...(truncated && { truncated: true }) }

const asStr = (value: unknown): string => typeof value === 'string' ? value : ''
const asNullStr = (value: unknown): string | null => typeof value === 'string' ? value : null

interface RecordedChild {
  readonly id: string
  readonly sizes: Map<string, number>
  name?: string
  avatar?: AgentAvatarId | ''
}

export function recordAgents(
  db: WorkDatabase,
  insert: Pick<WorkStatement, 'run'>,
  threadId: string,
  turnId: string,
) {
  const children = new Map<string, RecordedChild>()
  const save = db.prepare(`INSERT INTO agentItem(messageId,itemKey,body) VALUES(?,?,?)
    ON CONFLICT(messageId,itemKey) DO UPDATE SET body=excluded.body`)
  const findNameBySession = db.prepare(`SELECT m.title FROM message m JOIN agentThread a ON a.messageId=m.id
    WHERE m.threadId=? AND a.nativeSessionId=? AND m.title<>'' AND m.title<>'子智能体'
    ORDER BY m.seq DESC LIMIT 1`)
  let insertAgent: WorkStatement | undefined
  let updateMessage: WorkStatement | undefined
  let updateClearSession: WorkStatement | undefined
  let updateSetSession: WorkStatement | undefined
  let updateAgent: WorkStatement | undefined
  return (event: AgentThreadEvent, account: (nextSize: number, prevSize?: number) => void): false | AgentThreadRecordResult => {
    const { agentId, invocationId, nativeTurnId, status, message } = event
    if (!agentId) return false
    const key = invocationId ? agentId + ':' + invocationId : agentId
    const prior = children.get(key)
    const child: RecordedChild = prior ?? { id: randomUUID(), sizes: new Map() }
    let rawName = event.name || child.name
    if ((!rawName || rawName === '子智能体') && event.nativeSessionId) {
      rawName = asStr(findNameBySession.get(threadId, event.nativeSessionId)?.title) || rawName
    }
    const name = title(rawName)
    if (!prior) {
      const avatar: AgentAvatarId | '' = isFixedAgentAvatarId(event.agentAvatar) ? event.agentAvatar : ''
      insert.run(child.id, threadId, turnId, 'agent', name, '', status ?? null)
      insertAgent ??= db.prepare('INSERT INTO agentThread(messageId,nativeTurnId,childId,revision,nativeSessionId,instanceId,model,roleId,avatar,observedAt) VALUES(?,?,?,1,?,?,?,?,?,?)')
      insertAgent.run(child.id, nativeTurnId || null, agentId, event.nativeSessionId || null, event.instanceId || '', event.model || '', event.roleId || null, avatar, new Date().toISOString())
      child.avatar = avatar
      children.set(key, child)
    } else {
      updateMessage ??= db.prepare('UPDATE message SET title=?,status=? WHERE id=?')
      updateMessage.run(name, status ?? null, child.id)
      const instanceId = event.instanceId || ''
      const model = event.model || ''
      if (event.clearNativeSession === true) {
        updateClearSession ??= db.prepare(`UPDATE agentThread SET revision=revision+1,nativeSessionId=NULL,
          instanceId=CASE WHEN ?<>'' THEN ? ELSE instanceId END,
          model=CASE WHEN ?<>'' THEN ? ELSE model END WHERE messageId=?`)
        updateClearSession.run(instanceId, instanceId, model, model, child.id)
      } else if ('nativeSessionId' in event) {
        updateSetSession ??= db.prepare(`UPDATE agentThread SET revision=revision+1,nativeSessionId=coalesce(nullif(?,''),nativeSessionId),
          instanceId=CASE WHEN ?<>'' THEN ? ELSE instanceId END,
          model=CASE WHEN ?<>'' THEN ? ELSE model END WHERE messageId=?`)
        updateSetSession.run(event.nativeSessionId || '', instanceId, instanceId, model, model, child.id)
      } else {
        updateAgent ??= db.prepare(`UPDATE agentThread SET revision=revision+1,
          instanceId=CASE WHEN ?<>'' THEN ? ELSE instanceId END,
          model=CASE WHEN ?<>'' THEN ? ELSE model END WHERE messageId=?`)
        updateAgent.run(instanceId, instanceId, model, model, child.id)
      }
    }
    child.name = name
    if (message?.id && ['user', 'assistant', 'step'].includes(message.role)) {
      const body = JSON.stringify(publicItem(message))
      account(body.length, child.sizes.get(message.id))
      save.run(child.id, message.id, body)
      child.sizes.set(message.id, body.length)
    }
    return { id: child.id, name, created: !prior, ...(child.avatar && { agentAvatar: child.avatar }) }
  }
}

// Old workbench versions attached the same result to contact, wait and
// completion steps. None of those results is a child transcript.
export const legacyAgent = `m.role='step' AND (s.kind='agent' OR
  (t.provider='codex' AND s.kind IS NULL AND m.text='' AND m.title IN ('执行步骤','等待子智能体') AND EXISTS (
    SELECT 1 FROM message w WHERE w.turnId=m.turnId AND w.role='step' AND w.title='等待子智能体'
  )))`

interface VisibleAgentInput {
  readonly name?: string
  readonly status?: string
  readonly agentAvatar?: string
  readonly messages: readonly AgentThreadMessage[]
}

function visibleAgent(agent: VisibleAgentInput, budget: number) {
  const messages: (ReturnType<typeof publicItem> & { id: string })[] = []
  for (let i = agent.messages.length - 1; i >= 0; i--) {
    const item = { ...publicItem(agent.messages[i]), id: String(i) }
    budget -= Buffer.byteLength(JSON.stringify(item)) + 1
    if (budget < 0) break
    messages.push(item)
  }
  const agentAvatar = isFixedAgentAvatarId(agent.agentAvatar) ? agent.agentAvatar : ''
  return {
    name: title(agent.name),
    status: agent.status,
    ...(agentAvatar && { agentAvatar }),
    messages: messages.reverse(),
    truncated: messages.length < agent.messages.length,
  }
}

function cachePut<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > max) {
    const first = map.keys().next()
    if (!first.done) map.delete(first.value)
  }
}

interface TranscriptCacheEntry {
  readonly size: number
  readonly mtimeMs: number
  readonly checkedAt: number
}

export interface AgyRecoveryRunner {
  runtime?: (providerId: string) => Pick<AgyRuntime, 'env'> | undefined
}

export interface AgyRecoveryDeps {
  readonly db: WorkDatabase
  readonly transaction: TransactionFn
  readonly runner?: AgyRecoveryRunner
  readonly isTurnLive?: (turnId: string) => boolean
  readonly onRecovered?: () => void
}

export function createAgyAgentRecovery({
  db,
  transaction,
  runner,
  isTurnLive = () => false,
  onRecovered,
}: AgyRecoveryDeps) {
  const transcriptCache = new Map<string, TranscriptCacheEntry>()
  const candidateTurns = db.prepare(`SELECT DISTINCT t.id turnId,t.threadId,t.provider,t.status,t.error,t.startedAt,t.updatedAt,t.instanceId,p.sessionId
    FROM agentThread a JOIN message m ON m.id=a.messageId JOIN turn t ON t.id=m.turnId
    JOIN providerSession p ON p.threadId=t.threadId AND p.provider=coalesce(t.instanceId,t.provider)
    WHERE m.role='agent' AND t.provider='agy' AND coalesce(a.instanceId,'')=''
      AND a.childId NOT LIKE 'agt\\_%' ESCAPE '\\' AND coalesce(a.nativeSessionId,'')=''
      AND p.sessionId<>''
      AND NOT EXISTS(SELECT 1 FROM threadFork f JOIN turn b ON b.id=f.turnId
        WHERE f.threadId=t.id AND b.rowid>=t.rowid)
      AND (m.status='running' OR (m.status='unknown' AND t.status='completed') OR
        (m.status='failed' AND ((t.status='cancelled' AND t.error=?) OR (t.status='unknown' AND t.error=?))) OR
        (m.status='cancelled' AND t.status='cancelled' AND t.error='' AND t.startedAt IS NOT NULL AND t.updatedAt IS NOT NULL))
    ORDER BY t.rowid DESC LIMIT ?`)
  const findCandidateTurn = db.prepare(`SELECT t.id turnId,t.threadId,t.provider,t.status,t.error,t.startedAt,t.updatedAt,t.instanceId,p.sessionId
    FROM visibleMessage v JOIN message m ON m.id=v.id JOIN agentThread a ON a.messageId=m.id
    JOIN turn t ON t.id=m.turnId
    JOIN providerSession p ON p.threadId=t.threadId AND p.provider=coalesce(t.instanceId,t.provider)
    WHERE v.viewId=? AND v.id=? AND m.role='agent' AND t.provider='agy' AND coalesce(a.instanceId,'')=''
      AND a.childId NOT LIKE 'agt\\_%' ESCAPE '\\' AND coalesce(a.nativeSessionId,'')=''
      AND p.sessionId<>''
      AND NOT EXISTS(SELECT 1 FROM threadFork f JOIN turn b ON b.id=f.turnId
        WHERE f.threadId=t.id AND b.rowid>=t.rowid)`)
  const turnAgentRows = db.prepare(`SELECT m.id messageId,m.title,m.status,a.childId,a.nativeSessionId,a.instanceId agentInstanceId
    FROM message m JOIN agentThread a ON a.messageId=m.id
    WHERE m.turnId=? AND m.role='agent' ORDER BY m.seq`)
  const agentItems = db.prepare('SELECT body FROM agentItem WHERE messageId=? ORDER BY seq')
  const otherSessions = db.prepare(`SELECT DISTINCT a.nativeSessionId FROM agentThread a JOIN message m ON m.id=a.messageId
    WHERE m.turnId<>? AND coalesce(a.nativeSessionId,'')<>''`)
  const unresolvedNonAgentStep = db.prepare(`SELECT 1 FROM message m LEFT JOIN stepInfo s ON s.messageId=m.id
    WHERE m.turnId=? AND m.role='step' AND (m.status='running' OR
      (m.status='failed' AND s.kind IN ('command','background_task') AND s.exitCode IS NULL)) LIMIT 1`)
  const updateAgentSession = db.prepare(`UPDATE agentThread SET revision=revision+1,nativeSessionId=?
    WHERE messageId=? AND coalesce(nativeSessionId,'')=''`)
  const updateAgentStatus = db.prepare(`UPDATE message SET status=? WHERE id=? AND status=?`)
  const updateTurnCompleted = db.prepare(`UPDATE turn SET status='completed',error=''
    WHERE id=? AND ((status='cancelled' AND error=?) OR status='background')`)

  function readTurnCards(turnId: string): RecoveryCard[] {
    return turnAgentRows.all(turnId).map(row => {
      const messageId = asStr(row.messageId)
      const cardTitle = asStr(row.title)
      const items = agentItems.all(messageId).map(item => {
        try { return JSON.parse(asStr(item.body)) as AgentThreadMessage } catch { return null }
      }).filter((item): item is AgentThreadMessage => Boolean(item))
      const prompts = items.flatMap(item => item.role === 'user' && typeof item.text === 'string' ? [item.text] : [])
      const identity = identityFromStoredCard({ name: cardTitle, prompts }, limits)
      return {
        messageId,
        title: cardTitle,
        status: asStr(row.status),
        childId: asStr(row.childId),
        nativeSessionId: asNullStr(row.nativeSessionId),
        agentInstanceId: asStr(row.agentInstanceId),
        prompts,
        hasPrompt: identity.hasPrompt,
        onlyUserItems: items.length > 0 && items.every(item => item.role === 'user'),
      }
    })
  }

  function loadEntries(transcriptPath: string | null, memo: Map<string, unknown[] | null>, force: boolean): unknown[] | null {
    if (!transcriptPath) return null
    if (memo.has(transcriptPath)) return memo.get(transcriptPath) ?? null
    const nowMs = Date.now()
    const cached = transcriptCache.get(transcriptPath)
    const stat = statAgyTranscript(transcriptPath)
    if (!stat) {
      cachePut(transcriptCache, transcriptPath, { size: -1, mtimeMs: -1, checkedAt: nowMs }, subLimits.maxTrackedIds)
      memo.set(transcriptPath, null)
      return null
    }
    if (!force && cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs &&
        nowMs - cached.checkedAt < subLimits.recoveryRetryCooldownMs) {
      memo.set(transcriptPath, null)
      return null
    }
    const read = readAgyTranscriptEntries(transcriptPath, subLimits.maxRecoveryBytes)
    if (!read || read.truncated) {
      cachePut(transcriptCache, transcriptPath, { size: stat.size, mtimeMs: stat.mtimeMs, checkedAt: nowMs }, subLimits.maxTrackedIds)
      memo.set(transcriptPath, null)
      return null
    }
    cachePut(transcriptCache, transcriptPath, { size: read.stat.size, mtimeMs: read.stat.mtimeMs, checkedAt: nowMs }, subLimits.maxTrackedIds)
    memo.set(transcriptPath, read.entries)
    return read.entries
  }

  function recoverTurn(turnRow: SqlRow | undefined, memo: Map<string, unknown[] | null>, force = false): boolean {
    if (!turnRow) return false
    const turnId = asStr(turnRow.turnId)
    const sessionId = asStr(turnRow.sessionId)
    if (isTurnLive(turnId) || !isUuid(sessionId)) return false
    const turn: Record<string, unknown> = { ...turnRow, live: false }
    const turnCards = readTurnCards(turnId)
    if (!turnCards.some(card => canRecoverHistoricalCard(card, turn, recoveryLimits))) return false
    const runtime = runner?.runtime?.(asStr(turnRow.instanceId) || 'agy')
    const transcriptPath = agyTranscriptPath(sessionId, runtime)
    const entries = loadEntries(transcriptPath, memo, force)
    if (!entries?.length) return false
    turn.hasUnresolvedNonAgentStep = !!unresolvedNonAgentStep.get(turnId)
    const otherTurnSessionIds = new Set(otherSessions.all(turnId).map(row => asStr(row.nativeSessionId)))
    const plan = planHistoricalSubagentRecovery({
      parentSessionId: sessionId,
      turn,
      turnCards,
      otherTurnSessionIds,
      entries,
      limits: recoveryLimits,
    })
    if (!plan.updates.length) return false
    let changed = false
    transaction(() => {
      let completedAny = false
      for (const update of plan.updates) {
        if (update.status !== 'completed') continue
        const card = turnCards.find(item => item.messageId === update.messageId)
        if (!card) continue
        const linked = updateAgentSession.run(update.nativeSessionId, update.messageId).changes > 0
        if (!linked) continue
        changed = true
        if (updateAgentStatus.run('completed', update.messageId, card.status).changes > 0) {
          completedAny = true
        }
      }
      if (completedAny && plan.recoverParentTurn && !isTurnLive(turnId)) {
        const stillUnresolved = turnAgentRows.all(turnId).some(row => row.status !== 'completed')
        if (!stillUnresolved && !unresolvedNonAgentStep.get(turnId)) {
          if (updateTurnCompleted.run(turnId, subLimits.recoveredBackgroundError).changes > 0) {
            changed = true
          }
        }
      }
    })
    return changed
  }

  function recoverAll({ notify = true } = {}): boolean {
    let changed = false
    const memo = new Map<string, unknown[] | null>()
    try {
      const turns = candidateTurns.all(subLimits.recoveredBackgroundError, subLimits.recoveredActiveError, subLimits.maxRecoveryRows)
      for (const turnRow of turns) {
        try {
          if (recoverTurn(turnRow, memo, false)) changed = true
        } catch { /* Never block workspace snapshots on an unreadable transcript. */ }
      }
    } catch { return false }
    if (changed && notify) onRecovered?.()
    return changed
  }

  function recoverOne(threadId: string, messageId: string): boolean {
    let changed = false
    try {
      const turnRow = findCandidateTurn.get(threadId, messageId)
      if (!turnRow) return false
      changed = recoverTurn(turnRow, new Map(), true)
    } catch { return false }
    if (changed) onRecovered?.()
    return changed
  }

  return { recoverAll, recoverOne }
}

interface RemoteAgent extends VisibleAgentInput {
  readonly id?: string
  readonly truncated?: boolean
}

export interface AgentReaderRunner {
  agentThreads?: (params: Record<string, unknown>) => Promise<RemoteAgent[] | null | undefined>
}

export interface AgentReaderRequest {
  readonly threadId: string
  readonly messageId: string
  readonly requestId: string
}

export interface AgentReaderRecovery {
  recoverOne(threadId: string, messageId: string): boolean
}

export function agentReader(
  db: WorkDatabase,
  runner: AgentReaderRunner,
  active: () => boolean,
  recovery?: AgentReaderRecovery,
) {
  const find = db.prepare(`SELECT m.threadId,m.title,m.status,m.turnId,m.seq,t.provider,t.status turnStatus,
    a.nativeTurnId,a.childId,a.nativeSessionId,a.instanceId agentInstanceId,a.model agentModel,a.avatar agentAvatar,t.instanceId FROM visibleMessage m JOIN turn t ON t.id=m.turnId
    LEFT JOIN stepInfo s ON s.messageId=m.id LEFT JOIN agentThread a ON a.messageId=m.id
    WHERE m.viewId=? AND m.id=? AND (m.role='agent' OR (${legacyAgent}))`)
  const agyBinding = db.prepare(`SELECT t.instanceId,coalesce(c.path,j.path) cwd
    FROM turn t JOIN thread h ON h.id=t.threadId JOIN project j ON j.id=h.projectId
    LEFT JOIN checkout c ON c.threadId=t.threadId
    WHERE t.id=? AND t.provider='agy'`)
  const binding = db.prepare(`SELECT p.sessionId,t.updatedAt,t.instanceId,coalesce(c.path,j.path) cwd
    FROM turn t JOIN thread h ON h.id=t.threadId JOIN project j ON j.id=h.projectId
    LEFT JOIN checkout c ON c.threadId=t.threadId
    JOIN providerSession p ON p.threadId=t.threadId AND p.provider=coalesce(t.instanceId,t.provider)
    WHERE t.id=? AND NOT EXISTS(SELECT 1 FROM threadFork f JOIN turn b ON b.id=f.turnId
        WHERE f.threadId=t.threadId AND b.rowid>=t.rowid) AND t.provider='codex' AND t.status='completed' AND p.sessionId<>''`)
  // A follow-up can reuse the same native conversation. Keep its prior
  // messages in the pane, stopping at the parent entry that was opened.
  const items = db.prepare(`SELECT i.body,i.messageId FROM agentItem i JOIN agentThread a ON i.messageId=a.messageId
    JOIN visibleMessage m ON m.id=a.messageId JOIN turn t ON t.id=m.turnId
    WHERE m.viewId=? AND coalesce(t.instanceId,t.provider)=? AND a.childId=? AND (m.id=? OR
      (a.nativeTurnId IS NOT NULL AND m.seq<(SELECT seq FROM message WHERE id=?)))
    ORDER BY i.seq DESC LIMIT ?`)
  const crossItems = db.prepare(`SELECT i.body,i.messageId FROM agentItem i JOIN agentThread a ON i.messageId=a.messageId
    JOIN visibleMessage m ON m.id=a.messageId WHERE m.viewId=? AND a.childId=? AND a.instanceId<>'' AND m.seq<=?
    ORDER BY m.seq DESC,i.seq DESC LIMIT ?`)
  const legacy = db.prepare(`SELECT 1 FROM visibleMessage m JOIN turn t ON t.id=m.turnId
    LEFT JOIN stepInfo s ON s.messageId=m.id
    WHERE m.viewId=? AND t.provider='codex' AND t.status='completed'
    AND m.seq<(SELECT seq FROM message WHERE id=?) AND (${legacyAgent})
    AND (s.summary=? OR s.kind IS NULL) LIMIT 1`)
  return async ({ threadId, messageId, requestId }: AgentReaderRequest) => {
    const unavailable = { requestId, ok: false as const }
    const reply = (agents: readonly VisibleAgentInput[]) => ({
      requestId,
      ok: true as const,
      threadId,
      agents: agents.map(a => visibleAgent(a, limits.historyBytes / agents.length)),
    })
    let row = find.get(threadId, messageId)
    if (!row) return unavailable
    if (row.provider === 'agy' && !row.agentInstanceId && !row.nativeSessionId && recovery?.recoverOne(threadId, messageId)) {
      row = find.get(threadId, messageId)
      if (!row) return unavailable
    }
    let local: ReturnType<typeof reply> | undefined
    if (row.childId) {
      const childId = asStr(row.childId)
      const turnId = asStr(row.turnId)
      const rowTitle = asStr(row.title)
      const rowStatus = asStr(row.status)
      const agentAvatar = isFixedAgentAvatarId(row.agentAvatar) ? row.agentAvatar : ''
      const avatarField = agentAvatar ? { agentAvatar } : {}
      const cross = !!row.agentInstanceId
      const messages = cross
        ? crossItems.all(threadId, childId, row.seq ?? null, limits.historyRows + 1)
        : items.all(threadId, asStr(row.instanceId) || asStr(row.provider), childId, messageId, messageId, limits.historyRows + 1)
      local = reply([{
        name: rowTitle,
        status: rowStatus,
        ...avatarField,
        messages: messages.slice(0, limits.historyRows).reverse().map(item => JSON.parse(asStr(item.body)) as AgentThreadMessage),
      }])
      if (messages.length > limits.historyRows) local.agents[0].truncated = true
      if (cross) return local
      if (row.provider === 'agy' && row.nativeSessionId && runner.agentThreads) {
        const info = agyBinding.get(turnId)
        if (info?.cwd) {
          const agents = await runner.agentThreads({
            provider: 'agy', instanceId: asStr(info.instanceId) || 'agy', turnId,
            childSessionId: asStr(row.nativeSessionId), childId, cwd: asStr(info.cwd),
            name: rowTitle, status: rowStatus, turnStatus: asStr(row.turnStatus),
          }).catch(() => null)
          if (!active() || find.get(threadId, messageId)?.nativeSessionId !== row.nativeSessionId) return unavailable
          const remote = agents?.[0]
          if (remote) {
            const merged = [...remote.messages]
            const prompt = local.agents[0].messages[0]
            if (prompt?.role === 'user' && merged[0]?.role !== 'user') merged.unshift(prompt)
            if ((merged.length >= local.agents[0].messages.length && merged.length > 0) || remote.status !== local.agents[0].status) {
              const out = reply([{ ...remote, name: rowTitle, ...avatarField, messages: merged }])
              if (remote.truncated) out.agents[0].truncated = true
              return out
            }
          }
        }
        return local
      }
      if (!row.nativeTurnId || row.turnStatus !== 'completed' ||
          (messages[0]?.messageId === messageId && !legacy.get(threadId, messageId, rowTitle))) return local
    }
    const turnId = asStr(row.turnId)
    const original = binding.get(turnId)
    if (!original || !runner.agentThreads) return local ?? reply([])
    const steps = db.prepare(`SELECT m.id,m.title,s.startedAt,s.summary FROM message m JOIN turn t ON t.id=m.turnId
      LEFT JOIN stepInfo s ON s.messageId=m.id WHERE m.turnId=? AND (${legacyAgent}) ORDER BY m.seq`).all(turnId)
    const earlierTurns = db.prepare(`SELECT t.updatedAt,max(a.nativeTurnId) nativeTurnId
      FROM turn t JOIN message m ON m.turnId=t.id LEFT JOIN agentThread a ON a.messageId=m.id
      WHERE t.threadId=? AND t.status='completed' AND t.provider='codex'
        AND t.instanceId IS ? AND t.rowid<(SELECT rowid FROM turn WHERE id=?)
      GROUP BY t.id ORDER BY t.rowid DESC LIMIT ?`).all(asStr(row.threadId), asNullStr(row.instanceId), turnId, limits.historyRows)
      .map(turn => ({ completedAt: Date.parse(asStr(turn.updatedAt)), nativeTurnId: asNullStr(turn.nativeTurnId) }))
    const agents = await runner.agentThreads({
      ...original,
      turnId,
      nativeTurnId: asNullStr(row.nativeTurnId),
      earlierTurns,
      completedAt: Date.parse(asStr(original.updatedAt)),
      steps,
    }).catch(() => null)
    const current = active() && binding.get(turnId)
    if (!current || current.sessionId !== original.sessionId || current.cwd !== original.cwd) return unavailable
    if (!local) return agents ? reply(agents) : unavailable
    const linked = agents?.find(a => a.id === row.childId)
    const agentAvatar = isFixedAgentAvatarId(row.agentAvatar) ? row.agentAvatar : ''
    return linked && linked.messages.length > local.agents[0].messages.length
      ? reply([{ ...linked, ...(agentAvatar && { agentAvatar }) }])
      : local
  }
}
