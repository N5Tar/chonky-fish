import { randomBytes, randomUUID } from 'node:crypto'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { locked, now, WorkError } from './database.js'
import { driverOf } from './algorithms/provider-settings.js'
import { providers } from './manifest.js'
import {
  decodeCursor,
  deriveHandoffInputId,
  deriveSessionStatus,
  encodeCursor,
  extractPendingSummary,
  isOpaqueRef,
  isPlainObject,
  matchesStatusFilter,
  mergeVisibleMessages,
  normalizeLimit,
  normalizePlainWorkText,
  normalizeQuery,
  normalizeStatusFilter,
  projectFingerprint,
  providerDisplayLabel,
  publicUserText,
  redactCompanionText,
  selectProjectProvider,
  selectTurnReplies,
  sessionFingerprint,
  validateCompanionEnvelope,
} from './algorithms/companion-handoff.js'

import {
  buildReportEventFrame,
  deriveOpaqueReportKey,
  extractReportReply,
  isReportEligibleSource,
  normalizeFailedReason,
  normalizeHeldReason,
  validateReportReadEnvelope,
} from './algorithms/companion-report.js'
import {
  deriveSettleExecutionKey,
  deriveSettleRequestHash,
  evaluateSettleAdmission,
  isPreviewId,
  normalizeSessionRefs,
  normalizeSettleRule,
  SETTLE_LIMITATIONS,
  SETTLE_SIDE_EFFECTS_NOTE,
  settlePreviewItemFingerprint,
  summarizeSettledRetention,
} from './algorithms/session-settle.js'

const limits = DESKTOP.work.companion
const scheduledPrefix = DESKTOP.scheduledTasks.workInputPrefix + '%'
const NOT_SCHEDULED_SQL = 'AND NOT EXISTS(SELECT 1 FROM visibleTurn WHERE viewId=t.id AND inputId LIKE ?)'
const ASSISTANT_TURN_SQL = "SELECT seq,turnId,role,text,status,phase FROM visibleMessage WHERE viewId=? AND turnId=? AND role='assistant' ORDER BY seq ASC"
const TURN_MESSAGES_SQL = "SELECT m.seq,m.turnId,m.role,m.text,m.status,m.phase FROM visibleMessage m WHERE m.viewId=? AND m.turnId=? AND m.role IN ('user','assistant') ORDER BY m.seq ASC"
const ALREADY_SETTLED_MSG = '会话已处于收尾状态，无需重复收尾（幂等无变更）。'
const IDEMPOTENCY_CONFLICT_MSG = '此交办项已绑定其他会话或需求内容，请先查询核实，不要重复发送。'
const EMPTY_REPLY = { hasFinalReply: false, replyText: '', replyTruncated: false }

export function applyThreadSettle(db, threadId, settled, time = now()) {
  return settled
    ? db.prepare('UPDATE thread SET scheduleGeneration=scheduleGeneration+1,settledAt=?,updatedAt=?,unread=0 WHERE id=? AND settledAt IS NULL').run(time, time, threadId).changes === 1
    : db.prepare('UPDATE thread SET settledAt=NULL,updatedAt=?,unread=0 WHERE id=? AND settledAt IS NOT NULL').run(time, threadId).changes === 1
}

export function notifyThreadSettled(threadId, runner, panel) {
  runner?.release?.(threadId)
  panel?.settled?.(threadId)
}

function fail(requestId, code, message, extra = {}) {
  return {
    type: extra.type || 'companionHandoffResult',
    requestId: typeof requestId === 'string' ? requestId : '',
    ok: false,
    ...(extra.status ? { status: extra.status } : {}),
    error: { code, message },
  }
}

function ok(requestId, data, meta, type = 'companionHandoffResult') {
  return {
    type,
    requestId,
    ok: true,
    data,
    ...(meta ? { meta } : {}),
  }
}

function rejectCode(code, message) {
  const error = new WorkError(message)
  error.code = code
  throw error
}

function requireOk(result) {
  if (!result.ok) rejectCode(result.code, result.message)
  return result
}

function projectOf(row) {
  return {
    id: row.projectId,
    name: row.projectName,
    path: row.projectPath,
    device: row.projectDevice,
    inode: row.projectInode,
    scratch: row.projectScratch,
  }
}

function assertAllowedKeys(args, allowed) {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) rejectCode('INVALID_ARGUMENTS', '包含不支持的参数。')
  }
}

function scopeKey(origin) {
  return origin.sessionId + ':' + origin.epoch + ':' + origin.messageId
}

/**
 * Restricted companion-only service backed directly by the single workbench store.
 * Never mounted on commands.js or WebView bridges.
 */
