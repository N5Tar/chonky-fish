/** Work-only SQLite projections. Provider objects and native references never enter a snapshot. */
import { modelMessage, rejectModel } from '../providers/errors.js'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { createI18n, isLocalePreference } from '../../shared/i18n/index.js'
import { readResolvedLocale, writeLocalePreference } from '../../shared/i18n/storage.js'
import { bindProject, createProjectValidator, validateProject } from './project.js'
import { decodeDraft } from './algorithms/composer.js'
import { HANDOFF_INPUT_PREFIX } from './algorithms/companion-handoff.js'
import { plainDraftText } from './algorithms/citations.js'
import { correctMessage, forkThread, installHistoryViews } from './forks.js'
import { checkouts } from './checkouts.js'
import { isValidSettledRetentionDays } from './algorithms/settled-retention.js'
import { startSettledRetention } from './settled-retention.js'
import { scratchFolders } from './scratch.js'
import { now, openDatabase, readAgentConcurrency, reject, WorkError } from './database.js'
import { decodeStepBody } from './algorithms/step-codec.js'
import { timeline, titleOf } from './timeline.js'
import { agentReader, createAgyAgentRecovery, legacyAgent } from './agent-threads.js'
import { apiConnections } from '../providers/api.js'
import { packCatalogs } from '../providers/algorithms/catalog-wire.js'
import { apiId, connectionNames, conversationId, validApiModel } from '../providers/algorithms/catalog.js'
import { textGeneration } from './text-generation.js'
import { validPrices } from './algorithms/usage-settings.js'
import { providerSettings } from './provider-settings.js'
import { driverOf, providerId } from './algorithms/provider-settings.js'
import { providers } from './manifest.js'
import { isEffort, isModelId } from './models.js'
import { workIssues } from './issues.js'
import { createSpellbook, validateSpellInput } from './spellbook.js'
import { forgeSpell } from './spell-forge.js'
import { createMemories } from './memories/index.js'
import { scheduledWork } from './scheduled-tasks.js'
import { applyThreadSettle, createCompanionHandoff, notifyThreadSettled } from './companion-handoff.js'
import { isFixedAgentAvatarId } from './algorithms/agent-avatars.js'
import { defaultAgentRoles, isValidAgentConcurrency, normalizeAgentRole } from './algorithms/agent-routing.js'
import { monitorCalls, monitorContext } from './algorithms/call-monitor.js'

const limits = DESKTOP.work
// macOS's display name can contain spaces and Unicode that its DNS name loses.
// Resolve it once in the work host, without gating the first SQLite snapshot.
let computerName
function localDeviceName(onChange) {
  let name = hostname().replace(/\.local\.?$/i, '')
  if (process.platform === 'darwin') {
    computerName ??= new Promise(resolve => {
      execFile('/usr/sbin/scutil', ['--get', 'ComputerName'], {
        cwd: '/', env: {}, timeout: limits.availabilityTimeoutMs, maxBuffer: limits.maxPathChars,
      }, (error, output) => resolve(error ? '' : output.trim()))
    }).catch(() => '')
    computerName.then(value => {
      if (!value || value === name || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)) return
      name = value
      onChange()
    })
  }
  return () => name
}

import { commands } from './commands.js'
const identifier = value => typeof value === 'string' && value.length <= limits.maxRequestIdChars && /^[A-Za-z0-9_.:-]+$/.test(value)
const size = value => Buffer.byteLength(JSON.stringify(value))
const PAGE_TRUE_BYTES = size({ messages: [], historyTruncated: true, completedTurns: {} })
const PAGE_FALSE_BYTES = size({ messages: [], historyTruncated: false, completedTurns: {} })
const RECENT_COLUMNS = `SELECT m.id,m.turnId,m.role,m.title,m.status,m.steeredAt,m.phase,t.provider,
  CASE WHEN m.role='user' AND m.steeredAt IS NULL AND t.source='workbench'
    AND NOT EXISTS(SELECT 1 FROM message u WHERE u.turnId=m.turnId AND u.role='user' AND u.steeredAt IS NULL AND u.seq<m.seq)
    THEN t.inputId END AS inputId,
  coalesce(src.instanceId,src.provider) fromProvider,src.selectedModel fromModel,
  coalesce(t.instanceId,t.provider) toProvider,t.selectedModel toModel,
  t.startedAt AS turnStart,CASE WHEN t.status='completed' THEN t.updatedAt END AS turnEnd,
  ${legacyAgent} AS agentHistory, a.revision agentRevision,a.instanceId agentInstanceId,a.model agentModel,a.roleId agentRole,a.avatar agentAvatar,
  CASE WHEN s.kind='agent' THEN '' WHEN m.role='step' AND s.kind!='compaction' AND m.status!='running'
    AND (s.detailZstd IS NOT NULL OR length(m.text)>${limits.inlineStepChars})
    THEN NULL ELSE m.text END AS text, s.kind,s.summary,s.startedAt,s.exitCode,s.durationMs,s.viewedImagePath,s.appId
  FROM message m JOIN turn t ON t.id=m.turnId LEFT JOIN stepInfo s ON s.messageId=m.id
  LEFT JOIN turn src ON src.id=t.forkHandoffFrom AND m.role='user' AND m.steeredAt IS NULL
  LEFT JOIN agentThread a ON a.messageId=m.id`

function installHistoryCache(db) {
  const markId = expr => `INSERT INTO temp._histDirty(id) SELECT ${expr} WHERE NOT EXISTS(SELECT 1 FROM temp._histDirty WHERE id=${expr});`
  const markQuery = sql => `INSERT INTO temp._histDirty(id) SELECT DISTINCT x FROM (${sql}) WHERE NOT EXISTS(SELECT 1 FROM temp._histDirty WHERE id=x);`
  const markMsg = expr => markQuery(`SELECT m.threadId x FROM message m WHERE m.id=${expr} UNION SELECT h.threadId x FROM message m JOIN forkHistory h ON h.turnId=m.turnId WHERE m.id=${expr}`)
  const markHandoff = expr => markQuery(`SELECT c.threadId x FROM turn c WHERE c.forkHandoffFrom=${expr} UNION SELECT h.threadId x FROM turn c JOIN forkHistory h ON h.turnId=c.id WHERE c.forkHandoffFrom=${expr}`)
  const triggers = [
    ['message', 'i', `${markId('NEW.threadId')} ${markQuery('SELECT threadId x FROM forkHistory WHERE turnId=NEW.turnId')}`],
    ['message', 'u', `${markId('OLD.threadId')} ${markId('NEW.threadId')} ${markQuery('SELECT threadId x FROM forkHistory WHERE turnId IN (OLD.turnId,NEW.turnId)')}`],
    ['message', 'd', `${markId('OLD.threadId')} ${markQuery('SELECT threadId x FROM forkHistory WHERE turnId=OLD.turnId')}`],
    ['turn', 'i', `${markId('NEW.threadId')} ${markQuery('SELECT threadId x FROM forkHistory WHERE turnId=NEW.id')}`],
    ['turn', 'u', `${markId('OLD.threadId')} ${markId('NEW.threadId')} ${markQuery('SELECT threadId x FROM forkHistory WHERE turnId IN (OLD.id,NEW.id)')} ${markHandoff('OLD.id')} ${markHandoff('NEW.id')}`],
    ['turn', 'd', `${markId('OLD.threadId')} ${markQuery('SELECT threadId x FROM forkHistory WHERE turnId=OLD.id')} ${markHandoff('OLD.id')}`],
    ['stepInfo', 'i', markMsg('NEW.messageId')],
    ['stepInfo', 'u', `${markMsg('OLD.messageId')} ${markMsg('NEW.messageId')}`],
    ['stepInfo', 'd', markMsg('OLD.messageId')],
    ['agentThread', 'i', markMsg('NEW.messageId')],
    ['agentThread', 'u', `${markMsg('OLD.messageId')} ${markMsg('NEW.messageId')}`],
    ['agentThread', 'd', markMsg('OLD.messageId')],
    ['forkHistory', 'i', markId('NEW.threadId')],
    ['forkHistory', 'u', `${markId('OLD.threadId')} ${markId('NEW.threadId')}`],
    ['forkHistory', 'd', markId('OLD.threadId')],
  ]
  const events = { i: 'INSERT', u: 'UPDATE', d: 'DELETE' }
  // Avoid OR IGNORE inside triggers: SQLite lets an outer statement's ON CONFLICT
  // clause (e.g. stepInfo's DO UPDATE) override trigger-level conflict resolution.
  db.exec('CREATE TEMP TABLE _histDirty(id TEXT PRIMARY KEY) WITHOUT ROWID;\n' +
    triggers.map(([t, e, body]) => `CREATE TEMP TRIGGER _hd_${t}_${e} AFTER ${events[e]} ON ${t} BEGIN ${body} END;`).join('\n'))
}

