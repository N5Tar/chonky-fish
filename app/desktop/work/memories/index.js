import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DESKTOP, EPISODES } from '../../../../core/contracts/spec.js'
import { formatResidentMemory } from '../../../../core/modules/memory/algorithms/resident-format.js'
import { clearWorkResidents, createResidentStore, projectResidentId } from '../../../shared/storage/memory/resident.js'
import { episodeClient } from '../../../shared/storage/memory/episode-client.js'
import { episodePaths } from '../../../shared/resources/episodes.js'
import { reject } from '../database.js'
import { residentItemCount } from './algorithms/memory-page.js'
import { memoryWorkspace } from './workspace.js'
import { extraction } from './extraction.js'
import { importHistory } from './history.js'
import { pendingInputs } from './pending-inputs.js'
import { turnAccess } from './turn-access.js'
import { listWorkEpisodes, workSources } from './companion-read.js'

export function createMemories({ db, transaction, directory, textGeneration, enabled, push, backgroundWaiting }) {
  const paths = { home: join(directory, DESKTOP.files.workDirectory) }
  const stores = new Map()
  let closed = false, cleanupFailed = false, residentCleanupFailed = false, cleanup = Promise.resolve()
  const residentCounts = new Map()
  const notify = projectId => {
    if (projectId) residentCounts.delete(projectId)
    if (!closed) push?.()
  }
  const active = () => !closed && enabled() && !!db.prepare('SELECT useMemories FROM settings').get()?.useMemories
  const available = threadId => active() && db.prepare("SELECT projectId FROM thread WHERE id=? AND memoryMode='enabled'").get(threadId)
  const streamOf = threadId => db.prepare('SELECT id FROM episodeStream WHERE threadId=?').get(threadId)?.id
  const inputs = pendingInputs(db)
  const jobs = extraction({ db, transaction, textGeneration, inputs, active, available, backgroundWaiting,
    streamOf, storeFor, residentFor, count, notify })
  const access = turnAccess({
    db, directory, available, streamOf, storeFor, residentFor, notify, inputs, extraction: jobs,
    onChange(store, result) {
      if (!closed) transaction(() => count(store.ownerId, result))
      notify()
    },
  })
  function pause() {
    access.revoke()
    jobs.pause()
  }
  function storeFor(id) {
    if (!stores.has(id)) stores.set(id, episodeClient(paths, id, { work: true }))
    return stores.get(id)
  }
  function residentFor(projectId) {
    return createResidentStore({ paths, work: true }, projectResidentId(projectId), active)
  }
  function projectContextMetrics() {
    const read = active()
    return db.prepare(`SELECT p.id, coalesce(sum(s.count),0) AS episodes FROM project p
      LEFT JOIN thread t ON t.projectId=p.id AND t.memoryMode='enabled'
      LEFT JOIN episodeStream s ON s.threadId=t.id GROUP BY p.id`).all().map(({ id: projectId, episodes }) => {
      const doc = read ? residentFor(projectId).read() : null
      const { chars, budgetChars, truncated, zones } = formatResidentMemory(doc, EPISODES.maxResidentChars)
      const counts = { episodes: { count: enabled() ? episodes : 0 } }
      for (const zone of EPISODES.residentZones) counts[zone] = { count: zones[zone].totalCount, chars: zones[zone].chars }
      return { projectId, residentChars: chars, budgetChars, truncated, zones: counts }
    })
  }
  function residentCount() {
    const read = active()
    let total = 0
    for (const { id } of db.prepare('SELECT id FROM project').all()) {
      if (read && !residentCounts.has(id)) {
        const doc = residentFor(id).read()
        residentCounts.set(id, residentItemCount(doc))
      }
      total += residentCounts.get(id) ?? 0
    }
    return total
  }
  function count(id, result) {
    if (!closed) db.prepare('UPDATE episodeStream SET count=? WHERE id=? AND threadId IS NOT NULL').run(result.records.length, id)
  }

  // Deleting a thread sets its foreign key to NULL. Disabling or resetting
  // memory does the same explicitly, so startup can resume an interrupted cleanup.
  function cleanupDetached() {
    const ids = db.prepare('SELECT id FROM episodeStream WHERE threadId IS NULL').all().map(row => row.id)
    if (!ids.length) return cleanup
    const settling = [access.idle()]
    for (const id of ids) {
      access.revoke(id)
      settling.push(jobs.detach(id))
    }
    cleanup = cleanup.then(async () => {
      await Promise.allSettled(settling)
      let failed = false
      for (const id of ids) {
        if (!db.prepare('SELECT 1 FROM episodeStream WHERE id=? AND threadId IS NULL').get(id)) continue
        try {
          if (existsSync(episodePaths({ paths, work: true }, id).root)) await storeFor(id).clear()
          stores.delete(id)
          db.prepare('DELETE FROM episodeStream WHERE id=? AND threadId IS NULL').run(id)
        } catch { failed = true } // Leave this stream detached for retry, continue with the rest.
      }
      return failed
    }).catch(() => true).then(failed => {
      if (cleanupFailed === failed) return
      cleanupFailed = failed
      notify()
    })
    return cleanup
  }
  if (enabled()) {
    cleanupDetached()
    jobs.restore()
  }

  function setThreadMode(threadId, mode) {
    if (!['enabled', 'disabled'].includes(mode)) reject('会话记忆模式无效。')
    const thread = db.prepare('SELECT memoryMode FROM thread WHERE id=?').get(threadId)
    if (!thread) reject('会话已不存在。')
    if (thread.memoryMode === mode) return {}
    db.prepare('UPDATE thread SET memoryMode=? WHERE id=?').run(mode, threadId)
    if (mode === 'disabled') {
      db.prepare('UPDATE thread SET memoryHistoryThrough=NULL WHERE id=?').run(threadId)
      db.prepare('UPDATE episodeStream SET threadId=NULL WHERE threadId=?').run(threadId)
      return { afterCommit: cleanupDetached }
    }
    return {}
  }
  function status() {
    const pendingCount = enabled() ? inputs.pendingCount() : 0
    const failureReason = pendingCount ? jobs.failureReason : ''
    const historyCount = enabled() ? db.prepare(`SELECT count(*) n FROM thread
      WHERE memoryMode='enabled' AND memoryHistoryThrough IS NOT NULL`).get().n : 0
    return { enabled: enabled(), useMemories: active(), hasPending: !!pendingCount, pendingCount, historyCount,
      running: jobs.running, failureReason, lastError: cleanupFailed || residentCleanupFailed ? 'cleanup' : failureReason ? 'extraction' : '',
      count: enabled() ? residentCount() + db.prepare('SELECT coalesce(sum(count),0) n FROM episodeStream WHERE threadId IS NOT NULL').get().n : 0 }
  }
  function handle(input) {
    if (input.action === 'status' && Object.keys(input).length === 1) return status()
    if (closed || !enabled()) reject('工作台记忆未启用。')
    if (input.action === 'list') {
      const offset = Object.hasOwn(input, 'offset') ? input.offset : 0
      if (!Number.isSafeInteger(offset) || offset < 0 || Object.keys(input).some(key => key !== 'action' && key !== 'offset')) {
        reject('记忆设置无效。')
      }
      if (!active()) reject('工作台记忆已暂停。')
      return listWorkEpisodes(directory, offset).then(({ items, nextOffset, owners }) => {
        // Permission or stream ownership can change while the worker is reading files.
        if (!active()) reject('工作台记忆已暂停。')
        const current = new Set(workSources(db).map(row => row.id))
        for (const id of owners) if (!current.has(id)) reject('记忆已变更，请重新查看。')
        return { items, nextOffset }
      })
    }
    if (input.action === 'importHistory' && Object.keys(input).length === 1) {
      if (!active() || !textGeneration?.runPrompt) reject('请先启用工作台记忆和文本生成。')
      const requests = transaction(() => importHistory(db, inputs))
      jobs.importHistory(requests)
      return status()
    }
    if (input.action === 'setSettings' && Object.keys(input).length === 2 && typeof input.useMemories === 'boolean') {
      const wasActive = active()
      transaction(() => db.prepare('UPDATE settings SET useMemories=?').run(Number(input.useMemories)))
      if (!input.useMemories) pause()
      else if (!wasActive) jobs.restore()
      return status()
    }
    if (input.action === 'reset' && Object.keys(input).length === 1) {
      transaction(() => {
        db.exec('UPDATE thread SET memoryHistoryThrough=NULL WHERE memoryHistoryThrough IS NOT NULL')
        db.exec('UPDATE episodeStream SET threadId=NULL')
      })
      pause()
      residentCounts.clear()
      try {
        clearWorkResidents(paths)
        residentCleanupFailed = false
      } catch { residentCleanupFailed = true }
      return cleanupDetached().then(status)
    }
    reject('记忆设置无效。')
  }

  // Role-specific instructions are user-managed settings, independent of chat extraction.
  let handbooks
  function handbook(roleId) {
    if (closed || !enabled()) reject('工作台记忆未启用。')
    if (!db.prepare('SELECT 1 FROM agentRole WHERE id=?').get(roleId)) reject('角色已不存在。')
    return handbooks ??= memoryWorkspace(directory)
  }
  async function idle() {
    await Promise.allSettled([access.idle(), jobs.idle(), cleanup])
  }
  return {
    beginTurn: access.beginTurn, onCompaction: access.onCompaction, onModelChanged: jobs.modelChanged,
    onTurnStart: jobs.interrupt,
    onTurnSettled: jobs.schedule,
    discardTurn(turnId) { inputs.discardTurn(turnId) },
    handle, status, projectContextMetrics, cleanupDetached, setThreadMode, idle,
    readRoleHandbook(roleId, projectId) { return handbook(roleId).readRoleHandbook(roleId, projectId) },
    rememberRolePreference(input) { return handbook(input.roleId).rememberRolePreference(input) },
    removeRoleHandbook(roleId) {
      return (handbooks ?? memoryWorkspace(directory, { create: false }))?.removeRoleHandbook(roleId) ?? false
    },
    async close() {
      closed = true
      pause()
      await idle()
    },
  }
}