export function createCompanionHandoff({
  db, transaction, available, settings, inspect, runner, turns, push,
  enabled = () => false,
  reportEnabled = () => false,
  emitReport = () => {},
  isClosing = () => false,
  hasRunningJobs = () => false,
  panel = null,
}) {
  // Opaque refs live only in memory, scoped to one owner message turn (session+epoch+messageId).
  let activeScope = ''
  const reportSecret = randomBytes(32)
  const reportEvents = new Map() // reportRef -> { threadId, projectId, turnId, pendingId, followUpId, eventKind, version, reason }
  const projectRefs = new Map() // ref -> { projectId, fingerprint }
  const projectById = new Map() // projectId -> { ref, fingerprint }
  const sessionRefs = new Map() // ref -> { threadId, projectId, fingerprint }
  const sessionById = new Map() // threadId -> { ref, projectId, fingerprint }
  const turnRefs = new Map() // ref -> { turnId, threadId, projectId }
  const turnById = new Map() // turnId -> { ref, threadId, projectId }
  const settlePreviews = new Map() // previewId -> { scope, requestHash, sessionRefs, rule, thresholdDays, retentionDays, expiresAtMs, items }

  const sessionKeyOf = threadId => deriveOpaqueReportKey(reportSecret, 'sk', threadId)
  const turnKeyOf = turnId => deriveOpaqueReportKey(reportSecret, 'tk', turnId)
  const itemKeyOf = id => deriveOpaqueReportKey(reportSecret, 'ik', id)

  function clearReports() {
    reportEvents.clear()
  }

  function clearRefs() {
    projectRefs.clear()
    projectById.clear()
    sessionRefs.clear()
    sessionById.clear()
    turnRefs.clear()
    turnById.clear()
    settlePreviews.clear()
  }

  function ensureScope(origin) {
    const key = scopeKey(origin)
    if (key !== activeScope) {
      clearRefs()
      activeScope = key
    }
  }

  function trimMap(forward, reverse, reverseKey) {
    while (forward.size > limits.maxRefs) {
      const oldest = forward.keys().next().value
      const value = forward.get(oldest)
      forward.delete(oldest)
      const rev = reverseKey(value)
      const current = reverse.get(rev)
      if (current === oldest || current?.ref === oldest) reverse.delete(rev)
    }
  }

  function issueRef(forward, reverse, prefix, keyField, entry, same) {
    const existing = reverse.get(entry[keyField])
    if (existing && same(existing)) {
      forward.delete(existing.ref)
      forward.set(existing.ref, entry)
      return existing.ref
    }
    if (existing) forward.delete(existing.ref)
    const ref = prefix + randomBytes(8).toString('hex')
    forward.set(ref, entry)
    reverse.set(entry[keyField], { ref, ...entry })
    trimMap(forward, reverse, value => value[keyField])
    return ref
  }

  const issueProjectRef = (projectId, fingerprint) => issueRef(
    projectRefs, projectById, 'p_', 'projectId', { projectId, fingerprint },
    entry => entry.fingerprint === fingerprint,
  )
  const issueSessionRef = (threadId, projectId, fingerprint) => issueRef(
    sessionRefs, sessionById, 's_', 'threadId', { threadId, projectId, fingerprint },
    entry => entry.projectId === projectId && entry.fingerprint === fingerprint,
  )
  const issueTurnRef = (turnId, threadId, projectId) => turnId ? issueRef(
    turnRefs, turnById, 't_', 'turnId', { turnId, threadId, projectId },
    entry => entry.threadId === threadId && entry.projectId === projectId,
  ) : null

  function resolveProjectRef(ref) {
    if (!isOpaqueRef(ref, 'p_')) rejectCode('INVALID_REF', '项目引用无效，请先调用 work_project_list 获取。')
    const entry = projectRefs.get(ref)
    if (!entry) rejectCode('STALE_TARGET', '项目引用已失效（跨轮或已更新），请重新调用 work_project_list。')
    return entry
  }

  // 会话名也可能由定时输入自动生成。旧引用、分叉历史和迟到的汇报均需重查。
  let privateThread
  function scheduled(id) {
    privateThread ??= db.prepare('SELECT 1 FROM visibleTurn WHERE viewId=? AND inputId LIKE ? LIMIT 1')
    return privateThread.get(id, scheduledPrefix)
  }

  function resolveSessionRef(ref) {
    if (!isOpaqueRef(ref, 's_')) rejectCode('INVALID_REF', '会话引用无效，请先调用 work_session_list 获取。')
    const entry = sessionRefs.get(ref)
    if (entry && scheduled(entry.threadId)) rejectCode('STALE_TARGET', '该会话请在工作台查看。')
    if (!entry) rejectCode('STALE_TARGET', '会话引用已失效（跨轮或已更新），请重新调用 work_session_list。')
    return entry
  }

  function resolveTurnRef(ref, expectedThreadId, expectedProjectId) {
    if (!isOpaqueRef(ref, 't_')) rejectCode('INVALID_REF', '轮次引用无效。')
    const entry = turnRefs.get(ref)
    if (!entry || entry.threadId !== expectedThreadId || entry.projectId !== expectedProjectId) {
      rejectCode('STALE_TARGET', '轮次引用已失效或不属于该会话。')
    }
    return entry.turnId
  }

  function loadProjectState(projectRow) {
    const isAvailable = available(projectRow)
    const selection = isAvailable
      ? selectProjectProvider({ candidates: listProjectCandidates(projectRow.id), priorThread: priorThreadForProject(projectRow.id) })
      : { ok: false, code: 'PROJECT_UNAVAILABLE', status: 'unavailable', message: '目标项目不可用，未创建会话。' }
    return {
      project: projectRow,
      isAvailable,
      selection,
      fingerprint: projectFingerprint(projectRow, selection),
    }
  }

  function loadSessionRow(threadId, projectId) {
    return db.prepare(`SELECT t.id,t.projectId,coalesce(t.instanceId,t.provider) provider,t.model,t.effort,
      t.agyPermission,t.title,t.updatedAt,t.settledAt,t.turnId,t.unread,
      turn.id turnRowId,coalesce(turn.status,'idle') turnStatus,coalesce(turn.error,'') turnError,
      turn.startedAt turnStartedAt,turn.updatedAt turnUpdatedAt,
      p.name projectName,p.path projectPath,p.device projectDevice,p.inode projectInode,p.scratch projectScratch,
      c.id checkoutId,c.mode checkoutMode,c.branch checkoutBranch,c.isRemote checkoutRemote,
      c.startFromOrigin checkoutStartFromOrigin,c.path checkoutPath,c.device checkoutDevice,
      c.inode checkoutInode,c.cleaned checkoutCleaned
      FROM thread t
      JOIN project p ON p.id=t.projectId
      LEFT JOIN turn ON turn.id=t.turnId
      LEFT JOIN checkout c ON c.threadId=t.id
      WHERE t.id=? AND t.projectId=?`).get(threadId, projectId) || null
  }

  function listProjectCandidates(projectId) {
    const ids = settings
      ? settings.handle({ action: 'read' }).map(item => ({ id: item.id, driver: item.driver, name: item.name, enabled: item.enabled }))
      : Object.keys(providers).map(id => ({ id, driver: id, name: '', enabled: true }))
    return ids.map(item => {
      const driver = item.driver || driverOf(item.id)
      const pluginEnabled = runner.agentEnabled ? Boolean(runner.agentEnabled(driver)) : true
      const info = pluginEnabled ? inspect(item.id, projectId) : { available: false }
      return {
        id: item.id,
        driver,
        name: info?.name || item.name || '',
        label: providerDisplayLabel(item.id, info?.name ? info : item),
        enabled: item.enabled !== false && info?.enabled !== false,
        pluginEnabled,
        available: Boolean(info?.available),
        models: info?.models,
      }
    })
  }

  function priorThreadForProject(projectId) {
    return db.prepare(`SELECT coalesce(instanceId,provider) provider,model,effort,agyPermission
      FROM thread WHERE projectId=? AND turnId IS NOT NULL
      ORDER BY updatedAt DESC,rowid DESC LIMIT 1`).get(projectId) || null
  }

  function projectNameOf(row) {
    return row.scratch ? '无项目' : redactCompanionText(row.name, limits.maxTitleChars).text || '未命名项目'
  }

  function sessionTitleOf(row) {
    return redactCompanionText(row.title || '新会话', limits.maxTitleChars).text || '新会话'
  }

  function projectList(args) {
    assertAllowedKeys(args, ['query', 'cursor', 'limit'])
    const q = requireOk(normalizeQuery(args.query, limits))
    const lim = requireOk(normalizeLimit(args.limit, limits.pageSize, limits.maxPageSize))
    const cur = requireOk(decodeCursor(args.cursor, limits.maxCursorChars))
    const offset = cur.cursor ? cur.cursor.offset : 0
    if (!Number.isInteger(offset) || offset < 0) rejectCode('INVALID_CURSOR', '分页游标无效。')

    const countSessions = db.prepare(`SELECT count(*) count FROM thread t
      WHERE projectId=? AND turnId IS NOT NULL ${NOT_SCHEDULED_SQL}`)
    const needle = q.query.toLowerCase()
    const matched = db.prepare('SELECT id,name,path,device,inode,scratch,pinned FROM project ORDER BY pinned DESC,rowid ASC')
      .all()
      .map(row => ({ row, name: projectNameOf(row) }))
      .filter(({ name }) => !needle || name.toLowerCase().includes(needle))

    const page = matched.slice(offset, offset + lim.limit)
    const nextOffset = offset + page.length
    const projects = page.map(({ row, name }) => {
      const state = loadProjectState(row)
      return {
        projectRef: issueProjectRef(row.id, state.fingerprint),
        name,
        scratch: Boolean(row.scratch),
        pinned: Boolean(row.pinned),
        available: state.isAvailable,
        providerStatus: state.selection.status,
        sessionCount: countSessions.get(row.id, scheduledPrefix).count,
      }
    })
    return {
      projects,
      nextCursor: nextOffset < matched.length ? encodeCursor({ v: limits.version, k: 'p', offset: nextOffset }) : null,
    }
  }

  function readBackground(threadId) {
    const bg = turns.background(threadId)
    return {
      backgroundCount: Array.isArray(bg.background) ? bg.background.length : 0,
      backgroundWaiting: bg.backgroundWaiting === true,
      backgroundStopping: bg.backgroundStopping === true,
    }
  }

  function sessionStatsBatch(rows) {
    if (!rows.length) return []
    const pendingCounts = new Map(), followCounts = new Map()
    const queryChunks = (ids, sqlOf, onRow) => {
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500)
        for (const item of db.prepare(sqlOf(chunk.map(() => '?').join(','))).all(...chunk)) onRow(item)
      }
    }
    queryChunks([...new Set(rows.map(row => row.turnId).filter(Boolean))],
      ph => `SELECT turnId,count(*) count FROM pending WHERE turnId IN (${ph}) GROUP BY turnId`,
      item => pendingCounts.set(item.turnId, item.count))
    queryChunks([...new Set(rows.map(row => row.id))],
      ph => `SELECT threadId,
        sum(CASE WHEN state='queued' THEN 1 ELSE 0 END) queued,
        sum(CASE WHEN state='held' THEN 1 ELSE 0 END) held,
        sum(CASE WHEN state='unconfirmed' THEN 1 ELSE 0 END) unconfirmed
        FROM followUp WHERE threadId IN (${ph}) GROUP BY threadId`,
      item => followCounts.set(item.threadId, item))
    return rows.map(row => {
      const pendingCount = row.turnId ? (pendingCounts.get(row.turnId) || 0) : 0
      const follow = followCounts.get(row.id)
      const bg = readBackground(row.id)
      return {
        pendingCount, ...bg,
        queuedCount: Number(follow?.queued || 0), heldCount: Number(follow?.held || 0), unconfirmedCount: Number(follow?.unconfirmed || 0),
        ...deriveSessionStatus({ turnStatus: row.turnStatus, pendingCount, ...bg }),
      }
    })
  }

  // Dedicated full-thread admission stats used exclusively by session settle preview/execute,
  // avoiding extra SQL and panel job probes on existing session_list / session_read paths.
  function sessionSettleStats(row) {
    const pendingCount = db.prepare(`SELECT count(*) count FROM pending
      WHERE turnId=? OR turnId IN (SELECT id FROM turn WHERE threadId=?)`).get(row.turnId || '', row.id).count
    const followCounts = db.prepare(`SELECT
      sum(CASE WHEN state='queued' THEN 1 ELSE 0 END) queued,
      sum(CASE WHEN state='steering' THEN 1 ELSE 0 END) steering,
      sum(CASE WHEN state='held' THEN 1 ELSE 0 END) held,
      sum(CASE WHEN state='unconfirmed' THEN 1 ELSE 0 END) unconfirmed
      FROM followUp WHERE threadId=?`).get(row.id)
    const activeTurnStatuses = db.prepare(`SELECT DISTINCT status FROM turn
      WHERE threadId=? AND status IN ${locked}`).all(row.id).map(item => item.status)
    const runningJobsCount = hasRunningJobs(row.id) ? 1 : 0
    const bg = readBackground(row.id)
    return {
      pendingCount,
      ...bg,
      runningJobsCount,
      queuedCount: Number(followCounts?.queued || 0),
      steeringCount: Number(followCounts?.steering || 0),
      heldCount: Number(followCounts?.held || 0),
      unconfirmedCount: Number(followCounts?.unconfirmed || 0),
      activeTurnStatuses,
      ...deriveSessionStatus({ turnStatus: row.turnStatus, pendingCount, ...bg }),
    }
  }

  function sessionList(args) {
    assertAllowedKeys(args, ['projectRef', 'query', 'status', 'includeSettled', 'cursor', 'limit'])
    const projectId = args.projectRef !== undefined ? resolveProjectRef(args.projectRef).projectId : null
    const q = requireOk(normalizeQuery(args.query, limits))
    const st = requireOk(normalizeStatusFilter(args.status))
    const lim = requireOk(normalizeLimit(args.limit, limits.pageSize, limits.maxPageSize))
    const cur = requireOk(decodeCursor(args.cursor, limits.maxCursorChars))
    if (args.includeSettled !== undefined && typeof args.includeSettled !== 'boolean') {
      rejectCode('INVALID_ARGUMENTS', 'includeSettled 必须是布尔值。')
    }
    const includeSettled = args.includeSettled !== false
    const offset = cur.cursor ? cur.cursor.offset : 0
    if (!Number.isSafeInteger(offset) || offset < 0) rejectCode('INVALID_CURSOR', '分页游标无效。')

    const needle = q.query.toLowerCase()
    const sqlPage = st.status === 'all' && !needle
    const params = [projectId, projectId, includeSettled ? 1 : 0, scheduledPrefix]
    if (sqlPage) params.push(lim.limit + 1, offset)
    const rows = db.prepare(`SELECT t.id,t.projectId,coalesce(t.instanceId,t.provider) provider,t.model,t.effort,
      t.agyPermission,t.title,t.updatedAt,t.settledAt,t.turnId,t.unread,coalesce(turn.status,'idle') turnStatus,
      p.name projectName,p.path projectPath,p.device projectDevice,p.inode projectInode,p.scratch projectScratch,
      c.id checkoutId,c.mode checkoutMode,c.branch checkoutBranch,c.isRemote checkoutRemote,
      c.startFromOrigin checkoutStartFromOrigin,c.path checkoutPath,c.device checkoutDevice,
      c.inode checkoutInode,c.cleaned checkoutCleaned
      FROM thread t
      JOIN project p ON p.id=t.projectId
      LEFT JOIN turn ON turn.id=t.turnId
      LEFT JOIN checkout c ON c.threadId=t.id
      WHERE t.turnId IS NOT NULL
        AND (? IS NULL OR t.projectId=?)
        AND (? = 1 OR t.settledAt IS NULL)
        ${NOT_SCHEDULED_SQL}
      ORDER BY t.updatedAt DESC, t.rowid DESC${sqlPage ? ' LIMIT ? OFFSET ?' : ''}`).all(...params)

    const matched = []
    for (const row of rows) {
      const projectName = projectNameOf({ name: row.projectName, scratch: row.projectScratch })
      const title = sessionTitleOf(row)
      if (needle && !title.toLowerCase().includes(needle) && !projectName.toLowerCase().includes(needle)) continue
      matched.push({ row, projectName, title })
    }
    let filtered = matched
    if (st.status !== 'all') {
      const stats = sessionStatsBatch(matched.map(item => item.row))
      filtered = matched.flatMap((item, i) =>
        matchesStatusFilter(stats[i].status, st.status) ? [{ ...item, stats: stats[i] }] : [])
    }
    const start = sqlPage ? 0 : offset
    let page = filtered.slice(start, start + lim.limit)
    const hasMore = start + page.length < filtered.length
    if (st.status === 'all') {
      const stats = sessionStatsBatch(page.map(item => item.row))
      page = page.map((item, i) => ({ ...item, stats: stats[i] }))
    }
    const nextOffset = offset + page.length
    const projectStates = new Map()
    const getProjectFp = row => {
      if (!projectStates.has(row.projectId)) {
        projectStates.set(row.projectId, loadProjectState(projectOf(row)).fingerprint)
      }
      return projectStates.get(row.projectId)
    }
    const sessions = page.map(({ row, projectName, title, stats }) => {
      const info = inspect(row.provider, row.projectId)
      return {
        sessionRef: issueSessionRef(row.id, row.projectId, sessionFingerprint(row)),
        projectRef: issueProjectRef(row.projectId, getProjectFp(row)),
        projectName,
        title,
        status: stats.status,
        updatedAt: row.updatedAt,
        settled: row.settledAt !== null,
        hasUnread: Boolean(row.unread),
        pendingCount: stats.pendingCount,
        backgroundWaiting: stats.backgroundWaiting,
        backgroundCount: stats.backgroundCount,
        queuedCount: stats.queuedCount,
        heldCount: stats.heldCount,
        unconfirmedCount: stats.unconfirmedCount,
        providerLabel: providerDisplayLabel(row.provider, info),
        isCurrentTurnActive: stats.isActive,
      }
    })
    return {
      untrustedData: true,
      sessions,
      nextCursor: hasMore ? encodeCursor({ v: limits.version, k: 's', offset: nextOffset }) : null,
    }
  }

  function sessionRead(args) {
    assertAllowedKeys(args, ['sessionRef', 'turnRef', 'cursor', 'limit'])
    const ref = resolveSessionRef(args.sessionRef)
    const lim = requireOk(normalizeLimit(args.limit, limits.maxReadMessages, limits.maxReadLimit))
    const cur = requireOk(decodeCursor(args.cursor, limits.maxCursorChars))
    const beforeSeq = cur.cursor ? cur.cursor.beforeSeq : Number.MAX_SAFE_INTEGER
    if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1) rejectCode('INVALID_CURSOR', '分页游标无效。')

    const row = loadSessionRow(ref.threadId, ref.projectId)
    if (!row) rejectCode('STALE_TARGET', '会话已不存在或已变更，请重新查询。')
    const currentSessionFp = sessionFingerprint(row)
    if (currentSessionFp !== ref.fingerprint) {
      rejectCode('STALE_TARGET', '会话的项目、执行器配置或工作区已变更，请重新调用 work_session_list 核实。')
    }

    const targetTurnId = args.turnRef !== undefined ? resolveTurnRef(args.turnRef, row.id, row.projectId) : null
    const [stats] = sessionStatsBatch([row])
    const pendingBodies = row.turnId
      ? db.prepare('SELECT body FROM pending WHERE turnId=? ORDER BY rowid').all(row.turnId).map(item => item.body)
      : []
    const pending = extractPendingSummary(pendingBodies)

    // Always compute latestTurn metadata independently of historical turnRef or pagination cursor.
    const turnMessagesStmt = db.prepare(TURN_MESSAGES_SQL)
    const latestTurnRows = row.turnId ? turnMessagesStmt.all(row.id, row.turnId) : []
    const latestTurnSummary = selectTurnReplies(mergeVisibleMessages(latestTurnRows))

    // Read only public user/assistant rows. Never touch step/diff/visual/agent/system/draft/approvals.
    const fetchLimit = (lim.limit + 4) * 3
    const rawRows = targetTurnId
      ? turnMessagesStmt.all(row.id, targetTurnId)
      : db.prepare(`SELECT m.seq,m.turnId,m.role,m.text,m.status,m.phase
          FROM visibleMessage m
          WHERE m.viewId=? AND m.seq<? AND m.role IN ('user','assistant')
          ORDER BY m.seq DESC LIMIT ?`).all(row.id, beforeSeq, fetchLimit).reverse()

    const hasOlderInDb = !targetTurnId && rawRows.length === fetchLimit && Boolean(
      db.prepare("SELECT 1 FROM visibleMessage WHERE viewId=? AND seq<? AND role IN ('user','assistant') LIMIT 1")
        .get(row.id, rawRows[0].seq),
    )
    const merged = mergeVisibleMessages(rawRows)
    const chosen = targetTurnId
      ? selectTurnReplies(merged)
      : { selected: merged.filter(item => item.role === 'user' || item.body.trim()) }
    const pageRows = targetTurnId ? chosen.selected : chosen.selected.slice(-lim.limit)
    const hasOlderSelected = !targetTurnId && (chosen.selected.length > pageRows.length || hasOlderInDb)

    let remaining = limits.maxReadTotalChars
    let truncated = false
    let budgetExhausted = false
    const messages = []
    const returnedSeqs = []
    for (let i = pageRows.length - 1; i >= 0; i--) {
      const item = pageRows[i]
      if (remaining <= 0) {
        truncated = true
        budgetExhausted = true
        break
      }
      const rawText = item.role === 'user' ? publicUserText(item.body) : item.body
      const budget = Math.min(limits.maxReadMessageChars, remaining)
      const cleaned = redactCompanionText(rawText, budget)
      if (!cleaned.text.trim()) continue
      remaining -= cleaned.text.length
      if (cleaned.truncated) truncated = true
      returnedSeqs.push(item.seq)
      messages.push({
        role: item.role,
        turnRef: issueTurnRef(item.turnId, row.id, row.projectId),
        ...(item.phase ? { phase: item.phase } : {}),
        ...(cleaned.truncated ? { truncated: true } : {}),
        text: cleaned.text,
      })
    }
    messages.reverse()

    // Track companion-sourced terminal/pending turns returned to the owner query
    // so the host can suppress duplicate proactive reports after a visible reply.
    const readTurns = []
    const seenReadTurnIds = new Set()
    const returnedSeqSet = new Set(returnedSeqs)
    const turnMetaStmt = db.prepare('SELECT id,source,status FROM turn WHERE id=?')
    const turnAssistantStmt = db.prepare(ASSISTANT_TURN_SQL)
    const recordReadTurn = (turnId) => {
      if (!turnId || seenReadTurnIds.has(turnId)) return
      seenReadTurnIds.add(turnId)
      const turnRow = turnMetaStmt.get(turnId)
      if (!turnRow || !isReportEligibleSource(turnRow.source)) return
      const sKey = sessionKeyOf(row.id)
      const tKey = turnKeyOf(turnId)
      if (turnRow.status === 'completed' || (turnRow.status === 'background' && !stats.backgroundWaiting)) {
        const mergedAssistants = mergeVisibleMessages(turnAssistantStmt.all(row.id, turnId))
        const chosen = selectTurnReplies(mergedAssistants)
        const finalMsg = chosen.hasFinalReply ? chosen.selected.findLast(item => item.role === 'assistant') : null
        const included = finalMsg
          ? returnedSeqSet.has(finalMsg.seq) || messages.some(m => m.role === 'assistant' && m.phase === 'final_answer' && m.turnRef === turnById.get(turnId)?.ref)
          : Boolean(targetTurnId === turnId)
        if (included) readTurns.push({ sessionKey: sKey, turnKey: tKey, eventKind: 'completed' })
      } else if (turnRow.status === 'failed' || turnRow.status === 'unknown') {
        readTurns.push({ sessionKey: sKey, turnKey: tKey, eventKind: turnRow.status })
      } else if (turnRow.status === 'waiting' && turnId === row.turnId) {
        const pendingIds = db.prepare('SELECT id FROM pending WHERE turnId=?').all(turnId).map(item => itemKeyOf(item.id))
        if (pendingIds.length) readTurns.push({ sessionKey: sKey, turnKey: tKey, eventKind: 'needs_attention', itemKeys: pendingIds })
      }
    }
    if (row.turnId) recordReadTurn(row.turnId)
    for (const item of pageRows) {
      if (returnedSeqSet.has(item.seq)) recordReadTurn(item.turnId)
    }

    const info = inspect(row.provider, row.projectId)
    const errorText = row.turnError ? redactCompanionText(row.turnError, limits.maxErrorChars).text : ''
    const oldestReturnedSeq = returnedSeqs.length ? returnedSeqs[returnedSeqs.length - 1] : null
    const fallbackSeq = hasOlderSelected && pageRows.length ? pageRows[0].seq : null
    const cursorSeq = oldestReturnedSeq !== null ? oldestReturnedSeq : fallbackSeq
    const hasMore = !targetTurnId && (budgetExhausted || hasOlderSelected)
    const nextCursor = hasMore && Number.isSafeInteger(cursorSeq) && cursorSeq < beforeSeq
      ? encodeCursor({ v: limits.version, k: 'm', beforeSeq: cursorSeq })
      : null
    const currentProjectFp = loadProjectState(projectOf(row)).fingerprint

    const data = {
      untrustedData: true,
      sessionRef: issueSessionRef(row.id, row.projectId, currentSessionFp),
      projectRef: issueProjectRef(row.projectId, currentProjectFp),
      projectName: projectNameOf({ name: row.projectName, scratch: row.projectScratch }),
      title: sessionTitleOf(row),
      status: stats.status,
      settled: row.settledAt !== null,
      hasUnread: Boolean(row.unread),
      updatedAt: row.updatedAt,
      providerLabel: providerDisplayLabel(row.provider, info),
      latestTurn: row.turnId ? {
        turnRef: issueTurnRef(row.turnId, row.id, row.projectId),
        status: stats.status,
        startedAt: row.turnStartedAt || null,
        updatedAt: row.turnUpdatedAt || row.updatedAt,
        ...(errorText ? { error: errorText } : {}),
        hasFinalReply: latestTurnSummary.hasFinalReply,
      } : null,
      pending,
      background: {
        activeCount: stats.backgroundCount,
        waitingCount: stats.backgroundWaiting ? 1 : 0,
        stopping: stats.backgroundStopping,
      },
      followUps: {
        queuedCount: stats.queuedCount,
        heldCount: stats.heldCount,
        unconfirmedCount: stats.unconfirmedCount,
        ...(stats.heldCount > 0 ? { note: '有排队消息因前轮未完成而被挂起，未自动送达执行器。' } : {}),
      },
      messages,
      nextCursor,
      truncated,
    }
    return { data, meta: readTurns.length ? { readTurns } : undefined }
  }

  function handoffReceipt({
    outcome, duplicate, threadId, projectId, sessionFp, projectFp,
    projectName, title, turnId, status, extra,
  }) {
    return {
      outcome,
      duplicate,
      sessionRef: issueSessionRef(threadId, projectId, sessionFp),
      projectRef: issueProjectRef(projectId, projectFp),
      projectName,
      title,
      turnRef: issueTurnRef(turnId, threadId, projectId),
      status,
      ...extra,
    }
  }

  function lookupCreateDuplicate(inputId, projectId, text) {
    const queued = db.prepare('SELECT id FROM followUp WHERE id=?').get(inputId)
    if (queued) rejectCode('IDEMPOTENCY_CONFLICT', '此交办项已用于现有会话追加，不能改作新建。')
    const msg = db.prepare('SELECT id FROM message WHERE id=?').get(inputId)
    if (msg) rejectCode('IDEMPOTENCY_CONFLICT', '此交办项已用于现有会话追加，不能改作新建。')
    const prior = db.prepare(`SELECT t.id turnId,t.threadId,t.status turnStatus,t.source turnSource,h.projectId,h.title,h.provider,h.instanceId,
      p.name projectName,p.path projectPath,p.device projectDevice,p.inode projectInode,p.scratch projectScratch,
      (SELECT m.text FROM message m WHERE m.turnId=t.id AND m.role='user' ORDER BY m.seq LIMIT 1) userText,
      (SELECT count(*) FROM message m WHERE m.threadId=h.id AND m.role='user' AND m.turnId<>t.id) earlierUserCount
      FROM turn t JOIN thread h ON h.id=t.threadId JOIN project p ON p.id=h.projectId WHERE t.inputId=?`).get(inputId)
    if (!prior) return null
    if (!isReportEligibleSource(prior.turnSource) || prior.earlierUserCount > 0 || prior.projectId !== projectId || prior.userText !== text) {
      rejectCode('IDEMPOTENCY_CONFLICT', '此交办项已绑定其他目标或需求内容，请先查询核实，不要重复发送。')
    }
    const provider = prior.instanceId || prior.provider
    const info = inspect(provider, projectId)
    const sessionRow = loadSessionRow(prior.threadId, prior.projectId)
    const project = projectOf(prior)
    return handoffReceipt({
      outcome: 'accepted',
      duplicate: true,
      threadId: prior.threadId,
      projectId: prior.projectId,
      sessionFp: sessionRow ? sessionFingerprint(sessionRow) : '',
      projectFp: loadProjectState(project).fingerprint,
      projectName: projectNameOf(project),
      title: sessionTitleOf(prior),
      turnId: prior.turnId,
      status: deriveSessionStatus({ turnStatus: prior.turnStatus }).status,
      extra: { providerLabel: providerDisplayLabel(provider, info) },
    })
  }

  function insertThread(projectId, picked) {
    if (!picked.ok) rejectCode(picked.code, picked.message)
    const threadId = randomUUID()
    const time = now()
    db.prepare(`INSERT INTO thread (id,projectId,provider,instanceId,model,effort,draft,updatedAt,agyPermission)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(threadId, projectId, driverOf(picked.provider), picked.provider.includes('.') ? picked.provider : null,
        picked.model, picked.effort, '', time, picked.agyPermission)
    return threadId
  }

  // 代建只在主人当前轮次内将临时引用解析为稳定 ID，不向聊天工具返回它们。
  function scopedTarget({ origin, projectRef, sessionRef }) {
    if (!enabled() || scopeKey(origin) !== activeScope) rejectCode('DISABLED', '当前轮次没有工作台授权')
    const ref = resolveProjectRef(projectRef)
    const project = db.prepare('SELECT id,name,path,device,inode,scratch FROM project WHERE id=?').get(ref.projectId)
    if (!project || loadProjectState(project).fingerprint !== ref.fingerprint) rejectCode('INVALID_TARGET', '请重新核实项目')
    const selected = sessionRef === undefined ? null : resolveSessionRef(sessionRef)
    if (selected) {
      const row = loadSessionRow(selected.threadId, ref.projectId)
      if (!row || selected.projectId !== ref.projectId || sessionFingerprint(row) !== selected.fingerprint) {
        rejectCode('INVALID_TARGET', '请重新核实会话')
      }
    }
    return { projectId: ref.projectId, threadId: selected?.threadId ?? null }
  }

  function sessionCreate(args, origin) {
    assertAllowedKeys(args, ['projectRef', 'text'])
    const ref = resolveProjectRef(args.projectRef)
    const text = requireOk(normalizePlainWorkText(args.text, limits)).text
    const inputId = deriveHandoffInputId({ origin })

    let afterCommit
    const result = transaction(() => {
      const duplicate = lookupCreateDuplicate(inputId, ref.projectId, text)
      if (duplicate) return duplicate
      const project = db.prepare('SELECT id,name,path,device,inode,scratch FROM project WHERE id=?').get(ref.projectId)
      if (!project) rejectCode('STALE_TARGET', '项目已不存在或已变更，请重新调用 work_project_list。')
      const state = loadProjectState(project)
      if (state.fingerprint !== ref.fingerprint) {
        rejectCode('STALE_TARGET', '项目目录或执行器配置已变更，请重新调用 work_project_list 核实。')
      }
      if (!state.isAvailable) rejectCode('PROJECT_UNAVAILABLE', '目标项目不可用，未创建会话。')
      const picked = state.selection
      const threadId = insertThread(ref.projectId, picked)
      const started = turns.start({ threadId, inputId, draft: text }, true, undefined, 'companion')
      afterCommit = started.afterCommit
      const createdRow = loadSessionRow(threadId, ref.projectId)
      return handoffReceipt({
        outcome: 'accepted',
        duplicate: false,
        threadId,
        projectId: ref.projectId,
        sessionFp: createdRow ? sessionFingerprint(createdRow) : '',
        projectFp: loadProjectState(project).fingerprint,
        projectName: projectNameOf(project),
        title: sessionTitleOf(createdRow || { title: '' }),
        turnId: started.turnId,
        status: 'starting',
        extra: { providerLabel: picked.label },
      })
    })
    if (afterCommit) {
      afterCommit()
      push()
    }
    return result
  }

  function lookupSendDuplicate(inputId, threadId, text) {
    const queued = db.prepare('SELECT id,threadId,turnId,text,state,source FROM followUp WHERE id=?').get(inputId)
    if (queued) {
      if (!isReportEligibleSource(queued.source) || queued.threadId !== threadId || queued.text !== text) {
        rejectCode('IDEMPOTENCY_CONFLICT', IDEMPOTENCY_CONFLICT_MSG)
      }
      const outcome = queued.state === 'held' ? 'held' : queued.state === 'unconfirmed' ? 'unconfirmed' : 'queued'
      return { outcome, duplicate: true, turnId: queued.turnId }
    }
    const turn = db.prepare(`SELECT t.id turnId,t.threadId,t.status,t.source,
      (SELECT m.text FROM message m WHERE m.turnId=t.id AND m.role='user' ORDER BY m.seq LIMIT 1) userText
      FROM turn t WHERE t.inputId=?`).get(inputId)
    if (turn) {
      if (!isReportEligibleSource(turn.source) || turn.threadId !== threadId || turn.userText !== text) {
        rejectCode('IDEMPOTENCY_CONFLICT', IDEMPOTENCY_CONFLICT_MSG)
      }
      return { outcome: 'accepted', duplicate: true, turnId: turn.turnId, turnStatus: turn.status }
    }
    const msg = db.prepare('SELECT m.threadId,m.turnId,m.text,m.role,t.source FROM message m LEFT JOIN turn t ON t.id=m.turnId WHERE m.id=?').get(inputId)
    if (msg) {
      if (msg.role !== 'user' || !isReportEligibleSource(msg.source) || msg.threadId !== threadId || msg.text !== text) {
        rejectCode('IDEMPOTENCY_CONFLICT', IDEMPOTENCY_CONFLICT_MSG)
      }
      return { outcome: 'accepted', duplicate: true, turnId: msg.turnId }
    }
    return null
  }

  function sessionSend(args, origin) {
    assertAllowedKeys(args, ['sessionRef', 'text'])
    const ref = resolveSessionRef(args.sessionRef)
    const text = requireOk(normalizePlainWorkText(args.text, limits)).text
    const inputId = deriveHandoffInputId({ origin })

    let afterCommit
    const result = transaction(() => {
      const thread = loadSessionRow(ref.threadId, ref.projectId)
      if (!thread) rejectCode('STALE_TARGET', '会话已不存在或已变更，请重新查询。')

      const project = projectOf(thread)
      const duplicate = lookupSendDuplicate(inputId, thread.id, text)
      const projectName = projectNameOf(project)
      const title = sessionTitleOf(thread)
      const currentSessionFp = sessionFingerprint(thread)
      const currentProjectFp = loadProjectState(project).fingerprint
      const receipt = (outcome, isDuplicate, turnId, status, sessionFp = currentSessionFp, extra) => handoffReceipt({
        outcome, duplicate: isDuplicate, threadId: thread.id, projectId: thread.projectId,
        sessionFp, projectFp: currentProjectFp, projectName, title, turnId, status, extra,
      })
      if (duplicate) {
        const dupStatus = duplicate.outcome === 'accepted' ? (duplicate.turnStatus || thread.turnStatus) : duplicate.outcome
        return receipt(duplicate.outcome, true, duplicate.turnId, dupStatus)
      }

      if (currentSessionFp !== ref.fingerprint) {
        rejectCode('STALE_TARGET', '会话的项目、执行器配置或工作区已变更，请重新调用 work_session_list 核实。')
      }
      if (!available(project)) rejectCode('PROJECT_UNAVAILABLE', '目标项目目录不可用，未发送需求。')

      if (thread.turnStatus === 'cancelling') {
        rejectCode('SESSION_BUSY', '该会话正在停止，请稍后再发送或回工作台确认。')
      }

      if (['starting', 'running', 'waiting'].includes(thread.turnStatus)) {
        const queued = turns.followUpExternal({ threadId: thread.id, turnId: thread.turnId, inputId, text, source: 'companion' })
        const waitingForUser = thread.turnStatus === 'waiting'
        return receipt(
          queued.outcome,
          Boolean(queued.duplicate),
          queued.turnId,
          waitingForUser ? 'waiting_user' : queued.outcome,
          currentSessionFp,
          waitingForUser ? { waitingForUser: true, note: '该会话正在等待你在工作台处理确认项，新需求已排队，不会替你批准。' } : undefined,
        )
      }

      const started = turns.start({ threadId: thread.id, inputId, draft: text }, true, undefined, 'companion')
      afterCommit = started.afterCommit
      const updatedThread = loadSessionRow(thread.id, thread.projectId)
      return receipt('accepted', false, started.turnId, 'starting', updatedThread ? sessionFingerprint(updatedThread) : currentSessionFp)
    })
    if (afterCommit) afterCommit()
    if (afterCommit || !result.duplicate) push()
    return result
  }

  function readRetentionDays() {
    return db.prepare('SELECT settledRetentionDays FROM settings').get()?.settledRetentionDays
  }

  function parseSettleArgs(args) {
    return {
      refsCheck: requireOk(normalizeSessionRefs(args.sessionRefs, limits.settle)),
      ruleCheck: requireOk(normalizeSettleRule(args.rule, args.inactiveDays, limits.settle)),
    }
  }

  function lookupSettleExecution(executionKey, origin, requestHash) {
    const existing = db.prepare('SELECT * FROM sessionSettleExecution WHERE executionKey=?').get(executionKey)
    if (!existing) return null
    const itemId = origin.itemId || '1'
    if (
      existing.actorKind !== 'companion' ||
      existing.actorSessionId !== origin.sessionId ||
      existing.actorEpoch !== origin.epoch ||
      existing.actorMessageId !== origin.messageId ||
      existing.actorItemId !== itemId ||
      existing.requestHash !== requestHash
    ) {
      rejectCode('IDEMPOTENCY_CONFLICT', '此收尾序号已绑定其他预览范围或规则，请先查询核实，不要重复执行。')
    }
    return { ...JSON.parse(existing.resultJson), duplicate: true }
  }

  function sessionSettlePreview(args, origin) {
    assertAllowedKeys(args, ['sessionRefs', 'rule', 'inactiveDays'])
    const { refsCheck, ruleCheck } = parseSettleArgs(args)
    const singleRef = refsCheck.sessionRefs.length === 1
    const resolved = refsCheck.sessionRefs.map(ref => ({
      sessionRef: ref,
      target: singleRef ? resolveSessionRef(ref) : (sessionRefs.get(ref) || null),
    }))

    const nowMs = Date.now()
    const retentionDays = readRetentionDays()
    const settledRetention = summarizeSettledRetention(retentionDays, DESKTOP.work.settledRetention)
    const projectRefCache = new Map()
    const cachedProjectRefOf = row => {
      if (!projectRefCache.has(row.projectId)) {
        projectRefCache.set(row.projectId, issueProjectRef(row.projectId, loadProjectState(projectOf(row)).fingerprint))
      }
      return projectRefCache.get(row.projectId)
    }
    const previewItems = []
    const results = []
    let willSettle = 0
    let alreadySettled = 0
    let rejected = 0

    const recordPreviewItem = (sessionRef, fields) => {
      const {
        threadId = null, projectId = null, projectRef = null, projectName = null, title = null,
        eligible = false, alreadySettled: isAlready = false, outcome = 'rejected', code, message,
        settledAt = null, fingerprint = '', status = 'unknown', hasUnread = false,
        lastActivityAt = null, inactiveDays = null, counts = null,
        withProject = false, withSettledAt = false,
      } = fields
      if (eligible) willSettle += 1
      else if (isAlready) alreadySettled += 1
      else rejected += 1
      previewItems.push({
        sessionRef, threadId, projectId, projectRef, projectName, title,
        eligible, outcome, code, message, settledAt, fingerprint, status, lastActivityAt, inactiveDays,
      })
      results.push({
        sessionRef,
        ...(withProject ? { projectRef, projectName, title } : {}),
        action: eligible ? 'settle' : isAlready ? 'noop' : 'reject',
        eligible, outcome, code, message, status,
        settled: settledAt !== null,
        ...(withSettledAt && settledAt ? { settledAt } : {}),
        hasUnread, lastActivityAt, inactiveDays, counts,
      })
    }

    for (const { sessionRef, target } of resolved) {
      if (!target) {
        recordPreviewItem(sessionRef, {
          code: 'STALE_TARGET',
          message: '会话引用已失效（跨轮或未找到），请重新调用 work_session_list 核实。',
        })
        continue
      }
      const row = loadSessionRow(target.threadId, target.projectId)
      if (!row) {
        recordPreviewItem(sessionRef, {
          threadId: target.threadId,
          projectId: target.projectId,
          code: 'SESSION_NOT_FOUND',
          message: '会话不存在或已变更。',
        })
        continue
      }
      const projectName = projectNameOf({ name: row.projectName, scratch: row.projectScratch })
      const title = sessionTitleOf(row)
      const projectRef = cachedProjectRefOf(row)
      const stats = sessionSettleStats(row)
      const counts = {
        pending: stats.pendingCount,
        background: stats.backgroundCount,
        backgroundWaiting: stats.backgroundWaiting,
        backgroundStopping: stats.backgroundStopping,
        runningJobs: stats.runningJobsCount,
        queued: stats.queuedCount,
        steering: stats.steeringCount,
        held: stats.heldCount,
        unconfirmed: stats.unconfirmedCount,
      }
      const itemMeta = {
        threadId: row.id,
        projectId: row.projectId,
        projectRef,
        projectName,
        title,
        settledAt: row.settledAt,
        hasUnread: Boolean(row.unread),
        counts,
        withProject: true,
      }
      if (sessionFingerprint(row) !== target.fingerprint) {
        recordPreviewItem(sessionRef, {
          ...itemMeta,
          code: 'STALE_TARGET',
          message: '会话状态、执行器配置或工作区已变更，请重新调用 work_session_list 核实。',
          status: stats.status,
        })
        continue
      }
      const admission = evaluateSettleAdmission({
        row, stats, rule: ruleCheck.rule, thresholdDays: ruleCheck.thresholdDays, nowMs,
      })
      recordPreviewItem(sessionRef, {
        ...itemMeta,
        eligible: admission.eligible,
        alreadySettled: admission.alreadySettled,
        outcome: admission.outcome,
        code: admission.code,
        message: admission.message,
        fingerprint: settlePreviewItemFingerprint(row, stats),
        status: admission.status,
        lastActivityAt: admission.lastActivityAt,
        inactiveDays: admission.inactiveDays,
        withSettledAt: true,
      })
    }

    const previewId = 'sp_' + randomBytes(12).toString('hex')
    const expiresAtMs = nowMs + limits.settle.previewTtlMs
    const requestHash = deriveSettleRequestHash({
      previewId,
      sessionRefs: refsCheck.sessionRefs,
      rule: ruleCheck.rule,
      thresholdDays: ruleCheck.thresholdDays,
    })
    settlePreviews.set(previewId, {
      scope: scopeKey(origin),
      requestHash,
      sessionRefs: refsCheck.sessionRefs,
      rule: ruleCheck.rule,
      thresholdDays: ruleCheck.thresholdDays,
      retentionDays: retentionDays ?? null,
      createdAtMs: nowMs,
      expiresAtMs,
      items: previewItems,
    })
    while (settlePreviews.size > limits.settle.maxPreviews) {
      settlePreviews.delete(settlePreviews.keys().next().value)
    }

    return {
      untrustedData: true,
      dryRun: true,
      previewId,
      expiresAt: new Date(expiresAtMs).toISOString(),
      rule: ruleCheck.rule,
      thresholdDays: ruleCheck.thresholdDays,
      settledRetention,
      sideEffectsNote: SETTLE_SIDE_EFFECTS_NOTE,
      limitations: [...SETTLE_LIMITATIONS],
      summary: { total: results.length, willSettle, alreadySettled, rejected },
      results,
    }
  }

  function sessionSettle(args, origin) {
    assertAllowedKeys(args, ['previewId', 'sessionRefs', 'rule', 'inactiveDays'])
    if (!isPreviewId(args.previewId)) {
      rejectCode('INVALID_PREVIEW', 'previewId 无效，请先调用 work_session_settle_preview 获取。')
    }
    const { refsCheck, ruleCheck } = parseSettleArgs(args)

    const executionKey = deriveSettleExecutionKey({ origin })
    const requestHash = deriveSettleRequestHash({
      previewId: args.previewId,
      sessionRefs: refsCheck.sessionRefs,
      rule: ruleCheck.rule,
      thresholdDays: ruleCheck.thresholdDays,
    })
    const ensurePreviewUnused = () => {
      if (db.prepare('SELECT executionKey FROM sessionSettleExecution WHERE previewId=?').get(args.previewId)) {
        rejectCode('PREVIEW_ALREADY_USED', '该预览已执行过，请重新调用 work_session_settle_preview 生成新预览。')
      }
    }
    // Fast read-only idempotency check before taking a write lock or bumping settings.revision.
    const cachedReplay = lookupSettleExecution(executionKey, origin, requestHash)
    if (cachedReplay) return cachedReplay
    ensurePreviewUnused()

    const preview = settlePreviews.get(args.previewId)
    if (!preview || preview.scope !== scopeKey(origin)) {
      rejectCode('STALE_PREVIEW', '预览引用已失效或不属于当前消息，请重新调用 work_session_settle_preview。')
    }
    const ensurePreviewFresh = (nowMs = Date.now()) => {
      if (nowMs > preview.expiresAtMs) {
        settlePreviews.delete(args.previewId)
        rejectCode('STALE_PREVIEW', '预览已过期，请重新调用 work_session_settle_preview。')
      }
      return nowMs
    }
    ensurePreviewFresh()
    if (preview.requestHash !== requestHash) {
      rejectCode('PREVIEW_MISMATCH', '执行参数（会话列表、规则或阈值）与预览不一致，已拒绝执行。')
    }

    const changedIds = []
    const actorItemId = origin.itemId || '1'
    const response = transaction(() => {
      const replay = lookupSettleExecution(executionKey, origin, requestHash)
      if (replay) return replay
      ensurePreviewUnused()
      const retentionDays = readRetentionDays() ?? null
      if (retentionDays !== preview.retentionDays) {
        rejectCode('STALE_PREVIEW', '工作台「收尾会话清理」保留天数已变更，请重新预览并确认影响。')
      }
      const settledRetention = summarizeSettledRetention(retentionDays, DESKTOP.work.settledRetention)
      // Recheck preview expiry after acquiring the SQLite write lock so a lock wait
      // cannot commit a preview that expired before execution began.
      const nowMs = ensurePreviewFresh()
      const settledAtIso = new Date(nowMs).toISOString()
      const effectiveRetentionDays = retentionDays ?? DESKTOP.work.settledRetention.disabledValue
      // Insert the parent execution record first so child audit rows satisfy the
      // foreign key constraint under PRAGMA foreign_keys = ON.
      db.prepare(`INSERT INTO sessionSettleExecution(
        executionKey,previewId,requestHash,actorKind,actorSessionId,actorEpoch,actorMessageId,actorItemId,
        rule,thresholdDays,retentionDays,executedAt,resultJson
      ) VALUES(?,?,?,'companion',?,?,?,?,?,?,?,?,?)`).run(
        executionKey,
        args.previewId,
        requestHash,
        origin.sessionId,
        origin.epoch,
        origin.messageId,
        actorItemId,
        ruleCheck.rule,
        ruleCheck.thresholdDays,
        effectiveRetentionDays,
        settledAtIso,
        '{}',
      )
      const insertAudit = db.prepare(`INSERT INTO sessionSettleAudit(
        id,executionKey,previewId,threadId,projectId,actorKind,actorSessionId,actorEpoch,actorMessageId,actorItemId,
        rule,thresholdDays,retentionDays,settledAt
      ) VALUES(?,?,?,?,?,'companion',?,?,?,?,?,?,?,?)`)

      let settledCount = 0
      let alreadySettledCount = 0
      let rejectedCount = 0
      const results = []
      const persistedResults = []

      const recordOutcome = (sessionRef, meta, {
        ok: itemOk = false, outcome = 'rejected', changed = false, code, message,
        settledAt = null, auditId = null, audit, status = 'unknown', lastActivityAt = null, inactiveDays = null,
      }) => {
        if (outcome === 'settled') settledCount += 1
        else if (outcome === 'already_settled') alreadySettledCount += 1
        else rejectedCount += 1
        const base = {
          sessionRef, ok: itemOk, outcome, changed, code, message, settledAt, auditId,
          ...(audit ? { audit } : {}), status, lastActivityAt, inactiveDays,
        }
        results.push({ ...base, ...meta })
        persistedResults.push(base)
      }
      const rejectItem = (sessionRef, meta, code, message, extra) =>
        recordOutcome(sessionRef, meta, { code, message, ...extra })
      const alreadySettledItem = (sessionRef, meta, settledAt, extra) =>
        recordOutcome(sessionRef, meta, {
          ok: true, outcome: 'already_settled', code: 'ALREADY_SETTLED',
          message: ALREADY_SETTLED_MSG, settledAt, ...extra,
        })

      for (const pItem of preview.items) {
        const previewDisplay = {
          ...(pItem.projectRef ? { projectRef: pItem.projectRef } : {}),
          ...(pItem.projectName ? { projectName: pItem.projectName } : {}),
          ...(pItem.title ? { title: pItem.title } : {}),
        }

        // Rejected items from preview (including stale/missing refs) never re-resolve
        // or trigger database reads/writes during execution.
        if (!pItem.eligible && pItem.outcome !== 'already_settled') {
          rejectItem(pItem.sessionRef, previewDisplay, pItem.code, pItem.message, {
            settledAt: pItem.settledAt ?? null,
            status: pItem.status,
            lastActivityAt: pItem.lastActivityAt,
            inactiveDays: pItem.inactiveDays,
          })
          continue
        }

        const row = pItem.threadId && pItem.projectId ? loadSessionRow(pItem.threadId, pItem.projectId) : null
        // Reuse projectRef captured during preview so the write transaction never calls
        // external filesystem/provider checks (available/inspect via loadProjectState).
        const displayMeta = row
          ? {
              ...(pItem.projectRef ? { projectRef: pItem.projectRef } : {}),
              projectName: projectNameOf({ name: row.projectName, scratch: row.projectScratch }),
              title: sessionTitleOf(row),
            }
          : previewDisplay

        if (pItem.outcome === 'already_settled') {
          if (!row) {
            rejectItem(pItem.sessionRef, displayMeta, 'SESSION_NOT_FOUND', '会话已不存在。')
            continue
          }
          const stats = sessionSettleStats(row)
          const admission = evaluateSettleAdmission({ row, stats, rule: ruleCheck.rule, thresholdDays: ruleCheck.thresholdDays, nowMs })
          const timing = { lastActivityAt: admission.lastActivityAt, inactiveDays: admission.inactiveDays }
          if (!admission.alreadySettled && admission.outcome === 'rejected') {
            rejectItem(pItem.sessionRef, displayMeta, admission.code, admission.message, {
              settledAt: row.settledAt, status: admission.status, ...timing,
            })
            continue
          }
          if (row.settledAt === null || row.settledAt !== pItem.settledAt) {
            rejectItem(pItem.sessionRef, displayMeta, 'STALE_TARGET', '会话收尾状态在预览后已变化（例如已被恢复），未执行收尾，请重新预览。', {
              settledAt: row.settledAt, status: stats.status, ...timing,
            })
            continue
          }
          alreadySettledItem(pItem.sessionRef, displayMeta, row.settledAt, { status: stats.status, ...timing })
          continue
        }

        if (!row) {
          rejectItem(pItem.sessionRef, displayMeta, 'SESSION_NOT_FOUND', '会话在预览后已不存在。')
          continue
        }

        const stats = sessionSettleStats(row)
        const liveFp = settlePreviewItemFingerprint(row, stats)
        const admission = evaluateSettleAdmission({ row, stats, rule: ruleCheck.rule, thresholdDays: ruleCheck.thresholdDays, nowMs })
        const liveMeta = { status: admission.status, lastActivityAt: admission.lastActivityAt, inactiveDays: admission.inactiveDays }
        if (admission.outcome === 'already_settled') {
          alreadySettledItem(pItem.sessionRef, displayMeta, row.settledAt, liveMeta)
          continue
        }
        if (!admission.eligible) {
          rejectItem(pItem.sessionRef, displayMeta, admission.code, admission.message, { settledAt: row.settledAt, ...liveMeta })
          continue
        }
        if (liveFp !== pItem.fingerprint) {
          rejectItem(pItem.sessionRef, displayMeta, 'STALE_TARGET', '会话状态、轮次或配置在预览后已变化，已跳过收尾，请重新预览。', {
            settledAt: row.settledAt, ...liveMeta,
          })
          continue
        }

        if (!applyThreadSettle(db, row.id, true, settledAtIso)) {
          const fresh = db.prepare('SELECT settledAt FROM thread WHERE id=?').get(row.id)
          if (fresh?.settledAt) {
            alreadySettledItem(pItem.sessionRef, displayMeta, fresh.settledAt, liveMeta)
          } else {
            rejectItem(pItem.sessionRef, displayMeta, 'STALE_TARGET', '会话收尾状态并发变更，请重新预览。', liveMeta)
          }
          continue
        }

        const auditId = randomUUID()
        insertAudit.run(
          auditId,
          executionKey,
          args.previewId,
          row.id,
          row.projectId,
          origin.sessionId,
          origin.epoch,
          origin.messageId,
          actorItemId,
          ruleCheck.rule,
          ruleCheck.thresholdDays,
          effectiveRetentionDays,
          settledAtIso,
        )
        changedIds.push(row.id)
        recordOutcome(pItem.sessionRef, displayMeta, {
          ok: true,
          outcome: 'settled',
          changed: true,
          code: 'SETTLED',
          message: '已收尾（不删数据，到期清理前可在工作台侧栏「已收尾」→「恢复会话」恢复）。',
          settledAt: settledAtIso,
          auditId,
          audit: {
            auditId,
            actor: 'companion',
            settledAt: settledAtIso,
            rule: ruleCheck.rule,
            thresholdDays: ruleCheck.thresholdDays,
            retentionDays,
          },
          ...liveMeta,
        })
      }

      const summary = {
        total: results.length,
        settled: settledCount,
        alreadySettled: alreadySettledCount,
        rejected: rejectedCount,
      }
      const envelope = {
        untrustedData: true,
        dryRun: false,
        duplicate: false,
        previewId: args.previewId,
        rule: ruleCheck.rule,
        thresholdDays: ruleCheck.thresholdDays,
        executedAt: settledAtIso,
        settledRetention,
        sideEffectsNote: SETTLE_SIDE_EFFECTS_NOTE,
        limitations: [...SETTLE_LIMITATIONS],
        summary,
      }
      // Persist only non-sensitive outcome fields (no raw paths or session titles) so
      // replay stays safe even after settled-retention deletes the original thread.
      const storedPayload = { ...envelope, results: persistedResults }
      db.prepare('UPDATE sessionSettleExecution SET resultJson=? WHERE executionKey=?').run(
        JSON.stringify(storedPayload),
        executionKey,
      )
      return { ...envelope, results }
    })

    if (!response.duplicate) settlePreviews.delete(args.previewId)
    for (const id of changedIds) {
      try { notifyThreadSettled(id, runner, panel) } catch { /* post-commit hook must not mask committed settle */ }
    }
    if (changedIds.length > 0) push()
    return response
  }

  function recordReportEvent({ eventKind, threadId, turnId, pendingId = null, followUpId = null, reason = null }) {
    if (scheduled(threadId)) return false
    if (isClosing() || !reportEnabled()) {
      clearReports()
      return false
    }
    if (!limits.reportEventKinds.includes(eventKind) || !threadId || !turnId) return false
    const thread = db.prepare('SELECT id,projectId FROM thread WHERE id=?').get(threadId)
    if (!thread) return false
    if (eventKind === 'held') {
      if (!followUpId) return false
      const row = db.prepare('SELECT id,source,state FROM followUp WHERE id=? AND threadId=?').get(followUpId, threadId)
      if (!row || !isReportEligibleSource(row.source) || row.state !== 'held') return false
    } else {
      const turn = db.prepare('SELECT id,source,status FROM turn WHERE id=? AND threadId=?').get(turnId, threadId)
      if (!turn || !isReportEligibleSource(turn.source)) return false
      if (eventKind === 'needs_attention') {
        if (!pendingId || turn.status !== 'waiting') return false
        const item = db.prepare('SELECT 1 FROM pending WHERE id=? AND turnId=?').get(pendingId, turnId)
        if (!item) return false
      }
    }
    const rev = db.prepare('SELECT revision FROM settings').get()?.revision
    const version = Number.isSafeInteger(rev) && rev >= 1 ? rev : 1
    const reportRef = 'rr_' + randomBytes(12).toString('hex')
    const sessionKey = sessionKeyOf(threadId)
    const turnKey = turnKeyOf(turnId)
    const itemKey = itemKeyOf(eventKind === 'held' ? followUpId : eventKind === 'needs_attention' ? pendingId : turnId)
    const frame = buildReportEventFrame({ reportRef, sessionKey, turnKey, itemKey, eventKind, version }, limits)
    if (!frame) return false
    reportEvents.set(reportRef, {
      threadId,
      projectId: thread.projectId,
      turnId,
      pendingId,
      followUpId,
      eventKind,
      version,
      sessionKey,
      turnKey,
      itemKey,
      reason: eventKind === 'held' ? normalizeHeldReason(reason) : (reason ? normalizeFailedReason(reason) : null),
    })
    while (reportEvents.size > limits.maxReportEvents) {
      reportEvents.delete(reportEvents.keys().next().value)
    }
    try {
      emitReport(frame)
      return true
    } catch {
      return false
    }
  }

  function handleReportRead(request) {
    const requestId = isPlainObject(request) && typeof request.requestId === 'string' ? request.requestId : ''
    const failReport = (code, message) => fail(requestId, code, message, { type: 'companionReportReadResult' })
    if (isClosing()) return failReport('WORK_UNAVAILABLE', '工作台正在关闭或重连。')
    if (!reportEnabled()) {
      clearReports()
      return failReport('REPORT_DISABLED', '工作结果主动汇报未授权或已停用。')
    }
    const checked = validateReportReadEnvelope(request, limits)
    if (!checked.ok) return failReport(checked.code, checked.message)
    const okReport = data => ok(checked.requestId, data, undefined, 'companionReportReadResult')
    const skipReport = reason => {
      reportEvents.delete(checked.reportRef)
      return okReport({ deliver: false, reason })
    }
    const entry = reportEvents.get(checked.reportRef)
    if (entry && scheduled(entry.threadId)) return failReport('STALE_REPORT', '请在工作台核对。')
    if (!entry) return failReport('STALE_REPORT', '汇报引用已失效。')
    try {
      const thread = db.prepare(`SELECT t.id,t.projectId,t.title,t.turnId,coalesce(t.instanceId,t.provider) provider,
        p.name projectName,p.scratch projectScratch
        FROM thread t JOIN project p ON p.id=t.projectId
        WHERE t.id=? AND t.projectId=?`).get(entry.threadId, entry.projectId)
      if (!thread) return skipReport('target_missing')
      const base = {
        deliver: true,
        untrustedData: true,
        reportRef: checked.reportRef,
        sessionKey: entry.sessionKey,
        turnKey: entry.turnKey,
        itemKey: entry.itemKey,
        eventKind: entry.eventKind,
        version: entry.version,
        projectName: projectNameOf({ name: thread.projectName, scratch: thread.projectScratch }),
        title: sessionTitleOf(thread),
      }
      if (entry.eventKind === 'held') {
        const followRow = db.prepare('SELECT id,text,state,source FROM followUp WHERE id=? AND threadId=?').get(entry.followUpId, entry.threadId)
        if (!followRow || !isReportEligibleSource(followRow.source) || followRow.state !== 'held') {
          return skipReport('superseded')
        }
        return okReport({
          ...base,
          status: 'held',
          reason: normalizeHeldReason(entry.reason),
          queuedRequestPreview: redactCompanionText(publicUserText(followRow.text), limits.maxReportPreviewChars).text,
          ...EMPTY_REPLY,
        })
      }
      const turn = db.prepare('SELECT id,status,error,source,coalesce(instanceId,provider) provider FROM turn WHERE id=? AND threadId=?').get(entry.turnId, entry.threadId)
      if (!turn || !isReportEligibleSource(turn.source)) return skipReport('source_changed')
      const providerLabel = providerDisplayLabel(turn.provider, inspect(turn.provider, thread.projectId))
      const { backgroundWaiting } = readBackground(thread.id)
      const readReply = () => extractReportReply({
        assistantRows: db.prepare(ASSISTANT_TURN_SQL).all(thread.id, entry.turnId),
        redact: redactCompanionText,
        maxChars: limits.maxReportReplyChars,
      })
      const errorField = () => (turn.error ? { error: redactCompanionText(turn.error, limits.maxErrorChars).text } : {})
      if (entry.eventKind === 'needs_attention') {
        const pendingRow = db.prepare('SELECT body FROM pending WHERE id=? AND turnId=?').get(entry.pendingId, entry.turnId)
        if (!pendingRow || turn.status !== 'waiting') return skipReport('resolved')
        const pending = extractPendingSummary([pendingRow.body])
        return okReport({
          ...base,
          providerLabel,
          status: 'waiting_user',
          pendingCount: pending.count,
          pendingKinds: pending.kinds,
          ...EMPTY_REPLY,
        })
      }
      if (entry.eventKind === 'completed') {
        if (backgroundWaiting || (turn.status !== 'completed' && turn.status !== 'background')) {
          return skipReport('superseded')
        }
        const followCounts = db.prepare(`SELECT
          sum(CASE WHEN state='queued' THEN 1 ELSE 0 END) queued,
          sum(CASE WHEN state='held' THEN 1 ELSE 0 END) held
          FROM followUp WHERE threadId=? AND source='companion'`).get(thread.id)
        return okReport({
          ...base,
          providerLabel,
          status: 'completed',
          ...readReply(),
          queuedCount: Number(followCounts?.queued || 0),
          heldCount: Number(followCounts?.held || 0),
        })
      }
      if (entry.eventKind === 'failed') {
        if (turn.status !== 'failed' && entry.reason !== 'wake_failed') return skipReport('superseded')
        const heldCount = Number(db.prepare("SELECT count(*) count FROM followUp WHERE threadId=? AND state='held' AND source='companion'").get(thread.id)?.count || 0)
        return okReport({
          ...base,
          providerLabel,
          status: 'failed',
          reason: normalizeFailedReason(entry.reason),
          ...errorField(),
          ...readReply(),
          heldCount,
        })
      }
      if (entry.eventKind === 'unknown') {
        if (turn.status !== 'unknown') return skipReport('superseded')
        return okReport({
          ...base,
          providerLabel,
          status: 'unknown',
          reason: 'turn_unknown',
          ...errorField(),
          ...EMPTY_REPLY,
        })
      }
      return failReport('INVALID_EVENT', '不支持的汇报事件类型。')
    } catch {
      return failReport('WORK_ERROR', '无法读取工作台汇报内容。')
    }
  }

  function handle(request) {
    const requestId = isPlainObject(request) && typeof request.requestId === 'string' ? request.requestId : ''
    if (isClosing()) return fail(requestId, 'WORK_UNAVAILABLE', '工作台正在关闭或重连。')
    if (!enabled()) {
      clearRefs()
      clearReports()
      return fail(requestId, 'HANDOFF_DISABLED', '桌宠访问工作台未授权或已停用。')
    }
    const checked = validateCompanionEnvelope(request, limits)
    if (!checked.ok) return fail(requestId, checked.code, checked.message)
    ensureScope(checked.origin)
    try {
      if (checked.op === 'project_list') return ok(checked.requestId, projectList(checked.args))
      if (checked.op === 'session_list') return ok(checked.requestId, sessionList(checked.args))
      if (checked.op === 'session_read') {
        const readResult = sessionRead(checked.args)
        return ok(checked.requestId, readResult.data, readResult.meta)
      }
      if (checked.op === 'session_create') return ok(checked.requestId, sessionCreate(checked.args, checked.origin))
      if (checked.op === 'session_send') return ok(checked.requestId, sessionSend(checked.args, checked.origin))
      if (checked.op === 'session_settle_preview') return ok(checked.requestId, sessionSettlePreview(checked.args, checked.origin))
      if (checked.op === 'session_settle') return ok(checked.requestId, sessionSettle(checked.args, checked.origin))
      return fail(checked.requestId, 'INVALID_OPERATION', '不支持的工作台操作。')
    } catch (error) {
      if (error instanceof WorkError) {
        return fail(checked.requestId, error.code || 'REJECTED', error.message)
      }
      return fail(checked.requestId, 'WORK_ERROR', '无法处理工作台请求，请稍后再试或回工作台核实。')
    }
  }

  return { handle, handleReportRead, recordReportEvent, clearRefs, clearReports,
    targets: { scopedTarget, insertThread, loadProjectState } }
}