function projectRow({ turnStart, turnEnd, fromProvider, fromModel, toProvider, toModel, ...item }) {
  if (fromProvider) item.forkHandoff = {
    from: { provider: fromProvider, model: fromModel }, to: { provider: toProvider, model: toModel },
  }
  // A manual steer can change a companion turn's source to workbench.
  if (!identifier(item.inputId) || item.inputId.startsWith(DESKTOP.scheduledTasks.workInputPrefix) || item.inputId.startsWith(HANDOFF_INPUT_PREFIX)) {
    delete item.inputId
  }
  if (item.agentHistory) { item.agentHistory = true; item.role = 'agent' }
  else delete item.agentHistory
  if (!item.agentInstanceId) { delete item.agentInstanceId; delete item.agentModel }
  if (!item.agentRole) delete item.agentRole
  if (!isFixedAgentAvatarId(item.agentAvatar)) delete item.agentAvatar
  for (const key of ['kind', 'summary', 'startedAt', 'exitCode', 'durationMs', 'viewedImagePath', 'appId', 'agentRevision', 'steeredAt', 'phase']) {
    if (item[key] === null) delete item[key]
  }
  return { item, itemBytes: size(item), turnStart, turnEnd }
}

function cloneItem(item) {
  return item.forkHandoff
    ? { ...item, forkHandoff: { from: { ...item.forkHandoff.from }, to: { ...item.forkHandoff.to } } }
    : { ...item }
}

const disabled = {
  inspect: () => ({ available: false, reason: '未启用执行器。', model: '' }),
  notices: () => false,
}

function validField(key, value, request) {
  if (key === 'days') return isValidSettledRetentionDays(value, limits.settledRetention)
  if (key === 'nativeConfirmedReset') return value === true
  if (key === 'answers') return Array.isArray(value) && value.length <= limits.maxApprovalOptions && size(value) < limits.maxRequestBytes
  if (key === 'input') return value && typeof value === 'object' && !Array.isArray(value) && identifier(value.action) && size(value) < limits.maxRequestBytes / 2
  if (key === 'workspaceId' && !value) return value === ''
  if (key === 'worktreeIds') return Array.isArray(value) && value.length > 0 && value.length <= limits.maxEntries &&
    new Set(value).size === value.length && value.every(identifier)
  if (['startFromOrigin', 'isRemote', 'create', 'deleteWorktree', 'settled', 'pinned'].includes(key)) return typeof value === 'boolean'
  if (typeof value !== 'string') return false
  if (key === 'inputId' && value.startsWith(DESKTOP.scheduledTasks.workInputPrefix)) return false
  if (key === 'title') return value.isWellFormed() && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)
  if (key === 'mode') return value === 'queue' || value === 'steer'
  if (key === 'agyPermission') return value === 'full' || value === 'ask'
  if (key === 'locale') return isLocalePreference(value)
  if (key === 'envMode') return value === 'local' || value === 'worktree'
  if (key === 'branch') return value.length <= limits.maxPathChars && value.isWellFormed() &&
    !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value)
  if (key === 'previousThreadId' && !value) return true
  if (key === 'draft' || key === 'expectedDraft' || key === 'path') return true
  if (key === 'modelGeneration') return !value || identifier(value)
  if (key === 'model' || key === 'expectedModel') return value === '' || isModelId(value) || validApiModel(value, limits.textGeneration.modelChars)
  if (key === 'effort' || key === 'expectedEffort') return value === '' || isEffort(value)
  return identifier(value)
}

function validate(request) {
  let keys = commands.get(request.type)
  if (request.type === 'startTurn' || request.type === 'retryTurn') {
    keys = keys.concat(['expectedProvider', 'expectedProjectId', 'expectedModel', 'expectedEffort', 'expectedWorkspaceId']
      .filter(key => Object.hasOwn(request, key)))
  }
  if ((request.type === 'startTurn' || request.type === 'followUp') && Object.hasOwn(request, 'expectedDraft')) {
    keys = keys.concat('expectedDraft')
  } else if (request.type === 'issues' && Object.hasOwn(request, 'threadId')) {
    keys = keys.concat('threadId')
  } else if (request.type === 'deleteThread' && request.deleteWorktree === true) {
    keys = keys.concat(['deleteWorktree','expectedWorkspaceId'])
  } else if (request.type === 'memories' && request.input?.action === 'reset' && request.nativeConfirmedReset === true) {
    keys = keys.concat('nativeConfirmedReset')
  } else if (['saveSessionDraft', 'saveDraft'].includes(request.type)) {
    keys = keys.concat(['model', 'effort', 'agyPermission', 'modelGeneration'].filter(key => Object.hasOwn(request, key)))
    if (request.type === 'saveDraft' && Object.hasOwn(request, 'provider')) keys.push('provider')
  }
  if (!keys || Object.keys(request).length !== keys.length + 2 ||
      !keys.every(key => Object.hasOwn(request, key) && validField(key, request[key], request))) reject('工作请求格式不正确。')
  if ('provider' in request && !conversationId(request.provider)) reject('请选择已登记的模型连接。')
  if (['saveSessionDraft', 'moveSessionDraft'].includes(request.type) &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(request.threadId)) {
    reject('草稿标识无效。')
  }
  for (const field of ['draft', 'expectedDraft']) {
    if (field in request && (request[field].length > limits.maxDraftChars || request[field].includes('\0') || !request[field].isWellFormed())) {
      reject('草稿过长或包含无效字符。')
    }
  }
}

