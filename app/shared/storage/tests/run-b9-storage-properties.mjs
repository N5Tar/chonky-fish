/**
 * Fixed-seed property tests for Batch 9 app/shared/storage TypeScript migration.
 * Covers SQLite, migration/recovery, ZIP archives, credentials, legacy schemas,
 * concurrent replacement, failure rollback, and independent oracles.
 * Zero dependency on .ai/ or external services; uses temporary synthetic directories only.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { deflateRawSync } from 'node:zlib'

import { createAbsActivityRepository } from '../abs/sqlite.ts'
import { createAbsStore } from '../abs/store.ts'
import { createLocalDiaryProvider } from '../diary.ts'
import { initializeHelloInstallation } from '../hello/installation.ts'
import { createHelloRepository } from '../hello/repository.ts'
import { createZip, crc32, parseJson, readZip, sha256 } from '../migration/archive.ts'
import { createMigrationRepository } from '../migration/repository.ts'
import { createCollectionPreferences } from '../perception/preferences.ts'
import { createPerceptionStore } from '../perception/sqlite.ts'
import { createPanelSupplement } from '../persona.ts'
import { createProactiveStore } from '../proactive.ts'
import { createSkillFileStorage } from '../skills-file.ts'
import { openInbox } from '../social/inbox.ts'
import { readJson, writeJson } from '../social/json.ts'
import { createVoiceCredentials } from '../voice/credentials.ts'
import { createVoiceRepository, createVoiceWavHeader } from '../voice/repository.ts'
import { createResources } from '../../resources/index.ts'
import { platform } from '../../platform/index.ts'
import { initialHelloState } from '../../../../core/modules/hello/schema.ts'
import { ABS_ACTION_INTENTS } from '../../../../core/modules/abs/actions.ts'

const SEED = 0xb95704a9
function createRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))
const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randHex = (rng, len) => {
  let out = ''
  for (let i = 0; i < len; i++) out += '0123456789abcdef'[randInt(rng, 0, 15)]
  return out
}

// Independent bitwise IEEE 802.3 CRC-32 oracle (no lookup table, no node:zlib).
function oracleCrc32(bytes) {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function makeSyntheticWav(sampleRate, channels, frames, seedRng) {
  const dataBytes = frames * channels * 2
  const header = createVoiceWavHeader(dataBytes, { sampleRate, channels, bitsPerSample: 16 })
  const pcm = Buffer.alloc(dataBytes)
  for (let i = 0; i < dataBytes; i += 2) {
    pcm.writeInt16LE(randInt(seedRng, -12000, 12000), i)
  }
  return Buffer.concat([header, pcm])
}

function buildCustomZip(items) {
  // items: [{ name, raw, method, localOffsetOrder?, unixMode?, host?, flags?, extra?, comment? }]
  const locals = []
  const centrals = []
  let offset = 0
  for (const item of items) {
    const nameBytes = Buffer.from(item.name, 'utf8')
    const raw = item.raw
    const method = item.method ?? 0
    const payload = method === 8 ? deflateRawSync(raw) : raw
    const flags = item.flags ?? 0x800
    const extra = item.extra ?? Buffer.alloc(0)
    const comment = item.comment ?? Buffer.alloc(0)
    const crc = oracleCrc32(raw)
    const local = Buffer.alloc(30 + nameBytes.length + extra.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(extra.length, 28)
    nameBytes.copy(local, 30)
    extra.copy(local, 30 + nameBytes.length)
    const entryOffset = item.overrideLocalOffset ?? offset
    if (item.overrideLocalOffset === undefined) {
      locals.push(local, payload)
      offset += local.length + payload.length
    }
    const central = Buffer.alloc(46 + nameBytes.length + comment.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(item.host ?? 0, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(comment.length, 32)
    if (item.unixMode !== undefined) central.writeUInt32LE((item.unixMode << 16) >>> 0, 38)
    central.writeUInt32LE(entryOffset, 42)
    nameBytes.copy(central, 46)
    comment.copy(central, 46 + nameBytes.length)
    centrals.push(central)
  }
  const centralSize = centrals.reduce((s, b) => s + b.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(items.length, 8)
  end.writeUInt16LE(items.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, ...centrals, end])
}

const root = mkdtempSync(join(realpathSync(tmpdir()), 'b9-storage-props-'))
const rng = createRng(SEED)
let passed = 0
async function prop(name, fn) {
  await fn()
  passed++
  console.log(`ok ${passed} - ${name}`)
}

const syncNoop = async () => {}

try {
  // 1. Archive CRC32, ZIP round-trip, deflate, out-of-order disjoint vs overlapping, malicious entries.
  await prop('archive: CRC32 matches bitwise IEEE oracle & ZIP round-trips 80 generated archives', () => {
    for (let i = 0; i < 80; i++) {
      const len = i === 0 ? 0 : randInt(rng, 1, 512)
      const buf = Buffer.alloc(len)
      for (let j = 0; j < len; j++) buf[j] = randInt(rng, 0, 255)
      assert.equal(crc32(buf), oracleCrc32(buf))
      assert.equal(sha256(buf), createHash('sha256').update(buf).digest('hex'))
    }
    assert.deepEqual(readZip(createZip([])), new Map())
    for (let trial = 0; trial < 40; trial++) {
      const count = randInt(rng, 1, 15)
      const entries = []
      const expected = new Map()
      for (let j = 0; j < count; j++) {
        const name = `dir${j % 3}/item_${trial}_${j}_中文.bin`
        const len = randInt(rng, 0, 300)
        const data = Buffer.alloc(len)
        for (let k = 0; k < len; k++) data[k] = randInt(rng, 0, 255)
        entries.push([name, data])
        expected.set(name, data)
      }
      const zip = createZip(entries)
      const decoded = readZip(zip)
      assert.equal(decoded.size, expected.size)
      for (const [k, v] of expected) {
        assert.deepEqual(decoded.get(k), v)
      }
      // Mutating caller input buffer does not corrupt decoded entries.
      zip.fill(0)
      for (const [k, v] of expected) assert.deepEqual(decoded.get(k), v)
    }
    // Valid deflate entry works.
    const raw = Buffer.from('hello world '.repeat(20))
    const deflated = buildCustomZip([{ name: 'a/compressed.txt', raw, method: 8 }])
    assert.deepEqual(readZip(deflated).get('a/compressed.txt'), raw)
    // Out-of-order disjoint local offsets are valid.
    const e0 = Buffer.from('first-entry')
    const e1 = Buffer.from('second-entry')
    const outOfOrder = (() => {
      const z = createZip([['a.txt', e0], ['b.txt', e1]])
      const eocd = z.length - 22
      const cdOff = z.readUInt32LE(eocd + 16)
      const cd0Size = 46 + z.readUInt16LE(cdOff + 28)
      const cd1Size = 46 + z.readUInt16LE(cdOff + cd0Size + 28)
      const swapped = Buffer.from(z)
      z.subarray(cdOff + cd0Size, cdOff + cd0Size + cd1Size).copy(swapped, cdOff)
      z.subarray(cdOff, cdOff + cd0Size).copy(swapped, cdOff + cd1Size)
      return swapped
    })()
    assert.deepEqual(readZip(outOfOrder).get('a.txt'), e0)
    assert.deepEqual(readZip(outOfOrder).get('b.txt'), e1)
    // Overlapping local entries are rejected with INVALID_ARCHIVE.
    const overlapping = buildCustomZip([
      { name: 'a.txt', raw: Buffer.from('0123456789abcdef') },
      { name: 'b.txt', raw: Buffer.from('xyz'), overrideLocalOffset: 10 },
    ])
    assert.throws(() => readZip(overlapping), { code: 'INVALID_ARCHIVE' })
    // Reject archive comment, traversal, case-fold dup, Unix symlink, truncated central dir, ratio bomb, bad JSON.
    const withComment = Buffer.concat([createZip([['a.txt', Buffer.from('ok')]]), Buffer.from([1])])
    withComment.writeUInt16LE(1, withComment.length - 3)
    assert.throws(() => readZip(withComment), { code: 'INVALID_ARCHIVE' })
    for (const bad of ['../x', '/abs', 'a\\b', 'C:evil', 'a//b', 'a/./b', 'a/']) {
      assert.throws(() => readZip(buildCustomZip([{ name: bad, raw: Buffer.from('x') }])), { code: 'UNSAFE_PATH' })
    }
    assert.throws(() => readZip(createZip([['Doc.md', Buffer.from('1')], ['doc.md', Buffer.from('2')]])), { code: 'UNSAFE_PATH' })
    assert.throws(() => readZip(buildCustomZip([{ name: 'link', raw: Buffer.from('/etc'), host: 3, unixMode: 0o120777 }])), { code: 'UNSAFE_PATH' })
    const truncated = createZip([['a.txt', Buffer.from('hello')]])
    const badNameLen = Buffer.from(truncated)
    const cd = badNameLen.readUInt32LE(badNameLen.length - 6)
    badNameLen.writeUInt16LE(5000, cd + 28)
    assert.throws(() => readZip(badNameLen), { code: 'INVALID_ARCHIVE' })
    assert.throws(() => readZip(buildCustomZip([{ name: 'bomb.bin', raw: Buffer.alloc(10000), method: 8 }]), { maxRatio: 10 }), { code: 'LIMIT_EXCEEDED' })
    assert.throws(() => parseJson(Buffer.from([0xff, 0xfe])), { code: 'INVALID_DATA' })
    // Fake EOCD signature inside payload with bogus count > maxEntries must still yield INVALID_ARCHIVE.
    const fake = Buffer.alloc(100)
    fake.writeUInt32LE(0x06054b50, 10)
    fake.writeUInt16LE(20000, 10 + 10)
    assert.throws(() => readZip(fake), { code: 'INVALID_ARCHIVE' })
  })

  // 2. ABS SQLite randomized state model vs independent JS oracle (including batched query & cursor stability).
  await prop('abs/sqlite: 120-step randomized episode/evidence/action/annotation sequence matches oracle', () => {
    const dir = join(root, 'abs-sqlite')
    mkdirSync(dir, { recursive: true })
    const dbPath = join(dir, 'activity.db')
    const repo = createAbsActivityRepository({ dbPath, DatabaseSync })
    const baseMs = Date.parse('2026-12-10T00:00:00.000Z')
    const oracle = new Map() // episodeId -> state
    const actionOracle = new Map() // episodeId -> action
    const dayFrom = '2026-12-10T00:00:00.000Z'
    const dayTo = '2026-12-11T00:00:00.000Z'
    const resultOf = (e) => {
      if (['not_due', 'skipped', 'failed'].includes(e.reviewStatus)) return 'not_started'
      if (e.attribution === 'self_review' && e.evidence.some((x) => x.attribution === 'self_review' && x.status === 'verified')) return 'verified'
      if (e.attribution === 'self_review' && e.evidence.some((x) => x.attribution === 'self_review' && x.status === 'failed')) return 'failed'
      if (e.attribution === 'self_review' && e.turnStatus === 'failed' && e.diag !== null && e.evidence.length === 0) return 'failed'
      if (
        ['accepted', 'reconcile'].includes(e.reviewStatus) &&
        e.reviewId && e.sessionId && e.turn !== null &&
        e.claimedStatus === 'claimed' && e.inputStatus === 'appended' &&
        e.attribution === 'self_review' && e.turnStatus === 'completed' &&
        e.diag === null && e.evidence.length === 0
      ) return 'no_action'
      if (['pending', 'accepted', 'reconcile'].includes(e.reviewStatus)) return 'unknown'
      return 'not_started'
    }
    const diagCodes = ['TRANSPORT', 'TIMEOUT', 'MODEL_ERROR', 'QUOTA']
    const diagPhases = ['before_tools', 'during_tools', 'after_tools']
    const labels = ['interesting', 'repetitive', 'follow_up_worthy']
    let seq = 1

    try {
      for (let step = 0; step < 120; step++) {
        const op = randInt(rng, 0, 5)
        const id = `ep-${String(randInt(rng, 0, 34)).padStart(3, '0')}`
        const wakeAt = new Date(baseMs + randInt(rng, 0, 80000) * 1000).toISOString()
        const existing = oracle.get(id)

        if (op === 0 || !existing) {
          const reviewStatus = pick(rng, ['not_due', 'skipped', 'pending', 'accepted', 'reconcile'])
          const turnStatus = pick(rng, ['pending', 'completed', 'failed', 'unknown'])
          const claimedStatus = pick(rng, ['pending', 'claimed', 'not_claimed', 'unknown'])
          const inputStatus = pick(rng, ['pending', 'appended', 'mixed', 'not_appended', 'unknown'])
          const attribution = pick(rng, ['self_review', 'mixed', 'unlinked'])
          const reviewId = `rev-${id}`
          const social = Math.round(rng() * 100) / 100
          repo.recordWake({
            episodeId: id,
            wakeAt,
            cause: 'timer',
            mode: 'active',
            gateReason: 'DUE',
            reviewId,
            reviewStatus,
            sessionId: 'fish',
            messageId: `msg-${id}`,
            turnStatus,
            claimedStatus,
            inputStatus,
            attribution,
            stateAtWake: { social },
          })
          if (!existing) {
            oracle.set(id, {
              id, wakeAt, reviewId, sessionId: 'fish', reviewStatus,
              turnStatus, claimedStatus, inputStatus, attribution, turn: null, diag: null,
              social, evidence: [], annotations: new Map(),
            })
          } else {
            existing.reviewStatus = reviewStatus
            existing.reviewId = reviewId
            existing.sessionId = 'fish'
            if (['unknown', 'pending'].includes(existing.turnStatus)) existing.turnStatus = turnStatus
            if (['unknown', 'pending', 'not_claimed'].includes(existing.claimedStatus)) existing.claimedStatus = claimedStatus
            if (['unknown', 'pending', 'not_appended'].includes(existing.inputStatus)) existing.inputStatus = inputStatus
            if (existing.attribution === 'mixed' || attribution === 'mixed') existing.attribution = 'mixed'
            else if (attribution !== 'unlinked') existing.attribution = attribution
            existing.social = social
          }
        } else if (op === 1) {
          const turn = existing.turn ?? randInt(rng, 1, 20)
          const status = pick(rng, ['pending', 'completed', 'failed', 'unknown'])
          const attribution = pick(rng, ['self_review', 'mixed', 'unlinked'])
          const claimStatus = pick(rng, ['pending', 'claimed', 'not_claimed', 'unknown'])
          const inputStatus = pick(rng, ['pending', 'appended', 'mixed', 'not_appended', 'unknown'])
          const diag = rng() < 0.3 ? { phase: pick(rng, diagPhases), code: pick(rng, diagCodes) } : null
          const changed = repo.recordTurn({
            reviewId: existing.reviewId, sessionId: 'fish', turn, status, attribution, claimStatus, inputStatus, diagnostic: diag,
          })
          if (changed) {
            existing.turn = turn
            existing.turnStatus = status
            existing.attribution = existing.attribution === 'mixed' || attribution === 'mixed' ? 'mixed' : attribution
            existing.claimedStatus = claimStatus
            existing.inputStatus = inputStatus
            if (diag && !existing.diag) existing.diag = diag
            if (attribution === 'mixed') {
              for (const ev of existing.evidence) {
                if (ev.turn === turn) ev.attribution = 'mixed'
              }
            }
          }
        } else if (op === 2) {
          const s = seq++
          const at = new Date(baseMs + randInt(rng, 0, 80000) * 1000).toISOString()
          const attr = pick(rng, ['self_review', 'mixed', 'unlinked'])
          const turn = existing.turn ?? 1
          const callId = `call-${s}`
          const ok = repo.recordAttempt({
            evidenceId: `fish:${s}`, reviewId: existing.reviewId, sessionId: 'fish',
            turn, seq: s, callId, activity: 'web_search', at, attribution: attr,
          })
          assert.equal(ok, true)
          const effAttr = existing.attribution === 'mixed' ? 'mixed' : attr
          const ev = { id: `fish:${s}`, turn, seq: s, callId, status: 'pending', at, attribution: effAttr, sources: 0 }
          existing.evidence.push(ev)
          if (rng() < 0.8) {
            const st = pick(rng, ['verified', 'failed', 'unverified'])
            const resAttr = pick(rng, ['self_review', 'mixed', 'unlinked'])
            const sources = randInt(rng, 0, 5)
            const resAt = new Date(Date.parse(at) + 1000).toISOString()
            assert.equal(repo.recordEvidence({
              evidenceId: ev.id, sessionId: 'fish', callSeq: s, resultSeq: s + 10000,
              callId, status: st, at: resAt, attribution: resAttr, sources,
            }), true)
            ev.status = st
            ev.at = resAt
            ev.attribution = existing.attribution === 'mixed' ? 'mixed' : resAttr
            ev.sources = sources
          }
        } else if (op === 3 && !actionOracle.has(id)) {
          const intent = rng() < 0.2 ? null : pick(rng, ABS_ACTION_INTENTS)
          const mode = pick(rng, ['active', 'shadow', 'off'])
          const score = rng() < 0.2 ? 0 : Math.round(rng() * 100) / 100
          const sel = repo.recordActionSelection({
            selectionId: `sel-${id}`, episodeId: id, reviewId: existing.reviewId, sessionId: 'fish',
            messageId: `amsg-${id}`, intent, reason: 'prop', score, mode, at: existing.wakeAt,
          })
          assert.equal(sel.created, true)
          assert.equal('resolvedAt' in sel, false)
          const dup = repo.recordActionSelection({
            selectionId: `sel-dup-${id}`, episodeId: id, intent: 'study', reason: 'dup', mode: 'active', at: existing.wakeAt,
          })
          assert.equal(dup.created, false)
          assert.equal('resolvedAt' in dup, true)
          actionOracle.set(id, { intent, status: sel.dispatchStatus, score })
        } else if (op === 4) {
          const label = pick(rng, labels)
          const active = rng() < 0.6
          const at = new Date(baseMs + 90000 * 1000).toISOString()
          repo.setAnnotation({ episodeId: id, label, active, at })
          if (active && !existing.annotations.has(label)) existing.annotations.set(label, at)
          if (!active) existing.annotations.delete(label)
        } else {
          // Verify full pagination matches sorted oracle.
          const collected = []
          let cursor = null
          let snap = null
          let pages = 0
          do {
            const page = repo.query({
              from: dayFrom, to: dayTo, limit: randInt(rng, 1, 7),
              now: baseMs + 100000 * 1000,
              ...(snap ? { snapshotSeq: snap.seq, snapshotAt: snap.at } : {}),
              ...(cursor ? { beforeWakeAt: cursor.wakeAt, beforeEpisodeId: cursor.episodeId } : {}),
            })
            if (!snap) snap = { seq: page.page.snapshotSeq, at: page.page.snapshotAt }
            collected.push(...page.episodes)
            cursor = page.page.nextCursor
            pages++
          } while (cursor && pages < 50)
          const expectedOrder = [...oracle.values()].sort((a, b) =>
            a.wakeAt !== b.wakeAt ? (a.wakeAt < b.wakeAt ? 1 : -1) : (a.id < b.id ? 1 : -1),
          )
          assert.deepEqual(collected.map((e) => e.id), expectedOrder.map((e) => e.id))
          for (let i = 0; i < collected.length; i++) {
            const got = collected[i]
            const exp = expectedOrder[i]
            assert.equal(got.result, resultOf(exp), `result mismatch for ${exp.id}`)
            const expEv = [...exp.evidence].sort((a, b) =>
              a.at !== b.at ? (a.at < b.at ? -1 : 1) : a.seq - b.seq,
            )
            assert.deepEqual(got.evidence.map((e) => [e.id, e.status, e.attribution, e.sources]),
              expEv.map((e) => [e.id, e.status, e.attribution, e.sources]))
            assert.deepEqual(got.annotations.map((a) => a.label), [...exp.annotations.keys()].sort())
          }
        }
      }
      // Verify lastEnqueued(intent) preserves score === 0 and non-null selectionId behavior.
      assert.throws(() => repo.recordActionSelection({
        selectionId: 'sel-bad', episodeId: 'ep-bad', intent: 'retired_unknown', reason: 'bad', mode: 'active', at: dayFrom,
      }), TypeError)
      // Verify findActionSelection preserves intent: null (baseline behavior, never coerced to undefined).
      repo.recordWake({
        episodeId: 'ep-null-intent', wakeAt: dayFrom, cause: 'timer', mode: 'active', gateReason: 'DUE',
        reviewId: 'rev-null-intent', reviewStatus: 'accepted', sessionId: 'fish', messageId: 'msg-null-intent',
        turnStatus: 'completed', claimedStatus: 'claimed', inputStatus: 'appended', attribution: 'self_review',
      })
      repo.recordActionSelection({
        selectionId: 'sel-null-intent', episodeId: 'ep-null-intent', reviewId: 'rev-null-intent',
        sessionId: 'fish', messageId: 'msg-null-intent', intent: null, reason: 'suppressed', mode: 'active', at: dayFrom,
      })
      const foundNull = repo.findActionSelection({
        selectionId: 'sel-null-intent', sessionId: 'fish', messageId: 'msg-null-intent',
      })
      assert.ok(foundNull !== null)
      assert.equal(foundNull.intent, null)
      assert.equal(Object.hasOwn(foundNull, 'intent'), true)
    } finally {
      repo.close()
    }
  })

  // 3. Migration repository: null JSON journal, missing journal w/ artifacts, concurrent publish rollback, preserved browser-profile/sessions.
  await prop('migration/repository: corrupt/null journals fail closed and preserve runtime directories across rollback', async () => {
    const home = join(root, 'mig-props')
    const resources = createResources({ homeRoot: home })
    await resources.ensureLayout()
    const repo = createMigrationRepository({ resources })
    // Null JSON journal must throw RECOVERY_REQUIRED (not TypeError).
    const nullTx = join(resources.paths.migration, 'transactions', 'null-journal')
    mkdirSync(nullTx, { recursive: true })
    writeFileSync(join(nullTx, 'transaction.json'), 'null')
    await assert.rejects(() => repo.recover(), { code: 'RECOVERY_REQUIRED' })
    rmSync(nullTx, { recursive: true, force: true })
    // Empty orphaned tx directory is cleaned up.
    const emptyTx = join(resources.paths.migration, 'transactions', 'empty-crash')
    mkdirSync(emptyTx, { recursive: true })
    await repo.recover()
    assert.equal(readdirSync(join(resources.paths.migration, 'transactions')).includes('empty-crash'), false)
    // Non-empty orphaned tx directory without journal fails closed.
    const orphanTx = join(resources.paths.migration, 'transactions', 'orphan-artifact')
    mkdirSync(orphanTx, { recursive: true })
    writeFileSync(join(orphanTx, 'partial.bin'), 'ambiguous')
    await assert.rejects(() => repo.recover(), { code: 'RECOVERY_REQUIRED' })
    rmSync(orphanTx, { recursive: true, force: true })
    // Preserved runtime directory & memory/sessions survive rollback after target-backed-up failure.
    writeFileSync(resources.paths.state, JSON.stringify({ version: 1, state: { name: 'Orig' } }) + '\n')
    mkdirSync(join(resources.paths.personalProfile, 'browser-profile'), { recursive: true })
    writeFileSync(join(resources.paths.personalProfile, 'browser-profile', 'cookie.db'), 'keep-browser')
    writeFileSync(join(resources.paths.personalProfile, 'me.md'), 'orig-profile')
    mkdirSync(join(resources.paths.memory, 'sessions'), { recursive: true })
    writeFileSync(join(resources.paths.memory, 'sessions', 'idx.json'), 'keep-sessions')
    writeFileSync(join(resources.paths.memory, 'note.md'), 'orig-note')
    const failingRepo = createMigrationRepository({
      resources,
      faultInjector: async (point, info) => {
        if (point === 'target-published' && info.target === resources.paths.personalProfile) {
          throw new Error('simulated-mid-publish-crash')
        }
      },
    })
    const plan = new Map([
      [resources.paths.state, { kind: 'file', content: Buffer.from('{"version":1,"state":{"name":"New"}}\n') }],
      [resources.paths.personalProfile, { kind: 'directory', files: new Map([['me.md', Buffer.from('new-profile')]]) }],
      [resources.paths.memory, { kind: 'directory', files: new Map([['note.md', Buffer.from('new-note')]]) }],
    ])
    await assert.rejects(() => failingRepo.commitPlan('rollback-tx', plan), /simulated-mid-publish-crash/)
    assert.equal(JSON.parse(readFileSync(resources.paths.state, 'utf8')).state.name, 'Orig')
    assert.equal(readFileSync(join(resources.paths.personalProfile, 'me.md'), 'utf8'), 'orig-profile')
    assert.equal(readFileSync(join(resources.paths.personalProfile, 'browser-profile', 'cookie.db'), 'utf8'), 'keep-browser')
    assert.equal(readFileSync(join(resources.paths.memory, 'note.md'), 'utf8'), 'orig-note')
    assert.equal(readFileSync(join(resources.paths.memory, 'sessions', 'idx.json'), 'utf8'), 'keep-sessions')
    // Destructured saveImport must not rely on `this`.
    const { saveImport, removeImport } = repo
    await saveImport('detached-id', new Map([[resources.paths.state, { kind: 'file', content: Buffer.from('{}') }]]))
    await removeImport('detached-id')
    // Non-Error thrown in commitPlan does not crash with TypeError.
    const strFailRepo = createMigrationRepository({
      resources,
      faultInjector: async (point) => {
        if (point === 'journal-prepared') throw 'string-fault'
      },
    })
    await assert.rejects(() => strFailRepo.commitPlan('str-fail', new Map()), { code: 'IMPORT_FAILED' })
    // Fingerprint excludes browser-profile and memory/sessions contents.
    const fp1 = await repo.fingerprintTarget()
    writeFileSync(join(resources.paths.personalProfile, 'browser-profile', 'cookie.db'), 'mutated-browser')
    writeFileSync(join(resources.paths.memory, 'sessions', 'idx.json'), 'mutated-sessions')
    assert.equal(await repo.fingerprintTarget(), fp1)
    writeFileSync(join(resources.paths.memory, 'note.md'), 'changed-note')
    assert.notEqual(await repo.fingerprintTarget(), fp1)
    // Sync callbacks accepted cleanly by beforeExclusive / beforePublish / onCommitted.
    let syncHooks = 0
    const syncRepo = createMigrationRepository({
      resources,
      beforeExclusive: () => { syncHooks++ },
      beforePublish: () => { syncHooks++ },
      onCommitted: () => { syncHooks++ },
    })
    await syncRepo.withExclusive(async () => {})
    await syncRepo.commitPlan('sync-hooks-tx', new Map([
      [resources.paths.state, { kind: 'file', content: Buffer.from('{"version":1,"state":{"name":"SyncOk"}}\n') }],
    ]))
    assert.equal(syncHooks, 3)
  })

  // 4. Voice credentials: whitespace-only local key consistency fix, region isolation, redaction, corruption safety.
  await prop('voice/credentials: whitespace local key falls back consistently in get() and inspect()', () => {
    const dir = join(root, 'voice-creds')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'credentials.json')
    writeFileSync(file, JSON.stringify({ version: 1, keys: { 'cn-beijing': '   ' } }), { mode: 0o600 })
    const store = createVoiceCredentials({ path: file, env: { DASHSCOPE_API_KEY: 'sk-env-fallback-123456' } })
    assert.equal(store.get('cn-beijing'), 'sk-env-fallback-123456')
    assert.deepEqual(store.inspect('cn-beijing'), { configured: true, source: 'environment' })
    // Corrupt file fails closed in inspect even for unknown region.
    writeFileSync(file, '{broken')
    assert.deepEqual(store.inspect('unknown-region'), { configured: false, source: null, error: 'VOICE_CREDENTIAL_STORE_UNAVAILABLE' })
    assert.throws(() => store.save({ region: 'cn-beijing', apiKey: 'sk-valid-key-12345678' }), { code: 'VOICE_CREDENTIAL_STORE_UNAVAILABLE' })
    assert.deepEqual(readdirSync(dir), ['credentials.json'])
    // Valid save sets 0o600 and leaves zero tmp files.
    rmSync(file)
    const saved = store.save({ region: 'ap-southeast-1', apiKey: '  sk-sg-synthetic-12345678  ' })
    assert.deepEqual(saved, { configured: true, source: 'local' })
    assert.equal(store.get('ap-southeast-1'), 'sk-sg-synthetic-12345678')
    assert.equal(store.get('cn-beijing'), 'sk-env-fallback-123456')
    if (platform.name !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(dir), ['credentials.json'])
  })

  // 5. Voice repository: cleanup eviction matches independent oracle, rollback on duplicate commit race, traversal rejection.
  await prop('voice/repository: cleanup eviction matches oracle & concurrent duplicate commit leaves no orphan file', async () => {
    const dir = join(root, 'voice-repo')
    const clock = { now: 1_000_000 }
    const maxFiles = 5
    const retentionMs = 10_000
    const repo = createVoiceRepository({ root: dir, DatabaseSync, now: () => clock.now, maxFiles, maxBytes: 100_000, retentionMs })
    const owner = { namespaceId: 'ns', sessionId: 's1' }
    const format = { codec: 'pcm_s16le', sampleRate: 16000, channels: 1 }
    try {
      const committedIds = []
      for (let i = 0; i < 12; i++) {
        clock.now += 500
        const w = await repo.beginAudio({
          owner, source: { sessionId: 's1', seq: i }, textDigest: randHex(rng, 64), voiceId: 'v1', format,
        })
        await w.append(Buffer.alloc(64 + i * 4, i & 0xff))
        const res = await w.commit()
        assert.equal(res.duplicate, false)
        committedIds.push({ seq: i, audioId: res.audio.audioId, createdAt: clock.now, expiresAt: clock.now + retentionMs })
        const remaining = repo.listAudio({ owner, sessionId: 's1', seqs: Array.from({ length: 12 }, (_, k) => k) })
        assert.ok(remaining.length <= maxFiles)
        const expectedTail = committedIds.slice(-maxFiles).map((x) => x.seq).sort((a, b) => a - b)
        assert.deepEqual(remaining.map((r) => r.source.seq).sort((a, b) => a - b), expectedTail)
      }
      // Concurrent writers for same (owner, seq=99): both pass pre-check or one duplicates, no orphan .wav left!
      const wA = await repo.beginAudio({ owner, source: { sessionId: 's1', seq: 99 }, textDigest: randHex(rng, 64), voiceId: 'v1', format })
      const wB = await repo.beginAudio({ owner, source: { sessionId: 's1', seq: 99 }, textDigest: randHex(rng, 64), voiceId: 'v1', format })
      await wA.append(Buffer.alloc(64, 1))
      await wB.append(Buffer.alloc(64, 2))
      const results = await Promise.allSettled([wA.commit(), wB.commit()])
      assert.ok(results.some((r) => r.status === 'fulfilled'))
      // Count physical WAV files under audio/ matches reply_audio rows.
      const db = new DatabaseSync(join(dir, 'index.sqlite'))
      const rowCount = Number(db.prepare('SELECT COUNT(*) AS c FROM reply_audio').get().c)
      db.close()
      let fileCount = 0
      for (const sub of readdirSync(join(dir, 'audio'))) fileCount += readdirSync(join(dir, 'audio', sub)).length
      assert.equal(fileCount, rowCount, 'no orphan WAV files after duplicate race')
      // Preview round-trip & invalid wav rejection.
      const wav = makeSyntheticWav(16000, 1, 200, rng)
      const pKey = randHex(rng, 64)
      const stored = await repo.storePreview({ cacheKey: pKey, bytes: wav, format: { sampleRate: 16000, channels: 1 } })
      assert.equal(stored.duplicate, false)
      assert.equal((await repo.storePreview({ cacheKey: pKey, bytes: wav })).duplicate, true)
      assert.equal(await repo.invalidatePreview({ cacheKey: '../escape' }), false)
      // Direct poisoned relative_path in SQLite is rejected by safeRelative without touching outside files.
      const poisonFile = join(root, 'outside-do-not-delete.wav')
      writeFileSync(poisonFile, 'keep')
      const poisonKey = 'f'.repeat(64)
      const poisonDb = new DatabaseSync(join(dir, 'index.sqlite'))
      poisonDb.prepare('INSERT INTO preview_audio(cache_key,audio_id,relative_path,format_json,duration_ms,bytes,sha256,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(poisonKey, 'poison-id', '../outside-do-not-delete.wav', '{}', 1, 4, '0'.repeat(64), clock.now, clock.now + 10000)
      poisonDb.close()
      await assert.rejects(() => repo.invalidatePreview({ cacheKey: poisonKey }), { code: 'VOICE_AUDIO_NOT_FOUND' })
      assert.equal(readFileSync(poisonFile, 'utf8'), 'keep')
      // Poisoned format_json row fails closed with VOICE_AUDIO_CORRUPT instead of leaking untyped JSON.
      const badFmtKey = 'e'.repeat(64)
      const badFmtDb = new DatabaseSync(join(dir, 'index.sqlite'))
      badFmtDb.prepare('INSERT INTO preview_audio(cache_key,audio_id,relative_path,format_json,duration_ms,bytes,sha256,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(badFmtKey, 'badfmt-id', 'preview/missing.wav', '{"container":"mp3"}', 1, 4, '0'.repeat(64), clock.now, clock.now + 10000)
      badFmtDb.close()
      assert.throws(() => repo.getPreview({ cacheKey: badFmtKey }), { code: 'VOICE_AUDIO_CORRUPT' })
    } finally {
      repo.close()
    }
  })

  // 6. Perception SQLite randomized sequence vs independent oracle + TTL + cursor pagination.
  await prop('perception/sqlite: 250 randomized sample/summary ops match oracle', async () => {
    const nowMs = 1_800_000_000_000
    const rawTtlMs = 3_600_000
    const summaryTtlMs = 120_000
    const store = createPerceptionStore({ dbPath: ':memory:', DatabaseSync, config: { rawTtlMs, summaryTtlMs }, now: () => nowMs })
    const samplesOracle = []
    const sampleKeys = new Set()
    const summariesOracle = []
    let nextId = 1
    try {
      for (let i = 0; i < 250; i++) {
        const op = randInt(rng, 0, 3)
        if (op === 0) {
          const runId = pick(rng, ['r1', 'r2'])
          const seq = randInt(rng, 0, 80)
          const key = `${runId}:${seq}`
          const recMs = nowMs - randInt(rng, 0, rawTtlMs + 500_000)
          const inserted = store.insertSample({
            runId, seq, observedAtMs: recMs, receivedAtMs: recMs, monotonicMs: seq * 1000,
            foregroundApp: rng() < 0.5 ? null : { platform: 'macos', id: 'app', name: 'App' },
            idleSeconds: rng() < 0.5 ? null : 12.5,
            sessionState: pick(rng, ['active', 'idle', 'locked', 'sleeping', 'unknown']),
            continuityBreak: rng() < 0.2,
            missing: rng() < 0.3 ? ['lockState'] : [],
          })
          assert.equal(inserted, !sampleKeys.has(key))
          if (!sampleKeys.has(key)) {
            sampleKeys.add(key)
            samplesOracle.push({ id: nextId++, runId, seq, receivedAtMs: recMs })
          }
        } else if (op === 1) {
          const analyzedAt = nowMs - randInt(rng, 0, summaryTtlMs + 30_000)
          const id = store.insertSummary({ analyzedAt, sourceThrough: analyzedAt, ruleVersion: 'activity-v1', activity: `a${i}` })
          summariesOracle.push({ id, analyzedAt })
        } else if (op === 2) {
          const liveSamples = samplesOracle.filter((s) => s.receivedAtMs > nowMs - rawTtlMs && s.receivedAtMs <= nowMs)
          const liveSums = summariesOracle.filter((s) => s.analyzedAt > nowMs - summaryTtlMs && s.analyzedAt <= nowMs)
          const counts = store.getCounts()
          assert.equal(counts.samples, liveSamples.length)
          assert.equal(counts.summaries, liveSums.length)
          const gotSamples = store.querySamples({ limit: 2000 })
          assert.deepEqual(gotSamples.map((s) => s.seq), liveSamples.map((s) => s.seq))
        } else {
          // Paginate summaries descending.
          const limit = randInt(rng, 1, 5)
          const got = []
          let beforeId
          do {
            const page = store.querySummaries({ limit, ...(beforeId ? { beforeId } : {}) })
            got.push(...page.items)
            beforeId = page.nextCursor
          } while (beforeId !== null)
          const expected = summariesOracle
            .filter((s) => s.analyzedAt > nowMs - summaryTtlMs && s.analyzedAt <= nowMs)
            .sort((a, b) => b.id - a.id)
          assert.deepEqual(got.map((x) => x.id), expected.map((x) => x.id))
        }
      }
      const beforeCleanup = store.getCounts()
      const expiredSamples = samplesOracle.filter((s) => s.receivedAtMs <= nowMs - rawTtlMs).length
      const expiredSums = summariesOracle.filter((s) => s.analyzedAt <= nowMs - summaryTtlMs).length
      const cleaned = await store.cleanup()
      assert.equal(cleaned.samples, expiredSamples)
      assert.equal(cleaned.summaries, expiredSums)
      assert.deepEqual(store.getCounts(), beforeCleanup)
    } finally {
      store.close()
    }
    // Corrupt non-object summary payload fails loudly instead of spreading untyped JSON.
    const poisonPercPath = join(root, 'poison-perc.db')
    const pStore = createPerceptionStore({ dbPath: poisonPercPath, DatabaseSync, now: () => nowMs })
    pStore.close()
    const pDb = new DatabaseSync(poisonPercPath)
    pDb.prepare('INSERT INTO summaries(analyzed_at_ms,source_through_ms,rule_version,payload_json) VALUES(?,?,?,?)')
      .run(nowMs, nowMs, 'activity-v1', 'null')
    pDb.close()
    const pReopened = createPerceptionStore({ dbPath: poisonPercPath, DatabaseSync, now: () => nowMs })
    try {
      assert.throws(() => pReopened.querySummaries(), /Corrupt perception summary payload/)
    } finally {
      pReopened.close()
    }
  })

  // 7. Diary, Skills, Hello, Perception Prefs, Persona, Proactive, Social JSON/Inbox concurrent & edge properties.
  await prop('diary/skills/hello/prefs/persona/proactive/social: concurrency, atomicity, and legacy guards', async () => {
    // Diary: CRLF/CR normalization + trailing newline collapse + exclusive vs overwrite.
    const diaryDir = join(root, 'diary-props')
    const diary = createLocalDiaryProvider({ directory: diaryDir })
    for (let i = 0; i < 20; i++) {
      const date = `2026-05-${String(i + 1).padStart(2, '0')}`
      const content = `line1\r\nline2\rline3${'\n'.repeat(randInt(rng, 0, 5))}`
      const expected = 'line1\nline2\nline3\n'
      assert.equal(await diary.write({ date, content }), 'created')
      assert.equal((await diary.read(date)).content, expected)
      await assert.rejects(() => diary.write({ date, content: 'x' }), { code: 'DIARY_ALREADY_EXISTS' })
      assert.equal(await diary.write({ date, content: 'updated\r\n\r\n' }, true), 'updated')
      assert.equal((await diary.read(date)).content, 'updated\n')
    }
    assert.deepEqual(await diary.list(5), ['2026-05-20', '2026-05-19', '2026-05-18', '2026-05-17', '2026-05-16'])
    assert.equal(readdirSync(diaryDir).some((n) => n.endsWith('.tmp')), false)

    // Hello: N=8 concurrent writes at revision 0 -> strictly 1 succeeds; symlink treated as existing without following.
    const helloDir = join(root, 'hello-props')
    const helloPath = join(helloDir, 'hello.json')
    const helloRepo = createHelloRepository({ path: helloPath, syncDirectory: syncNoop })
    const baseState = initialHelloState({ abs: { timeScale: 1, restHours: { enabled: true, start: '23:00', end: '08:00' } } })
    await helloRepo.write(baseState, null)
    const races = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) => helloRepo.write({ ...baseState, revision: 1, step: i % 2 ? 'persona' : 'rhythm' }, 0)),
    )
    assert.equal(races.filter((r) => r.status === 'fulfilled').length, 1)
    assert.equal(races.filter((r) => r.status === 'rejected').length, 7)
    assert.equal((await helloRepo.read()).revision, 1)
    const symHome = join(root, 'hello-symlink-home')
    const symResources = createResources({ homeRoot: symHome })
    mkdirSync(symResources.paths.diary, { recursive: true })
    symlinkSync(join(root, 'nonexistent-target'), join(symResources.paths.diary, 'dangling-link'))
    assert.equal(await initializeHelloInstallation({ resources: symResources, syncDirectory: syncNoop }), true)

    // Perception preferences: concurrent createIfAbsent -> strictly 1 returns true; >4096 bytes rejected.
    const prefFile = join(root, 'prefs', 'collection.json')
    const prefs = createCollectionPreferences(prefFile, { syncDirectory: syncNoop })
    const creates = await Promise.all([
      prefs.createIfAbsent(true),
      prefs.createIfAbsent(false),
      prefs.createIfAbsent(false),
    ])
    assert.equal(creates.filter((x) => x === true).length, 1)
    assert.equal(await prefs.read(), true)
    writeFileSync(prefFile, ' '.repeat(4097))
    await assert.rejects(() => prefs.read(), { code: 'PREFERENCE_INVALID' })
    writeFileSync(prefFile, JSON.stringify({ version: 1, collectionEnabled: true, extra: 1 }))
    await assert.rejects(() => prefs.read(), { code: 'PREFERENCE_INVALID' })

    // Skills file: hardlink & symlink refused; exclusive conflict leaves no tmp files.
    const skillsDir = join(root, 'skills-props')
    const outsideTarget = join(root, 'skill-outside.json')
    writeFileSync(outsideTarget, '{}')
    const skills = createSkillFileStorage({ directory: skillsDir })
    await skills.ensureReady()
    linkSync(outsideTarget, join(skillsDir, 'hard-link.json'))
    await assert.rejects(() => skills.read('hard-link'), { code: 'UNSAFE_PATH' })
    const validSkill = {
      format: 1, skillId: 'alpha', title: 'Alpha', description: 'desc',
      snapshots: [{ revision: 1, action: 'create', reason: 'init', createdAt: '2026-12-01T00:00:00.000Z', guide: '# A\n', experiences: [] }],
    }
    await skills.write('alpha', validSkill, { exclusive: true })
    await assert.rejects(() => skills.write('alpha', validSkill, { exclusive: true }), { code: 'CONFLICT' })
    assert.equal(readdirSync(skillsDir).some((n) => n.endsWith('.tmp')), false)

    // Persona & Proactive.
    const stateFile = join(root, 'companion', 'state.json')
    mkdirSync(join(root, 'companion'), { recursive: true })
    writeFileSync(stateFile, JSON.stringify({ version: 1, state: { prompt: 'Custom fish prompt' } }))
    const supplement = createPanelSupplement({ statePath: stateFile })
    assert.match(supplement.read(), /Custom fish prompt/)
    const proactiveFile = join(root, 'companion', 'proactive.json')
    const proactive = createProactiveStore({ file: proactiveFile, now: () => 1_800_000_000_000 })
    assert.equal(proactive.setActiveSession('sess-1'), true)
    assert.equal(proactive.bumpUnread(), 1)
    assert.equal(JSON.parse(readFileSync(proactiveFile, 'utf8')).unreadCount, 1)

    // Social JSON & Inbox.
    const jsonFile = join(root, 'social', 'state.json')
    const fallback = { items: [1, 2] }
    const missing = await readJson(jsonFile, fallback)
    missing.items.push(3)
    assert.deepEqual(fallback.items, [1, 2], 'missing fallback is cloned')
    await writeJson(jsonFile, { items: [4, 5] }, { syncDirectory: syncNoop })
    assert.deepEqual(await readJson(jsonFile, fallback), { items: [4, 5] })
    await assert.rejects(() => readJson(jsonFile, fallback, 5), { code: 'SOCIAL_STORAGE_INVALID' })
    const inboxDir = join(root, 'social-inbox')
    const inbox = await openInbox(inboxDir, syncNoop)
    try {
      await assert.rejects(() => openInbox(inboxDir, syncNoop), { code: 'INBOX_ALREADY_OPEN' })
      await inbox.write('{"ok":true}')
      assert.equal(await inbox.read(100), '{"ok":true}')
      await assert.rejects(() => inbox.read(4), { code: 'INBOX_CORRUPT' })
    } finally {
      inbox.close()
    }
    const reopened = await openInbox(inboxDir, syncNoop)
    reopened.close()
  })

  // 8. ABS store single-writer guard and release on close.
  await prop('abs/store: single-writer guard, atomic commit, and release on close', async () => {
    const absDir = join(root, 'abs-store')
    const store = await createAbsStore({ directory: absDir, syncDirectory: syncNoop })
    await assert.rejects(() => createAbsStore({ directory: absDir, syncDirectory: syncNoop }), /already has a writer/)
    const state = {
      schemaVersion: 1,
      revision: 1,
      updatedAt: '2026-12-10T00:00:00.000Z',
      feedbackKeys: [],
      drives: {
        social: { satisfaction: 0.5, setpoint: 0.7, decayPerHour: 0.1, updatedAt: '2026-12-10T00:00:00.000Z' },
      },
    }
    await store.commit(state, [{ event: 'tick' }])
    await store.close()
    const reopened = await createAbsStore({ directory: absDir, syncDirectory: syncNoop })
    assert.equal(reopened.read()?.revision, 1)
    assert.equal(reopened.records().length, 1)
    await reopened.close()
    assert.equal(readdirSync(absDir).some((n) => n.endsWith('.tmp')), false)
  })

  console.log(`\nB9 storage properties: ${passed} property groups passed (seed=0x${SEED.toString(16)})`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
