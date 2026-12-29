import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createDesktopAbsHost } from '../abs-host.js'
import { createAbsActivityRepository } from '../../shared/storage/abs/sqlite.js'
import { createAbsService } from '../../../core/modules/abs/service.js'
import { sanitizeAbsConfig } from '../../../core/modules/abs/config.js'

const root = await mkdtemp(join(realpathSync(tmpdir()), 'chonkyfish-abs-activity-integration-'))
const at = Date.parse('2026-11-18T10:00:00.000Z')
const events = new EventEmitter()
const audit = [], messages = []
const host = createDesktopAbsHost({
  chat: {
    sessionId: 'fish',
    tools: { has: name => name === 'web_search' },
    on(name, listener) {
      events.on(name, listener)
      return () => events.off(name, listener)
    },
    async deliver(sessionId, text, { source }) {
      messages.push({ sessionId, text, source })
      const turn = messages.length
      events.emit('turn/start', { sessionId, source })
      // Three turns: verified search, failure before tools, interruption with a pending call.
      if (turn !== 2) {
        const call = { id: 'search-' + turn, name: 'web_search', arguments: '{}' }
        events.emit('tool/call', call)
        if (turn === 1) events.emit('tool/result', call, JSON.stringify({ sources: [{ url: 'https://example.org', title: 'Example' }] }))
      }
      const error = turn === 1 ? null : { code: 'TRANSPORT', message: 'sensitive provider detail' }
      events.emit('turn/end', { error })
      return { ok: true, sessionId, messageId: source.messageId }
    },
  },
})
let state = null
const stateStore = {
  read: () => state && structuredClone(state),
  async commit(value, records) { state = structuredClone(value); audit.push(...records) },
  records: ({ limit }) => audit.slice(-limit), async close() {},
}
const activityStore = createAbsActivityRepository({ dbPath: join(root, 'activities.db'), DatabaseSync })
const cfg = sanitizeAbsConfig({
  mode: 'active', activationCooldownMinutes: 0, reviewMinRealGapMinutes: 0,
  restHours: { enabled: false, start: '23:00', end: '08:00' },
  drives: { },
  feedback: { explorationGain: 0, ownerMessageGain: 0 },
})
let clock = at
const service = await createAbsService({ store: stateStore, activityStore, host, getConfig: () => cfg, now: () => clock, logger: { warn() {} } })

try {
  const action = { text: '查看待办', intent: 'review_pending', selectionId: 'blocked' }
  assert.equal((await host.surfaceAction({ ...action, intent: 'continue_interest' })).reason, 'invalid-action')
  assert.equal((await host.surfaceAction({ ...action, expectedSessionId: 'other' })).reason, 'session-binding-changed')
  assert.equal((await host.surfaceAction({ ...action, canDeliver: () => 'disabled' })).reason, 'disabled')
  assert.equal(messages.length, 0)
  const observations = []
  host.subscribeObservation(value => observations.push(value))
  const wake = await service.wake('manual')
  assert.equal(wake.delivered, true)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].source.intent, 'review_pending')
  await service.syncClock()
  const result = service.activities({ from: '2026-11-17T16:00:00.000Z', to: '2026-11-18T16:00:00.000Z', limit: 10, offset: 0 })
  assert.equal(result.episodes.length, 1)
  const episode = result.episodes[0]
  assert.equal(episode.reviewStatus, 'accepted')
  assert.equal(episode.claimedStatus, 'claimed')
  assert.equal(episode.inputStatus, 'appended')
  assert.equal(episode.turnStatus, 'completed')
  assert.equal(episode.result, 'verified')
  assert.equal(episode.evidence.length, 1)
  assert.equal(episode.evidence[0].kind, 'web_search')
  assert.equal(episode.evidence[0].status, 'verified')
  assert.equal(episode.evidence[0].resultSeq > episode.evidence[0].seq, true)
  assert.deepEqual(observations, [], 'review evidence is recorded without feeding social satisfaction')
  assert.equal(result.summary.verified, 1)
  assert.ok(episode.actionSelection?.intent, 'action selection is recorded on delivery')
  clock += 121 * 60000
  await service.syncClock()
  const failedWake = await service.wake('manual')
  assert.equal(failedWake.delivered, true)
  await service.syncClock()
  const afterFailure = service.activities({ from: '2026-11-17T16:00:00.000Z', to: '2026-11-18T16:00:00.000Z', limit: 10 })
  const failedEpisode = afterFailure.episodes.find(item => item.reviewId === failedWake.reviewId)
  assert.equal(failedEpisode.attribution, 'self_review')
  assert.equal(failedEpisode.turnStatus, 'failed')
  assert.equal(failedEpisode.turnDiagnostic.phase, 'before_tools')
  assert.equal(failedEpisode.turnDiagnostic.code, 'TRANSPORT')
  assert.equal(failedEpisode.result, 'failed')
  assert.equal(afterFailure.summary.failed, 1)
  assert.doesNotMatch(JSON.stringify(afterFailure), /sensitive provider detail/)
  clock += 121 * 60000
  await service.syncClock()
  const abortedWake = await service.wake('manual')
  assert.equal(abortedWake.delivered, true)
  await service.syncClock()
  const afterAbort = service.activities({ from: '2026-11-17T16:00:00.000Z', to: '2026-11-18T16:00:00.000Z', limit: 10 })
  const abortedEpisode = afterAbort.episodes.find(item => item.reviewId === abortedWake.reviewId)
  assert.equal(abortedEpisode.result, 'unknown', 'an interrupted call has no confirmed effect')
  assert.equal(abortedEpisode.evidence[0].status, 'pending', 'the linked attempt has no result')
  assert.deepEqual(abortedEpisode.turnDiagnostic, { phase: 'during_tools', code: 'TRANSPORT' })
  assert.equal(afterAbort.summary.failed, 1)
  assert.equal(afterAbort.summary.unknown, 1)
  assert.doesNotMatch(JSON.stringify(afterAbort), /sensitive provider detail/)
  console.log('ABS host→service→SQLite: correlated attempts and results persist through action delivery')
} finally {
  await service.close()
  await rm(root, { recursive: true, force: true })
}
assert.equal(events.eventNames().length, 0)
assert.equal((await host.environment()).ownerSession.reason, 'host-closed')