export function openWorkspace({ directory, protectedRoots, runner = disabled, details, detailsEnabled, issuesEnabled = () => false,
  memoriesEnabled = () => false, scheduleEnabled = () => false, handoffEnabled = () => false, reportEnabled = () => false, providerDrivers, allowTextGeneration = true, modelsFile, modelsEnabled = () => true, quick, storage, clock, monitorLimits, onMonitorEvent }) {
  const database = openDatabase(directory)
  const { db, transaction } = database
  installHistoryViews(db)
  installHistoryCache(db)
  const policy = { protectedRoots: [...protectedRoots, directory] }
  const localeFile = join(directory, DESKTOP.files.locale)
  const translate = (key, values) => createI18n(readResolvedLocale(localeFile).resolvedLocale).t(key, values)
  const scratch = scratchFolders(directory, policy)
  let publish, timer, closing = false, broken = false
  function available(project) {
    try { return validateProject(project, policy) }
    catch { return false }
  }
  function push(fatal = false) {
    if (closing) return
    if (fatal) broken = true
    if (!publish || timer) return
    timer = setTimeout(() => {
      timer = null
      try {
        if (broken) throw new Error()
        publish({ type: 'update', state: snapshot() })
      } catch { publish({ type: 'disconnected' }) }
    }, limits.pushDelayMs)
  }
  function notice(kind) {
    if (closing || !publish || !['needs_attention', 'completed', 'failed'].includes(kind)) return
    try {
      if (!runner.notices()) return
      const { noticeLevel } = db.prepare('SELECT noticeLevel FROM settings').get()
      if (noticeLevel === 'all' || (noticeLevel === 'attention' && kind === 'needs_attention')) {
        // The committed transition is consumed once. Never scan old rows on restart.
        publish({ v: 1, kind })
      }
    } catch { /* Losing a bubble must never affect execution. */ }
  }
  const settings = runner.configure && providerSettings({ ...database, directory }, runner, providerDrivers)
  const api = settings && allowTextGeneration ? apiConnections({ ...database, directory }) : null
  const canManage = () => !!api && modelsEnabled()
  let importError
  try { if (canManage()) api.migrate(modelsFile) }
  catch { importError = true }
  const inspect = (id, projectId) => apiId(id)
    ? canManage() ? api.inspect(id) : { available: false, reason: translate('models.error.disabled') }
    : settings ? settings.inspect(id, projectId) : runner.inspect(id)
  const resolveApi = (...args) => {
    if (!canManage()) rejectModel('disabled')
    return api.resolve(...args)
  }
  const generators = api ? textGeneration({ ...database, directory, runner, inspect, push, api, canManage }) : null
  const roleModels = id => {
    return settings?.inspect(id)?.models ?? []
  }
  const resolveAgentProvider = value => {
    if (settings?.has(value)) return value
    const match = settings?.handle({ action: 'read' }).find(item => item.driver === value)
    return match?.id ?? ''
  }
  const normalizeRole = role => normalizeAgentRole(role, {
    now, driverOf, resolveProvider: resolveAgentProvider, models: roleModels, isEffort,
  })
  let turns
  const memories = createMemories({ ...database, directory, textGeneration: generators, enabled: memoriesEnabled, push,
    backgroundWaiting: threadId => turns.background(threadId).backgroundWaiting })
  let memoryModel = generators?.memoryModel
  function refreshMemoryModel() {
    const next = generators?.memoryModel
    if (isDeepStrictEqual(memoryModel, next)) return
    memoryModel = next
    memories.onModelChanged()
  }
  function agentRoles(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) reject('分工配置无效。')
    const { maxRoles, minConcurrent, maxConcurrent: maxConcurrentLimit } = limits.crossAgents
    const action = input.action
    if (action === 'read') {
      if (Object.keys(input).length !== 1) reject('分工配置无效。')
    } else if (action === 'setMaxConcurrent') {
      if (Object.keys(input).length !== 2 || !Object.hasOwn(input, 'maxConcurrent') ||
          !isValidAgentConcurrency(input.maxConcurrent, limits.crossAgents)) reject('分工配置无效。')
      db.prepare('UPDATE settings SET maxConcurrentAgents=?').run(input.maxConcurrent)
    } else if (action === 'save') {
      const requiredKeys = ['id','title','providerId','model','effort','whenToUse']
      const allowedKeys = new Set([...requiredKeys, 'avatarId'])
      const roleKeys = input.role && typeof input.role === 'object' && !Array.isArray(input.role) ? Object.keys(input.role) : null
      if (Object.keys(input).length !== 2 || !roleKeys ||
          !requiredKeys.every(key => Object.hasOwn(input.role, key)) ||
          roleKeys.some(key => !allowedKeys.has(key))) reject('分工配置无效。')
      const normalized = normalizeRole(input.role)
      if (!normalized) reject('分工配置无效。')
      if (normalized.providerId && !settings?.has(normalized.providerId)) reject('请选择已登记的提供方实例。')
      const exists = db.prepare('SELECT id,avatarId FROM agentRole WHERE id=?').get(normalized.id)
      if (!exists && db.prepare('SELECT count(*) count FROM agentRole').get().count >= maxRoles) reject('分工角色数量已达到上限。')
      const avatarId = Object.hasOwn(normalized, 'avatarId') ? normalized.avatarId : (exists?.avatarId ?? '')
      db.prepare(`INSERT INTO agentRole(id,title,providerId,model,effort,whenToUse,avatarId,updatedAt) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET title=excluded.title,providerId=excluded.providerId,model=excluded.model,
        effort=excluded.effort,whenToUse=excluded.whenToUse,avatarId=excluded.avatarId,updatedAt=excluded.updatedAt`)
        .run(normalized.id,normalized.title,normalized.providerId,normalized.model,normalized.effort,normalized.whenToUse,avatarId,normalized.updatedAt)
    } else if (action === 'delete') {
      if (Object.keys(input).length !== 2 || typeof input.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(input.id)) reject('分工配置无效。')
      if (db.prepare('SELECT 1 FROM agentRole WHERE id=?').get(input.id)) {
        memories.removeRoleHandbook(input.id)
        db.prepare('DELETE FROM agentRole WHERE id=?').run(input.id)
      }
    } else if (action === 'reset') {
      if (Object.keys(input).length !== 1) reject('分工配置无效。')
      const removed = db.prepare('SELECT id FROM agentRole').all().map(role => role.id).filter(id => !defaultAgentRoles.some(role => role.id === id))
      for (const id of removed) memories.removeRoleHandbook(id)
      db.prepare('DELETE FROM agentRole').run()
      const insert = db.prepare(`INSERT INTO agentRole(id,title,whenToUse,updatedAt) VALUES(?,?,?,?)`)
      for (const role of defaultAgentRoles) insert.run(role.id,role.title,role.whenToUse,now())
    } else reject('未知的分工配置操作。')
    const catalog = settings?.handle({ action: 'read' }) ?? []
    return { roles: db.prepare('SELECT * FROM agentRole ORDER BY id').all(), maxRoles,
      maxConcurrent: readAgentConcurrency(db), minConcurrent, maxConcurrentLimit,
      providers: catalog.map(item => ({ id:item.id,driver:item.driver,name:item.name,enabled:item.enabled,available:item.available,
        models:(item.models ?? roleModels(item.id)).map(model => ({ id:model.id,name:model.name,efforts:model.efforts,defaultEffort:model.defaultEffort })) })) }
  }
  function agentRolesFromTurn(input) {
    if (!input || !['read', 'save'].includes(input.action)) reject('仅支持读取或保存分工配置。')
    const result = transaction(() => agentRoles(input))
    if (input.action === 'save') push()
    return { ...result, roles: result.roles.map(({ avatarId: _avatarId, ...role }) => role) }
  }
  const workspaces = checkouts({ ...database, directory, policy, scratch, available, push, runner, generators })
  workspaces.generators = generators
  let panelRevision = 0
  const panel = details?.({ db, workspaces, enabled: detailsEnabled, runner, changed() { panelRevision++; push() } })
  workspaces.details = panel
  const issues = workIssues(db, issuesEnabled)
  const spells = createSpellbook({ db, limits })
  const agentProviders = projectId => (settings?.handle({ action:'read' }) ?? []).flatMap(item => {
    const info = inspect(item.id, projectId)
    return info?.available && runner.agentEnabled(item.driver)
      ? [{ id:item.id, driver:item.driver, name:item.name, model:info.model || '' }] : []
  })
  let companion
  function emitReport(frame) {
    if (closing || !publish || !handoffEnabled() || !reportEnabled()) return
    try { publish(frame) } catch { /* Losing a report event must never affect execution. */ }
  }
  turns = timeline({ ...database, available, runner, inspect, resolveApi, translate, agentProviders, agentRoles: agentRolesFromTurn, push, notice, workspaces, issues, memories,
    onReportEvent: event => companion?.recordReportEvent(event), clock, monitorLimits, onMonitorEvent })
  companion = createCompanionHandoff({
    db, transaction, available, settings, inspect, runner, turns, push, panel,
    enabled: handoffEnabled,
    reportEnabled: () => handoffEnabled() && reportEnabled(),
    emitReport,
    isClosing: () => closing || broken,
    hasRunningJobs: threadId => Boolean(panel?.hasRunningJobs?.(threadId)),
  })
  runner.onHealthChange?.(() => push())
  // Stream live output. Once settled, fetch longer logs only on expansion.
  const recentOwned = db.prepare(`${RECENT_COLUMNS}
    WHERE m.threadId=? AND m.seq<? ORDER BY m.seq DESC LIMIT ?`)
  const recentForked = db.prepare(`${RECENT_COLUMNS}
    -- Limit the indexed merge before fetching message bodies and step data.
    WHERE m.seq IN (SELECT seq FROM visibleMessage WHERE viewId=? AND seq<? ORDER BY seq DESC LIMIT ?)
    ORDER BY m.seq DESC`)
  const hasForkStmt = db.prepare('SELECT 1 FROM forkHistory WHERE threadId=? LIMIT 1')
  const hasVisibleOwned = db.prepare('SELECT 1 FROM message WHERE threadId=? LIMIT 1')
  const hasVisibleForked = db.prepare(`SELECT 1 FROM message WHERE threadId=?
    UNION ALL SELECT 1 FROM forkHistory h JOIN message m ON m.turnId=h.turnId WHERE h.threadId=? LIMIT 1`)
  const dataVersionStmt = db.prepare('PRAGMA data_version')
  const dirtyRowsStmt = db.prepare('SELECT id FROM temp._histDirty')
  const clearDirtyStmt = db.prepare('DELETE FROM temp._histDirty')
  const providerHistoryOwned = db.prepare(`SELECT coalesce(instanceId,provider) provider FROM turn WHERE threadId=?
    GROUP BY coalesce(instanceId,provider) ORDER BY min(rowid)`)
  const providerHistoryForked = db.prepare(`SELECT coalesce(instanceId,provider) provider FROM visibleTurn WHERE viewId=?
    GROUP BY coalesce(instanceId,provider) ORDER BY min(ordinal)`)
  const MAX_CACHE_BYTES = limits.maxTimelineBytes * 2
  const historyCache = new Map()
  let cachedBytes = 0, cachedDataVersion = dataVersionStmt.get().data_version, hasThreads = false
  const evictEntry = id => {
    const entry = historyCache.get(id)
    if (!entry) return
    cachedBytes -= entry.cacheBytes
    historyCache.delete(id)
  }
  const clearHistoryCache = () => {
    historyCache.clear()
    cachedBytes = 0
  }
  const putHistoryCache = (id, entry) => {
    if (db.isTransaction || entry.cacheBytes > MAX_CACHE_BYTES) return
    evictEntry(id)
    while (historyCache.size >= limits.maxEntries || cachedBytes + entry.cacheBytes > MAX_CACHE_BYTES) {
      evictEntry(historyCache.keys().next().value)
    }
    historyCache.set(id, entry)
    cachedBytes += entry.cacheBytes
  }
  const touchHistoryCache = (id, entry) => {
    if (db.isTransaction) return
    historyCache.delete(id)
    historyCache.set(id, entry)
  }
  function syncHistoryCache() {
    const version = dataVersionStmt.get().data_version
    if (version !== cachedDataVersion) {
      clearHistoryCache()
      cachedDataVersion = version
    }
    const dirty = dirtyRowsStmt.all()
    if (!dirty.length) return null
    if (db.isTransaction) return new Set(dirty.map(row => row.id))
    for (const { id } of dirty) evictEntry(id)
    clearDirtyStmt.run()
    return null
  }
  function cursor(threadId, before) {
    const seq = before === 'latest' ? Number.MAX_SAFE_INTEGER :
      db.prepare('SELECT seq FROM visibleMessage WHERE viewId=? AND id=?').get(threadId, before)?.seq
    if (!seq) reject('无法定位原消息。')
    return seq
  }

  // Index only the selected thread, independently of the 80-row transcript
  // pages. Never send step output or the composer's attachment metadata.
  const prompts = db.prepare(`SELECT id,role,CASE WHEN role='user' THEN text ELSE substr(text,1,?) END AS text
    FROM visibleMessage WHERE viewId=? AND seq<? AND role IN ('user','assistant') ORDER BY seq DESC`)
  function historyIndex(threadId, before) {
    const items = []
    let assistant = '', bytes = limits.historyBytes
    for (const row of prompts.iterate(limits.minimapPreviewChars, threadId, cursor(threadId, before))) {
      if (row.role === 'assistant') {
        assistant ||= row.text
        continue
      }
      const draft = decodeDraft(row.text)
      const user = (plainDraftText(draft) || draft.replyTo?.text || '').slice(0, limits.minimapPreviewChars).toWellFormed()
      const item = { id: row.id, user, assistant }
      bytes -= size(item) + 1
      if (bytes < 0 || items.length === limits.historyRows) return { items: items.reverse(), more: true }
      items.push(item)
      assistant = ''
    }
    return { items: items.reverse(), more: false }
  }

  function readHistory(threadId, seq, hasFork, budget) {
    const stmt = hasFork ? recentForked : recentOwned
    const rows = [], seenTurns = new Set()
    let remaining = budget, usedBytes = 0, hasMore = false, cachedLimit = limits.maxTimelineBytes, cacheBytes = 64
    for (const raw of stmt.iterate(threadId, seq, limits.historyRows + 1)) {
      const { item, itemBytes, turnStart, turnEnd } = projectRow(raw)
      // Every smaller page is a prefix of this newest-first list.
      const timing = turnEnd && !seenTurns.has(item.turnId) ? { startedAt: turnStart, completedAt: turnEnd } : null
      const timingPairBytes = timing ? size({ [item.turnId]: timing }) - 2 : 0
      const length = itemBytes + 1 + (timing ? timingPairBytes + 2 : 0)
      if (length > remaining || rows.length >= limits.historyRows) {
        hasMore = true
        if (rows.length < limits.historyRows) cachedLimit = usedBytes + length - 1
        break
      }
      if (timing) seenTurns.add(item.turnId)
      rows.push({ item, itemBytes, timing, timingPairBytes })
      cacheBytes += itemBytes + timingPairBytes + 24
      usedBytes += length
      remaining -= length
    }
    return { rows, hasMore, hasVisible: rows.length > 0 || hasMore, cachedLimit, cacheBytes }
  }

  function sliceRows(rows, hasMore, bytes, clone = true) {
    const messages = [], completedTurns = {}
    let remaining = bytes, itemSum = 0, timingSum = 0, timingCount = 0, historyTruncated = false
    for (const row of rows) {
      const { timing } = row
      const length = row.itemBytes + 1 + (timing ? row.timingPairBytes + 2 : 0)
      if (length > remaining || messages.length >= limits.historyRows) { historyTruncated = true; break }
      if (timing) {
        completedTurns[row.item.turnId] = clone ? { ...timing } : timing
        timingSum += row.timingPairBytes
        timingCount++
      }
      messages.push(clone ? cloneItem(row.item) : row.item)
      itemSum += row.itemBytes
      remaining -= length
    }
    if (!historyTruncated && hasMore) historyTruncated = true
    messages.reverse()
    const pageBytes = (historyTruncated ? PAGE_TRUE_BYTES : PAGE_FALSE_BYTES) +
      itemSum + (messages.length > 1 ? messages.length - 1 : 0) +
      timingSum + (timingCount > 1 ? timingCount - 1 : 0)
    return { page: { messages, historyTruncated, completedTurns }, pageBytes }
  }

  function latestHistoryPage(threadId, hasFork, bytes, dirtySet) {
    const canUseCache = !dirtySet?.has(threadId)
    const entry = canUseCache ? historyCache.get(threadId) : undefined
    if (bytes < 3) {
      let hasVisible = entry?.hasVisible
      if (hasVisible === null || hasVisible === undefined) {
        hasVisible = !!(hasFork ? hasVisibleForked.get(threadId, threadId) : hasVisibleOwned.get(threadId))
        if (canUseCache && !db.isTransaction) {
          if (entry) entry.hasVisible = hasVisible
          else putHistoryCache(threadId, { rows: null, hasMore: false, hasVisible, cachedLimit: 0, providers: null, cacheBytes: 64 })
        }
      }
      return {
        page: { messages: [], historyTruncated: hasVisible, completedTurns: {} },
        pageBytes: hasVisible ? PAGE_TRUE_BYTES : PAGE_FALSE_BYTES,
      }
    }
    if (bytes <= limits.maxTimelineBytes && entry?.rows && (!entry.hasMore || bytes <= entry.cachedLimit)) {
      touchHistoryCache(threadId, entry)
      return sliceRows(entry.rows, entry.hasMore, bytes)
    }
    const cacheable = bytes <= limits.maxTimelineBytes && canUseCache && !db.isTransaction
    const loaded = readHistory(threadId, Number.MAX_SAFE_INTEGER, hasFork, bytes)
    if (cacheable) putHistoryCache(threadId, { ...loaded, providers: entry?.providers ?? null })
    return sliceRows(loaded.rows, loaded.hasMore, bytes, cacheable)
  }

  function history(threadId, before, bytes) {
    const seq = cursor(threadId, before)
    const hasFork = !!hasForkStmt.get(threadId)
    if (before === 'latest') return latestHistoryPage(threadId, hasFork, bytes, syncHistoryCache()).page
    const loaded = readHistory(threadId, seq, hasFork, bytes)
    return sliceRows(loaded.rows, loaded.hasMore, bytes, false).page
  }

  const deviceName = localDeviceName(() => { if (hasThreads) push() })
  function snapshot() {
    const dirtySet = syncHistoryCache()
    const checkAvailable = createProjectValidator(policy)
    const meta = db.prepare(`SELECT revision,noticeLevel,followUpMode,providerRefreshSeconds,useMemories,settledRetentionDays
      FROM settings`).get()
    const health = settings?.health() ?? Object.fromEntries(Object.keys(providers).map(name => [name, runner.inspect(name)]))
    if (canManage()) Object.assign(health, api.health())
    for (const row of connectionNames(Object.keys(health).map(id => ({ id, name: health[id]?.name })))) {
      if (row.displayName) health[row.id] = { ...health[row.id], displayName: row.displayName }
    }
    const projects = db.prepare('SELECT * FROM project ORDER BY rowid').all().map(row => ({
      id: row.id, name: row.scratch ? '无项目' : row.name, path: row.path, unavailable: !checkAvailable(row),
      ...(row.scratch && { scratch: true }), ...(row.pinned && { pinned: true }),
    }))
    const pendingByTurn = new Map()
    for (const { turnId, body } of db.prepare('SELECT turnId,body FROM pending ORDER BY rowid').iterate()) {
      let list = pendingByTurn.get(turnId)
      if (!list) pendingByTurn.set(turnId, list = [])
      list.push(JSON.parse(body))
    }
    const projectThread = workspaces.projectThreads(projects, checkAvailable)
    const rawThreads = db.prepare(`SELECT t.id,t.projectId,coalesce(t.instanceId,t.provider) provider,t.draft,t.title,t.updatedAt,t.settledAt,t.model,t.effort,t.turnId,t.unread,t.agyPermission,
      EXISTS(SELECT 1 FROM modelReconfirm WHERE scope='thread' AND target=t.id) reconfirm,
      EXISTS(SELECT 1 FROM forkHistory WHERE threadId=t.id) hasFork,
      CASE WHEN turn.status IN ('completed','background') THEN coalesce(turn.instanceId,turn.provider)
        WHEN turn.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM forkHistory WHERE threadId=t.id) THEN
          (SELECT coalesce(instanceId,provider) FROM turn pt WHERE pt.threadId=t.id AND pt.status IN ('completed','background') ORDER BY pt.rowid DESC LIMIT 1)
        WHEN turn.id IS NOT NULL THEN
          (SELECT coalesce(instanceId,provider) FROM (
            SELECT pt.rowid ordinal,pt.instanceId,pt.provider FROM turn pt WHERE pt.threadId=t.id AND pt.status IN ('completed','background')
            UNION ALL
            SELECT vt.rowid ordinal,vt.instanceId,vt.provider FROM forkHistory fh JOIN turn vt ON vt.id=fh.turnId
              WHERE fh.threadId=t.id AND vt.status IN ('completed','background')
          ) ORDER BY ordinal DESC LIMIT 1)
      END lastProvider,
      coalesce(turn.status,'idle') status,coalesce(turn.error,'') error,turn.startedAt turnStart,turn.retrySuggested,
      f.sourceThreadId,f.turnId AS forkPoint,u.used,u.size FROM thread t LEFT JOIN turn ON t.turnId=turn.id
      LEFT JOIN threadFork f ON f.threadId=t.id
      LEFT JOIN contextUsage u ON u.threadId=t.id AND u.provider=coalesce(t.instanceId,t.provider) AND u.model=t.model
      ORDER BY t.updatedAt DESC,t.rowid DESC`).all()
    const followUpsByThread = turns.followUpsAll(rawThreads)
    const forkFlags = new Array(rawThreads.length)
    hasThreads = false
    const threads = rawThreads.map(({ turnStart, used, size, sourceThreadId, forkPoint, unread, hasFork, ...row }, index) => {
      const forked = !!hasFork
      forkFlags[index] = forked
      if (row.reconfirm) row.reconfirm = true
      else delete row.reconfirm
      if (unread) row.unread = true
      if (sourceThreadId) row.forkedFrom = { threadId: sourceThreadId, turnId: forkPoint }
      const approvals = row.turnId ? (pendingByTurn.get(row.turnId) ?? []) : []
      const startedAt = ['starting', 'running', 'waiting', 'cancelling'].includes(row.status) ? turnStart : null
      let usedProviders = []
      if (row.turnId) {
        hasThreads = true
        const canUseCache = !dirtySet?.has(row.id)
        const entry = canUseCache ? historyCache.get(row.id) : undefined
        let allProviders = entry?.providers
        if (!allProviders) {
          allProviders = (forked ? providerHistoryForked : providerHistoryOwned).all(row.id).map(r => r.provider)
          if (canUseCache && !db.isTransaction) {
            if (entry) entry.providers = allProviders
            else putHistoryCache(row.id, { rows: null, hasMore: false, hasVisible: null, providers: allProviders, cacheBytes: 64 })
          }
        }
        usedProviders = allProviders.filter(id => Object.hasOwn(health, id))
      }
      const checkout = projectThread(row)
      if (detailsEnabled && !detailsEnabled() && checkout.canDeleteWorktree) checkout.canDeleteWorktree = false
      return { ...row, ...turns.background(row.id), ...(used != null && { contextUsage: { used, size } }), ...checkout, approvals, followUps: followUpsByThread.get(row.id) ?? [],
        ...((row.status === 'failed' || row.retrySuggested) && turns.canRetry(row) && { canRetry: true }),
        canSteer: turns.canSteer(row), startedAt, usedProviders, isDraft: row.turnId === null,
        title: row.title || titleOf(row.draft) || '新会话' }
    })
    const state = { ...meta, ...readResolvedLocale(localeFile), projects, threads, deviceName: deviceName(), providers: health,
      supportsWorktrees: !detailsEnabled || !!detailsEnabled(), supportsSettlement: true, noticeEnabled: runner.notices(),
      spells: spells.menu(cachedDataVersion) }
    state.memoryStatus = memories.status()
    if (panel) Object.assign(state, { details: true, panelRevision })
    const issueIndex = issues.index()
    if (issueIndex) state.issues = issueIndex
    if (settings) {
      state.providerSettings = true
      if (runner.usage) state.usage = true
      if (generators) state.textGeneration = { cleanup: generators.voice(), manage: canManage(), importError }
    }
    // Page older rows instead of truncating diffs, losing a draft or overflowing the pipe.
    let stateBytes = size(state)
    if (stateBytes > limits.maxRequestBytes) stateBytes = size(packCatalogs({ state }).state)
    let bytes = Math.min(limits.maxTimelineBytes, limits.maxResponseBytes - stateBytes - limits.maxRequestBytes)
    for (let i = 0; i < threads.length; i++) {
      const thread = threads[i]
      const { page, pageBytes } = latestHistoryPage(thread.id, forkFlags[i], bytes, dirtySet)
      Object.assign(thread, page)
      bytes -= pageBytes
    }
    return state
  }

  function readDraft(id, projectId) {
    const row = db.prepare('SELECT projectId,coalesce(instanceId,provider) provider,model,effort,turnId FROM thread WHERE id=?').get(id)
    if (row && (row.projectId !== projectId || row.turnId !== null ||
        db.prepare('SELECT 1 FROM turn WHERE threadId=? LIMIT 1').get(id))) {
      reject('此草稿已发送或不属于所选项目。')
    }
    return row
  }

  function checkDestination(projectId) {
    const project = db.prepare('SELECT * FROM project WHERE id=?').get(projectId)
    if (!project || !available(project)) reject('项目目录不可用，请重新选择。')
  }

  // Keep text edits available offline. A new model never implicitly inherits
  // the previous model's effort. agy encodes the level in its invocation ID.
  function selectedModel(row, provider, request) {
    if (request.modelGeneration !== undefined && request.modelGeneration !== (inspect(provider).generation || '')) reject('连接账号已变化，请重新选择模型。')
    const previous = row?.provider === provider ? row : null
    const model = request.model ?? previous?.model ?? ''
    const sameModel = model === previous?.model
    const effort = request.effort ?? (sameModel ? previous.effort : '')
    if (request.model !== undefined && previous && request.modelGeneration === undefined &&
        db.prepare("SELECT 1 FROM modelReconfirm WHERE scope='thread' AND target=?").get(request.threadId)) {
      reject('连接账号已变化，请重新选择模型。')
    }
    if (effort && (driverOf(provider) !== 'codex' || !model)) reject('请先选择支持思考强度的 Codex 模型。')
    if (apiId(provider)) {
      if (model && (!previous || !sameModel) && !inspect(provider).models?.some(m => m.id === model && !m.hidden)) reject('模型不可用，请重新选择。')
    } else if (model && !isModelId(model)) reject('CLI 模型 ID 无效。')
    if (request.model !== undefined || !previous) {
      db.prepare("DELETE FROM modelReconfirm WHERE scope='thread' AND target=?").run(request.threadId ?? '')
    }
    return { model, effort }
  }

  // Record-only removal. Worktree deletion is a separate, explicitly confirmed operation.
  function removeRecords({ type, projectId, threadId }) {
    if (type === 'removeProject' && db.prepare('SELECT 1 FROM project WHERE id=? AND scratch=1').get(projectId)) reject('请单独管理无项目会话。')
    workspaces.assertReady(projectId ?? db.prepare('SELECT projectId FROM thread WHERE id=?').get(threadId)?.projectId, threadId)
    const ids = type === 'deleteThread' ? [threadId] :
      db.prepare('SELECT id FROM thread WHERE projectId=?').all(projectId).map(row => row.id)
    turns.assertIdle(ids)
    const result = type === 'deleteThread' ? db.prepare('DELETE FROM thread WHERE id=?').run(threadId)
      : db.prepare('DELETE FROM project WHERE id=?').run(projectId)
    if (!result.changes) reject('此记录已不存在。')
    if (type === 'deleteThread') evictEntry(threadId)
    else clearHistoryCache()
    return ids
  }

  function afterRemoval(ids) {
    // A failed release must not suppress other cleanup after a committed delete.
    for (const id of ids) {
      try { runner.release?.(id)?.catch?.(() => {}) } catch {}
    }
    try { panel?.removed(ids) } catch {}
    try { memories.cleanupDetached() } catch {}
  }

  function mutate(request) {
    const { type, projectId, threadId, provider, draft } = request
    switch (type) {
      case 'agentRoles': return { data: agentRoles(request.input) }
      case 'issues': return issues.handle(request)
      case 'spells': return { data: spells.handle(request.input) }
      case 'pinProject': {
        if (!db.prepare('UPDATE project SET pinned=? WHERE id=?').run(Number(request.pinned), projectId).changes) reject('项目已移除。')
        return { projectId }
      }
      case 'openScratch': {
        const current = db.prepare('SELECT * FROM project WHERE scratch=1').get()
        if (current) {
          if (!available(current) || current.path !== scratch.root) reject('无项目会话目录已变化。')
          return { projectId: current.id }
        }
        const { name, path, device, inode } = scratch.open()
        const id = randomUUID()
        db.prepare('INSERT INTO project (id,name,path,device,inode,scratch) VALUES (?,?,?,?,?,1)').run(id,name,path,device,inode)
        return { projectId: id }
      }
      case 'openProject': {
        let binding
        try { binding = bindProject(request.path, policy) }
        catch { reject('无法使用这个文件夹。请选择与陪伴和工作数据分开的项目目录。') }
        const { name, path, device, inode } = binding
        workspaces.manager.assertOutsideRemoval(path)
        const same = db.prepare('SELECT * FROM project WHERE path = ? OR (device = ? AND inode = ?)').get(path, device, inode)
        if (same?.scratch || path === scratch.root) reject('请选择「无项目」来创建独立会话。')
        if (same) {
          // Explicitly choosing a replacement checkout rebinds the existing project.
          if (!available(same)) {
            const threads = db.prepare('SELECT id FROM thread WHERE projectId=?').all(same.id)
            workspaces.assertReady(same.id)
            turns.assertIdle(threads.map(t => t.id))
            db.prepare('UPDATE project SET name=?,path=?,device=?,inode=? WHERE id=?').run(name,path,device,inode,same.id)
            db.prepare('DELETE FROM providerSession WHERE threadId IN (SELECT id FROM thread WHERE projectId=?)').run(same.id)
            db.prepare('DELETE FROM nativeTurn WHERE turnId IN (SELECT t.id FROM turn t JOIN thread h ON t.threadId=h.id WHERE h.projectId=?)').run(same.id)
            db.prepare('DELETE FROM contextUsage WHERE threadId IN (SELECT id FROM thread WHERE projectId=?)').run(same.id)
            return { projectId: same.id, afterCommit() {
              for (const thread of threads) runner.release?.(thread.id)
            } }
          }
          return { projectId: same.id }
        }
        const id = randomUUID()
        db.prepare('INSERT INTO project (id, name, path, device, inode) VALUES (?, ?, ?, ?, ?)').run(id, name, path, device, inode)
        return { projectId: id }
      }
      case 'moveSessionDraft': {
        const { targetProjectId } = request
        if (projectId === targetProjectId || !readDraft(threadId, projectId)) reject('请选择不同的目标项目。')
        checkDestination(targetProjectId)
        workspaces.assertReady(projectId, threadId)
        db.prepare('DELETE FROM checkout WHERE threadId=?').run(threadId)
        db.prepare('UPDATE thread SET projectId=?, updatedAt=? WHERE id=?').run(targetProjectId, now(), threadId)
        return { threadId, projectId: targetProjectId }
      }
      case 'forkThread': return forkThread(db, workspaces, request)
      case 'correctMessage': return correctMessage(db, workspaces, request)
      case 'renameThread': {
        const title = request.title.trim()
        if (!title) reject('会话标题不能为空。')
        if (Array.from(title).length > limits.maxTitleChars) reject('会话标题最多 ' + limits.maxTitleChars + ' 个字符。')
        // Renaming is metadata-only, including while a CLI turn is running.
        if (!db.prepare('UPDATE thread SET title=? WHERE id=? AND turnId IS NOT NULL').run(title, threadId).changes) {
          reject('会话已不存在或尚未发送。')
        }
        return { threadId }
      }
      case 'createThread':
      case 'saveSessionDraft': {
        // The window allocates a local draft UUID. Saving it never schedules work.
        // A first accepted turn permanently closes this provider-selection path.
        const id = threadId ?? randomUUID()
        const row = readDraft(id, projectId)
        if (!row || row.provider !== provider) checkDestination(projectId)
        const { model, effort } = selectedModel(row, provider, request)
        if (row) {
          db.prepare('UPDATE thread SET provider=?, instanceId=?, model=?, effort=?, draft=?, updatedAt=?, agyPermission=coalesce(?,agyPermission) WHERE id=?')
            .run(driverOf(provider), provider.includes('.') ? provider : null, model, effort, draft, now(), request.agyPermission ?? null, id)
          return { threadId: id }
        }
        db.prepare('INSERT INTO thread (id, projectId, provider, instanceId, model, effort, draft, updatedAt, agyPermission) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, projectId, driverOf(provider), provider.includes('.') ? provider : null, model, effort, draft ?? '', now(), request.agyPermission ?? 'full')
        return { threadId: id }
      }
      case 'saveDraft': {
        const row = db.prepare('SELECT projectId,coalesce(instanceId,provider) provider,model,effort,turnId FROM thread WHERE id=?').get(threadId)
        if (!row) reject('此线程已不存在。')
        const target = provider ?? row.provider
        if (target !== row.provider && (!row.turnId || request.model === undefined)) reject('请明确选择下一轮使用的模型。')
        const { model, effort } = selectedModel(row, target, request)
        if (target !== row.provider || model !== row.model) db.prepare('DELETE FROM contextUsage WHERE threadId=?').run(threadId)
        db.prepare('UPDATE thread SET provider=?,instanceId=?,model=?,effort=?,draft=?,updatedAt=?,agyPermission=coalesce(?,agyPermission) WHERE id=?')
          .run(driverOf(target), target.includes('.') ? target : null, model, effort, draft, now(), request.agyPermission ?? null, threadId)
        return { threadId }
      }
      case 'markRead': {
        // A delayed acknowledgement must not clear a later turn or reorder the inbox.
        db.prepare('UPDATE thread SET unread=0 WHERE id=? AND turnId=? AND unread=1').run(threadId, request.turnId)
        return { threadId }
      }
      case 'setSettled': {
        const row = db.prepare('SELECT turnId FROM thread WHERE id=?').get(threadId)
        if (!row?.turnId) reject('请先发送新会话的首条消息。')
        turns.assertIdle([threadId])
        if (applyThreadSettle(db, threadId, request.settled, now()) && request.settled) {
          return { threadId, afterCommit: () => notifyThreadSettled(threadId, runner, panel) }
        }
        return { threadId }
      }
      case 'deleteThread':
      case 'removeProject': {
        const ids = removeRecords(request)
        return { afterCommit: () => afterRemoval(ids) }
      }
      case 'setSettledRetentionDays':
        db.prepare('UPDATE settings SET settledRetentionDays=?').run(request.days)
        return { afterCommit: () => { retention.configure(request.days); push() } }
      case 'setFollowUpMode':
        db.prepare('UPDATE settings SET followUpMode=?').run(request.mode)
        return {}
      case 'manageFollowUp':
      case 'followUp': return turns.followUp(request)
      case 'startTurn': return turns.start(request)
      case 'retryTurn': return turns.retry(request)
      case 'stopBackground':
        if (runner.background && !runner.background()) reject('后台任务插件未启用。')
        return turns.control(request)
      case 'answer':
      case 'answerQuestions':
      case 'cancel':
        return turns.control(request)
      case 'setNotice':
        if (!runner.notices() || !['off', 'attention', 'all'].includes(request.level)) reject('当前无法启用工作提醒。')
        db.prepare('UPDATE settings SET noticeLevel=?').run(request.level)
        return {}
      case 'setLocale':
        writeLocalePreference(localeFile, request.locale)
        return {}
      default: reject('未识别的工作请求。')
    }
  }

  const agyRecovery = createAgyAgentRecovery({
    db, transaction, runner, isTurnLive: turnId => turns.hasLive?.(turnId) ?? false, onRecovered: push,
  })
  const readAgent = agentReader(db, runner, () => !closing && !broken, agyRecovery)
  function handle(request) {
    const requestId = request?.requestId
    if (!identifier(requestId)) return { requestId: '', ok: false, error: '工作请求标识无效。' }
    try {
      if (closing || broken) reject('请重新连接工作台，核实运行状态。')
      if (request.type === 'quickDecision') {
        if (!quick) return { requestId, ok: false, error: '当前工作台不支持快速决策。' }
        return quick.handle(request)
      }
      validate(request)
      if (request.draft) {
        const { replyTo: reply, citations } = decodeDraft(request.draft)
        if (citations) {
          const source = db.prepare("SELECT 1 FROM visibleMessage WHERE viewId=? AND id=? AND role='assistant'")
          for (const { citation: c } of citations) {
            if (c.threadId !== request.threadId || !source.get(request.threadId, c.messageId)) reject('引用的文字不在当前会话中。')
            if (c.text.length > limits.composer.citationTextChars || c.comment?.length > limits.composer.citationCommentChars ||
              c.prefix.length > limits.composer.citationContextChars || c.suffix.length > limits.composer.citationContextChars) reject('引用或批注过长。')
          }
        }
        if (reply && (reply.text.length > limits.composer.replyPreviewChars || reply.agents.length > limits.composer.replyAgents ||
            !db.prepare(`SELECT 1 FROM visibleMessage m JOIN turn t ON t.id=m.turnId WHERE m.viewId=? AND m.id=?
              AND m.role='assistant' AND m.status!='continuation' AND t.status IN ('completed','failed','cancelled','background')`)
              .get(request.threadId, reply.messageId))) reject('引用的回答不在当前会话中或尚未完成。')
      }
      if (request.provider && !(apiId(request.provider) ? inspect(request.provider).driver === 'api'
        : settings?.has(request.provider) ?? Object.hasOwn(providers, request.provider))) {
        const saved = request.threadId && db.prepare('SELECT coalesce(instanceId,provider) AS provider FROM thread WHERE id=?').get(request.threadId)
        if (saved?.provider !== request.provider) reject('提供方不存在。')
      }
      if (request.type === 'issues' && ['read', 'preview', 'visuals'].includes(request.input.action)) {
        return { requestId, ok: true, ...issues.handle(request) }
      }
      if (request.type === 'spells') {
        validateSpellInput(request.input, limits)
        if (request.input.action === 'list') return { requestId, ok: true, data: spells.list() }
        if (request.input.action === 'forge') {
          return (async () => {
            try {
              const data = await forgeSpell({ db, generators, inspect, available }, request.input)
              if (closing || broken) reject('请重新连接工作台，核实运行状态。')
              if (!data || typeof data !== 'object' || Array.isArray(data) ||
                  size(data) > limits.maxResponseBytes - limits.maxRequestBytes) {
                reject('铸咒结果无效或过大，请重试。')
              }
              return { requestId, ok: true, data }
            } catch (error) {
              return {
                requestId, ok: false,
                error: error instanceof WorkError ? modelMessage(error, translate) : '铸咒失败，请稍后重试。',
              }
            }
          })()
        }
      }
      if (request.type === 'storage') {
        if (!storage) reject('存储空间统计暂不可用。')
        const action = request.input?.action
        if (!['status', 'scan', 'cancel', 'clearCache'].includes(action)) reject('存储空间请求无效。')
        if (action === 'status') return { requestId, ok: true, data: storage.status() }
        if (action === 'cancel') return { requestId, ok: true, data: storage.cancel() }
        if (action === 'scan') {
          if (request.input.force !== undefined && typeof request.input.force !== 'boolean') reject('存储空间请求无效。')
          return storage.scan({ force: request.input.force === true })
            .then(report => ({ requestId, ok: true, data: { scanning: false, report } }))
            .catch(error => error?.cancelled
              ? { requestId, ok: true, data: { cancelled: true, ...storage.status() } }
              : { requestId, ok: false, error: error?.message || '计算磁盘占用失败。' })
        }
        return storage.clearCache()
          .then(result => ({ requestId, ok: true, data: result }))
          .catch(error => ({ requestId, ok: false, error: error?.message || '清理缓存失败。' }))
      }
      if (request.type === 'memories') {
        if (request.input.action !== 'status' && !memoriesEnabled()) reject('记忆插件未启用。')
        if (request.input.action === 'reset' && request.nativeConfirmedReset !== true) reject('重置记忆需要原生确认。')
        const data = memories.handle(request.input)
        const finish = value => ({ requestId, ok: true, data: value,
          ...(!['status', 'list'].includes(request.input.action) && { state: snapshot() }) })
        return data instanceof Promise ? data.then(finish, error => ({ requestId, ok: false,
          error: error instanceof WorkError ? error.message : '无法访问本机工作记录。' })) : finish(data)
      }
      if (request.type === 'providerSettings') {
        if (!settings) reject('提供方设置不可用。')
        if (request.input.action === 'usage') {
          if (!runner.usage) reject('用量插件未启用。')
          if (request.input.mode === 'preferences') {
            const { value } = request.input
            if (value != null) {
              const { metric, days, hidden, prices } = value
              if (!['cost','tokens','limits'].includes(metric) || !limits.usage.periods.includes(days) ||
                  !Array.isArray(hidden) || !hidden.every(providerId) || !validPrices(prices, limits.maxModelNameChars)) reject('用量设置无效。')
              db.prepare('INSERT OR REPLACE INTO usagePreferences VALUES(1,?)').run(JSON.stringify({ metric, days, hidden, prices }))
            }
            return { requestId, ok: true, data: JSON.parse(db.prepare('SELECT value FROM usagePreferences WHERE id=1').get()?.value || 'null') }
          }
          const enabled = () => settings.handle({ action: 'read' }).filter(c => c.enabled || Object.values(c.overrides).includes(true))
          const rows = enabled()
          return runner.usage(request.input, rows).then(data => {
            const active = enabled()
            if (rows.some(c => c.plugin && c.usageAccess && !active.some(v => v.id === c.id && v.plugin && v.usageAccess && v.generation === c.generation))) reject('提供方设置已变更，请刷新。')
            if (size(data) > limits.maxResponseBytes - limits.maxRequestBytes) reject('用量明细过多，请选择较短的时间范围。')
            return { requestId, ok: true, data }
          }).catch(error => ({ requestId, ok: false, error: error instanceof WorkError ? error.message : '读取用量失败，请刷新后重试。' }))
        }
        if (request.input.action === 'textGenerators' && generators) {
          return generators.handle(request.input).then(data => {
            if (['select','remove','connect'].includes(request.input.op)) refreshMemoryModel()
            return { requestId, ok: true, data }
          })
            .catch(error => ({ requestId, ok: false, error: modelMessage(error, translate, 'connect') }))
        }
        const data = settings.handle(request.input)
        if (['delete','save','reset','login','logout'].includes(request.input.action)) refreshMemoryModel()
        const update = request.input.action !== 'read'
        if (update) push()
        // A large collection of settings travels separately from the scheduled
        // snapshot so a successful save cannot overflow the native pipe.
        const response = { requestId, ok: true, data }
        if (update && size(response) < limits.maxRequestBytes) response.state = snapshot()
        return response
      }
      if (request.type === 'threadDetails') {
        if (!panel) reject('会话详情插件未启用。')
        return panel.handle(request).then(data => {
          if (size(data) > limits.maxResponseBytes - limits.maxRequestBytes) reject('内容过大，请缩小范围后重试。')
          return { requestId, ok: true, data }
        }).catch(error => ({ requestId, ok: false, error: error instanceof WorkError ? error.message : '项目操作失败，请检查目录、工具和登录状态。' }))
      }
      if (request.type === 'listWorktrees' || request.type === 'cleanWorktrees') {
        if (detailsEnabled && !detailsEnabled()) reject('会话详情与项目操作插件未启用。')
        const listing = request.type === 'listWorktrees'
        const operation = listing ? workspaces.manager.list() : workspaces.manager.clean(request.worktreeIds)
        return operation.then(result => ({ requestId, ok: true, ...result, ...(!listing && { state: snapshot() }) }))
          .catch(error => ({ requestId, ok: false, error: error instanceof WorkError ? error.message : '工作树操作失败，请刷新后重试。' }))
      }
      if (request.type === 'loadRefs') {
        if (detailsEnabled && !detailsEnabled()) reject('会话详情与项目操作插件未启用。')
        return workspaces.refs(request.projectId).then(({ git }) => ({ requestId, ok: true, git }))
          .catch(error => ({ requestId, ok: false, error: error instanceof WorkError ? error.message : '无法读取 Git 分支。' }))
      }
      if (request.type === 'setWorkspace' || request.type === 'switchBranch' || request.deleteWorktree === true) {
        if (detailsEnabled && !detailsEnabled()) reject('会话详情与项目操作插件未启用。')
        turns.assertIdle([request.threadId])
        runner.release?.(request.threadId)
        const removingThread = request.type === 'deleteThread'
        return workspaces.update(request)
          .then(result => {
            if (removingThread) {
              evictEntry(request.threadId)
              panel?.removed([request.threadId])
              memories.cleanupDetached()
            }
            return { requestId, ok: true, ...result, state: snapshot() }
          })
          .catch(error => {
            return { requestId, ok: false, error: error instanceof WorkError ? error.message : '无法更新工作区，请核对 Git 状态。' }
          })
      }
      if (request.type === 'agentThread') return readAgent(request).catch(() => ({ requestId, ok: false }))
      if (request.type === 'callMonitor') {
        const steps = db.prepare(`SELECT m.turnId,m.title,m.status,s.kind,s.durationMs,
          CASE WHEN s.kind IN ('tool','mcp','read','command') THEN s.summary END AS summary
          FROM stepInfo s JOIN message m ON m.id=s.messageId
          WHERE m.status IN ('completed','failed','cancelled','unknown')`)
        const drafts = db.prepare(`SELECT turnId,text FROM message WHERE role='user' AND instr(text,?)>0`)
        const context = monitorContext(db.prepare('SELECT * FROM turnContext').iterate(), memories.projectContextMetrics())
        const data = { ...monitorCalls(steps.iterate(), drafts.iterate('"skill"')), context }
        if (size(data) > limits.maxResponseBytes - limits.maxRequestBytes) reject('监控记录过多。')
        return { requestId, ok: true, data }
      }
      if (request.type === 'stepOutput') {
        const active = turns.background(request.threadId).background?.some(item => item.id === request.messageId)
        const row = db.prepare(`SELECT m.text,m.status,s.kind,s.detailZstd FROM visibleMessage m JOIN turn t ON t.id=m.turnId
          LEFT JOIN stepInfo s ON s.messageId=m.id WHERE m.viewId=? AND m.id=? AND m.role='step'
          AND (m.status!='running' OR ?) AND NOT coalesce((${legacyAgent}),0)`).get(request.threadId, request.messageId, active ? 1 : 0)
        if (!row) reject('未找到对应的步骤记录。')
        try { return { requestId, ok: true, text: decodeStepBody(row, limits) } }
        catch { reject('步骤内容已损坏，无法读取。') }
      }
      if (request.type === 'historyIndex') {
        return { requestId, ok: true, ...historyIndex(request.threadId, request.before) }
      }
      if (request.type === 'history') {
        return { requestId, ok: true, threadId: request.threadId, ...history(request.threadId, request.before, limits.historyBytes) }
      }
      if (request.type === 'snapshot' || request.type === 'refreshModels' || request.type === 'loadModels') {
        if (request.type === 'snapshot') agyRecovery.recoverAll({ notify: false })
        if (request.type !== 'loadModels') runner.retryHealth?.()
        if (request.type !== 'snapshot') runner.refreshModels?.(() => push(), request.type === 'loadModels')
        return { requestId, ok: true, state: snapshot() }
      }
      let after
      const result = transaction(() => {
        const { afterCommit, ...ids } = mutate(request)
        after = afterCommit
        const state = snapshot()
        // Reserve space for future live requests. A large saved draft cannot break an approval.
        if (['saveDraft', 'saveSessionDraft', 'createThread', 'forkThread', 'correctMessage', 'renameThread', 'openProject', 'openScratch', 'followUp', 'manageFollowUp', 'issues', 'spells'].includes(request.type)) {
          const base = state.threads.map(({ messages, approvals, ...thread }) => thread)
          if (size([base, state.projects, state.issues, state.spells]) > limits.maxResponseBytes - limits.maxApprovalBytes - limits.maxRequestBytes) {
            reject('工作记录空间不足，请清理不需要的草稿。')
          }
        }
        return { requestId, ok: true, ...ids, state }
      })
      after?.()
      return result
    } catch (error) {
      return {
        requestId, ok: false,
        error: error instanceof WorkError ? modelMessage(error, translate) : '无法访问本机工作记录。',
        ...(error instanceof WorkError && error.code === 'STALE_DRAFT' && { code: 'STALE_DRAFT' }),
      }
    }
  }
  const retention = startSettledRetention({
    db, transaction, active: () => !closing && !broken,
    remove(threadId, projectId) {
      workspaces.assertRetentionSafe(projectId, threadId)
      if (panel?.hasRunningJobs?.(threadId)) reject('此会话仍有脚本在运行。')
      removeRecords({ type: 'deleteThread', projectId, threadId })
    },
    onRemoved(ids) { afterRemoval(ids); push() },
  })
  return {
    handle,
    handleScheduledWork: scheduledWork({ db, transaction, available, turns, push, targets: companion.targets,
      enabled: scheduleEnabled, closing: () => closing || broken }),
    handleCompanion: companion.handle,
    handleReportRead: companion.handleReportRead,
    subscribe(callback) { publish = callback },
    async close() {
      if (closing) return
      closing = true
      companion.clearRefs()
      companion.clearReports()
      retention.close()
      clearTimeout(timer)
      // Cancel discovery and ongoing turns together within the native quit timeout.
      const stopping = turns.shutdown()
      const closingMemories = memories.close()
      generators?.close()
      const closingPanel = panel?.close()
      try { await runner.close?.() }
      finally {
        await Promise.allSettled([stopping, closingMemories, closingPanel, workspaces.close(), storage?.close()])
        database.close()
      }
    },
  }
}
