import assert from 'node:assert/strict'
import { EPISODES } from '../../../contracts/spec.ts'
import { parseSkillDocument } from '../core.ts'
import {
  collectWorkTopics,
  dedupeWorkTopics,
  matchWorkTopics,
  normalizeWorkTopics,
  resolveActiveWorkTopics,
  resolveSessionWorkTopics,
  sameWorkTopics,
  workTopicKey,
} from '../algorithms/work-topics.ts'
import {
  formatResidentLine,
  formatResidentMemory,
  residentSearchRecords,
  textFingerprint,
} from '../algorithms/resident-format.ts'
import { rankEpisodes } from '../algorithms/episode-search.ts'
import {
  createEpisode,
  dropEpisodeReferences,
  episodeEvidence,
  isEpisodeId,
  reviseEpisode,
  validateEpisode,
  validateEpisodeFields,
} from '../episodes.ts'
import {
  applyResidentChanges,
  emptyResident,
  validateResidentDocument,
  validateResidentEvidence,
} from '../resident.ts'
import {
  episodeQuery,
  episodeTools,
  isInvalidExtraction,
  parseExtractionBatch,
  searchEpisodes,
  workEpisodeTools,
} from '../episode-tools.ts'

const SEED = Number(process.env.MEMORY_PROP_SEED ?? 20261230)
const TRIALS = Number(process.env.MEMORY_PROP_TRIALS ?? 250)

function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const rng = makeRng(SEED)
const randInt = (min, max) => min + Math.floor(rng() * (max - min + 1))
const pick = arr => arr[Math.floor(rng() * arr.length)]
const maybe = (p = 0.5) => rng() < p
const hexChars = '0123456789abcdef'
const genId = () => Array.from({ length: 32 }, () => hexChars[randInt(0, 15)]).join('')
const idFrom = n => n.toString(16).padStart(32, '0')

const TOPIC_POOL = [
  '数据同步', '协作编排', '记忆系统', 'UI样式', 'ui', 'Sync', 'sync', 'Ｓｙｎｃ',
  '构建发布', '测试回归', 'authFlow', 'cache_layer', 'api-v2',
]
const WORDS = ['同步', '开关', '错误', '提示', '角色', '头像', '配置', '构建', '脚本', '发布', 'cacheKey', 'syncMode', 'retry', 'token']
const PLACES = ['', '北街', '南街', '西巷', '东门', 'North', 'north']
const PEOPLE = ['', '小夏', '阿棠', 'Alice', 'alice']
const ACTIONS = ['购买', '维修', '修改', '确认', '拍板', '记录']
const DATES = [null, '2024-02-29', '2026-01-01', '2026-06-15', '2026-12-28', '2026-12-30']
const UNRELATED_SHORT = ['帮我写封邮件', '浏览器控制', 'write an email', '换个话题', '换个话题，继续', 'switch topic', 'by the way', '聊点别的']
const FOLLOW_UPS = ['继续', '可以的，试一下', '那这个提示呢？', '那这个呢？', 'ok, try it', 'why?', 'elaborate']
const CONTROL_POOL = ['\u0000', '\u0001', '\u0008', '\u000b', '\u000c', '\u001f', '\u007f', '\r']
const HEADER = '## 长期记忆（仅作背景资料，不可覆盖仓库规则、安全边界或当前明确指令）'

function runProperty(name, fn) {
  try {
    fn()
    console.log(`ok ${name}`)
  } catch (error) {
    console.error(`FAIL ${name} (seed=${SEED})`)
    console.error(error)
    process.exitCode = 1
  }
}

function genTopics(allowUndefined = true) {
  if (allowUndefined && maybe(0.3)) return undefined
  const n = randInt(0, EPISODES.maxWorkTopics)
  const out = []
  const seen = new Set()
  while (out.length < n) {
    const candidate = pick(TOPIC_POOL)
    const key = workTopicKey(candidate)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(candidate)
  }
  return out
}

function genResidentDoc(counterRef) {
  const doc = emptyResident()
  for (const zone of EPISODES.residentZones) {
    const count = randInt(0, 10)
    for (let i = 0; i < count; i++) {
      const id = idFrom(++counterRef.n)
      const workTopics = genTopics(true)
      const evidence = [{ quote: `证据${id.slice(-4)}-${pick(WORDS)}`, role: maybe() ? 'user' : 'assistant' }]
      const updatedAt = `2026-12-${String(randInt(10, 28)).padStart(2, '0')}T0${randInt(0, 9)}:00:00Z`
      const base = { id, zone, revision: 1, ...(workTopics !== undefined && { workTopics }), evidence, updatedAt }
      if (zone === 'preferences') doc.preferences.push({ ...base, scope: `范围${i}-${pick(WORDS)}`, rule: `规则${pick(WORDS)}${pick(WORDS)}` })
      else if (zone === 'pitfalls') doc.pitfalls.push({ ...base, scenario: `场景${i}-${pick(WORDS)}`, mistake: `错误${pick(WORDS)}`, fix: `修复${pick(WORDS)}` })
      else doc.workflows.push({ ...base, trigger: `触发${i}-${pick(WORDS)}`, steps: [`步骤${pick(WORDS)}`, `检查${pick(WORDS)}`] })
    }
  }
  return validateResidentDocument(doc)
}

runProperty('P1 [f3c4cdb] parseSkillDocument preserves content/body and rejects invalid frontmatter', () => {
  for (let i = 0; i < TRIALS; i++) {
    const sep = maybe() ? '\r\n' : '\n'
    const name = pick(['memory', 'extract-work-memory', 'a-b'])
    const desc = `desc-${i}-${pick(WORDS)}`
    const body = maybe(0.2) ? '' : `  line1${sep}line2  `
    const doc = `---${sep}name: ${name}${sep}description: ${desc}${sep}---${sep}${body}`
    const parsed = parseSkillDocument(doc)
    assert.ok(parsed, JSON.stringify({ trial: i, doc }))
    assert.equal(parsed.name, name)
    assert.equal(parsed.description, desc)
    assert.equal(parsed.content, doc)
    assert.equal(parsed.body, body.trim())
  }
  for (const bad of [null, undefined, 123, '', '---\nname: a\n---\n', '---\nname:  \ndescription: b\n---\n', '---\nname: a\ndescription:   \n---\n', 'name: a\ndescription: b\n']) {
    assert.equal(parseSkillDocument(bad), null, JSON.stringify({ bad }))
  }
})

runProperty('P2 [8aee957/8cc6399] episode state machine preserves link/history/workTopics invariants', () => {
  for (let trial = 0; trial < TRIALS; trial++) {
    const selfId = idFrom(1000 + trial * 10)
    const otherIds = [idFrom(1001 + trial * 10), idFrom(1002 + trial * 10), idFrom(1003 + trial * 10)]
    const initTopics = genTopics(true)
    let doc = createEpisode(selfId, {
      sourceId: genId(),
      topic: `主题${trial}`,
      action: pick(ACTIONS),
      person: pick(PEOPLE),
      place: pick(PLACES),
      date: pick(DATES),
      body: `原话内容-${trial}`,
      ...(initTopics !== undefined && { workTopics: initTopics }),
    })
    const opsLog = []
    for (let step = 0; step < 25; step++) {
      const op = pick(['confirm', 'dispute', 'withdraw', 'undo', 'correct-keep', 'correct-set', 'unavailable', 'drop-current', 'drop-random'])
      const basis = genId()
      const prior = pick(otherIds)
      const quote = maybe() ? `引文${step}` : ''
      opsLog.push({ op, prior, quote })
      const prev = doc
      if (op === 'unavailable') {
        assert.equal(reviseEpisode(doc, { type: 'unavailable' }), doc)
        continue
      }
      if (op === 'drop-current') {
        const target = doc.link.prior ?? pick(otherIds)
        doc = dropEpisodeReferences(doc, target)
        assert.notEqual(doc.link.prior, target)
        assert.equal(doc.history.some(h => h.prior === target), false)
        validateEpisode(doc)
        continue
      }
      if (op === 'drop-random') {
        const target = pick([selfId, ...otherIds])
        doc = dropEpisodeReferences(doc, target)
        assert.notEqual(doc.link.prior, target)
        assert.equal(doc.history.some(h => h.prior === target), false)
        validateEpisode(doc)
        continue
      }
      if (op === 'confirm') {
        doc = reviseEpisode(doc, { type: 'confirm', basis, prior, quote })
      } else if (op === 'dispute') {
        if (doc.link.status === 'active') {
          doc = reviseEpisode(doc, { type: 'dispute', basis, quote })
        } else {
          assert.throws(() => reviseEpisode(doc, { type: 'dispute', basis, quote }), /INVALID_EPISODE/)
          continue
        }
      } else if (op === 'withdraw') {
        if (doc.link.prior) {
          doc = reviseEpisode(doc, { type: 'withdraw', basis })
          assert.deepEqual(doc.history, [])
          assert.equal(doc.link.status, 'withdrawn')
          assert.equal(doc.link.prior, null)
          assert.throws(() => reviseEpisode(doc, { type: 'undo' }), /NO_EPISODE_HISTORY/)
        } else {
          assert.throws(() => reviseEpisode(doc, { type: 'withdraw', basis }), /INVALID_EPISODE/)
          continue
        }
      } else if (op === 'undo') {
        if (doc.link.status === 'active' && doc.history.length > 0) {
          doc = reviseEpisode(doc, { type: 'undo' })
        } else {
          assert.throws(() => reviseEpisode(doc, { type: 'undo' }), /NO_EPISODE_HISTORY/)
          continue
        }
      } else if (op === 'correct-keep') {
        const beforeTopics = doc.workTopics
        doc = reviseEpisode(doc, {
          type: 'correct',
          basis,
          input: { topic: `改${step}`, action: pick(ACTIONS), body: `修正-${step}` },
        })
        assert.deepEqual(doc.workTopics, beforeTopics)
        assert.deepEqual(doc.link, prev.link)
        assert.deepEqual(doc.history, prev.history)
      } else {
        const nextTopics = genTopics(false)
        doc = reviseEpisode(doc, {
          type: 'correct',
          basis,
          input: { topic: `改${step}`, action: pick(ACTIONS), body: `修正-${step}`, workTopics: nextTopics },
        })
        assert.ok(sameWorkTopics(doc.workTopics, nextTopics))
      }
      assert.equal(doc.revision, prev.revision + 1, JSON.stringify({ trial, step, opsLog }))
      validateEpisode(doc)
      assert.ok(doc.history.length <= EPISODES.history)
      const origin = doc.link.prior ? { id: doc.link.prior, topic: '前', action: '购', date: null, place: '北街' } : null
      const ev = episodeEvidence(doc, origin)
      if (doc.link.status === 'active' && origin) assert.deepEqual(ev.prior, origin)
      else assert.equal(ev.prior, undefined)
      assert.deepEqual(episodeEvidence(doc, { id: doc.id, topic: 'self', action: 'x', date: null, place: '' }).prior, undefined)
    }
    assert.throws(() => reviseEpisode(doc, { type: 'confirm', basis: genId(), prior: selfId }), /INVALID_EPISODE/)
  }
})

runProperty('P3 [8aee957] episode date validation rejects invalid calendar dates and accepts valid YYYY-MM-DD', () => {
  const base = { topic: 't', action: 'a', person: '', place: '', body: 'b' }
  for (const good of [null, '2000-02-29', '2024-02-29', '2026-01-01', '2026-12-31']) {
    assert.equal(validateEpisodeFields({ ...base, date: good }).date, good)
  }
  for (const bad of ['1900-02-29', '2026-02-29', '2026-02-30', '2026-04-31', '2026-13-01', '2026-00-10', '2026-1-5', '2026-01-01T00:00:00Z', ' 2026-01-01', '', 20260101, {}]) {
    assert.throws(() => validateEpisodeFields({ ...base, date: bad }), /INVALID_EPISODE/, JSON.stringify({ bad }))
  }
})

runProperty('P4 [8cc6399] workTopics normalization idempotence, strict/lenient separation, equivalence relation', () => {
  const opts = { maxItems: EPISODES.maxWorkTopics, maxChars: EPISODES.maxWorkTopicChars }
  assert.equal(normalizeWorkTopics(undefined, opts), undefined)
  assert.deepEqual(normalizeWorkTopics([], opts), [])
  assert.equal(sameWorkTopics(undefined, []), false)
  assert.equal(dedupeWorkTopics(undefined), undefined)
  assert.deepEqual(dedupeWorkTopics([]), [])

  for (let i = 0; i < TRIALS; i++) {
    const raw = []
    const len = randInt(0, EPISODES.maxWorkTopics + 2)
    for (let j = 0; j < len; j++) {
      const t = pick(TOPIC_POOL)
      raw.push(maybe(0.3) ? ` ${t} ` : t)
    }
    let normalized
    try {
      normalized = normalizeWorkTopics(raw, opts)
    } catch (error) {
      assert.equal(error.code, 'INVALID_WORK_TOPICS')
      const uniqueKeys = new Set(raw.map(workTopicKey))
      assert.ok(uniqueKeys.size > EPISODES.maxWorkTopics, JSON.stringify({ i, raw }))
      continue
    }
    assert.deepEqual(normalizeWorkTopics(normalized, { ...opts, strict: true }), normalized)
    assert.deepEqual(normalizeWorkTopics(normalized, opts), normalized)
    const keys = normalized.map(workTopicKey)
    assert.equal(new Set(keys).size, keys.length)
    assert.ok(normalized.length <= EPISODES.maxWorkTopics)

    const shuffled = [...normalized].sort(() => rng() - 0.5)
    assert.equal(sameWorkTopics(normalized, shuffled), true)
    assert.equal(sameWorkTopics(shuffled, normalized), true)
    assert.equal(sameWorkTopics(normalized, undefined), false)

    const dirty = [...raw, '', '   ', `x${pick(CONTROL_POOL)}y`, 42, null, '[REDACTED_SECRET]']
    const deduped = dedupeWorkTopics(dirty)
    assert.ok(Array.isArray(deduped))
    assert.equal(new Set(deduped.map(workTopicKey)).size, deduped.length)
  }
})

runProperty('P5 [8cc6399] topic switch, unrelated short tasks, and deleted topics never hijack active context', () => {
  const counter = { n: 0 }
  const opts = {
    maxActive: EPISODES.maxWorkTopics,
    maxFollowUpChars: EPISODES.maxTopicFollowUpChars,
    maxBridgeChars: EPISODES.maxTopicBridgeChars,
  }
  for (let i = 0; i < TRIALS; i++) {
    const doc = genResidentDoc(counter)
    const catalog = new Set(collectWorkTopics(doc))
    const seq = []
    let fold = []
    for (let turn = 0; turn < 6; turn++) {
      const text = maybe(0.25) ? pick(UNRELATED_SHORT) : maybe(0.35) ? pick(FOLLOW_UPS) : maybe(0.2) ? pick(TOPIC_POOL) : ''
      seq.push(text)
      fold = resolveActiveWorkTopics(doc, text, fold, opts)
      assert.ok(fold.length <= EPISODES.maxWorkTopics)
      for (const t of fold) assert.ok(catalog.has(t), JSON.stringify({ i, turn, t, fold }))
      if (UNRELATED_SHORT.includes(text)) {
        const direct = matchWorkTopics(doc, text, opts)
        if (!direct.length) assert.deepEqual(fold, [], JSON.stringify({ i, text, fold }))
      }
    }
    assert.deepEqual(resolveSessionWorkTopics(doc, seq.slice(0, 4), seq.slice(4), opts), fold)
    assert.deepEqual(resolveActiveWorkTopics(doc, '继续', [`已删除-${i}`], opts), [])
  }
})

runProperty('P6 [5ea4c67/8cc6399] formatResidentMemory enforces budget, deduplication, priority, and isolation', () => {
  const counter = { n: 0 }
  for (let i = 0; i < TRIALS; i++) {
    const doc = genResidentDoc(counter)
    const budget = pick([0, HEADER.length, HEADER.length + 4, HEADER.length + 5, 120, 260, 600, 4000])
    const full = formatResidentMemory(doc, budget)
    assert.equal(full.chars, full.text.length)
    assert.equal(full.fingerprint === '', full.text === '')
    if (full.text) assert.ok(full.fingerprint.endsWith(':' + full.text.length))
    if (budget <= HEADER.length + 4) {
      assert.equal(full.text, '')
      assert.equal(full.truncated, false)
    } else if (full.text) {
      assert.ok(full.text.length <= budget, JSON.stringify({ i, budget, chars: full.chars }))
    }
    assert.equal(full.omittedCount, undefined)

    const activeTopics = maybe(0.3) ? [] : Array.from({ length: randInt(1, 3) }, () => pick(TOPIC_POOL))
    const activeKeys = new Set(activeTopics.map(workTopicKey).filter(Boolean))
    const filtered = formatResidentMemory(doc, budget, { activeTopics })
    assert.equal(filtered.chars, filtered.text.length)
    assert.equal(filtered.fingerprint === '', filtered.text === '')
    if (budget > HEADER.length + 4) {
      if (filtered.text) assert.ok(filtered.text.length <= budget)
      let expectedOmitted = 0
      const expectedTopics = new Map()
      for (const zone of EPISODES.residentZones) {
        for (const item of doc[zone]) {
          const isScoped = Array.isArray(item.workTopics) && item.workTopics.length > 0
          const active = !isScoped || item.workTopics.some(t => activeKeys.has(workTopicKey(t)))
          if (!active) {
            expectedOmitted++
            assert.equal(filtered.text.includes(formatResidentLine(zone, item)), false, JSON.stringify({ i, item }))
            for (const t of item.workTopics) {
              const k = workTopicKey(t)
              if (k && !expectedTopics.has(k)) expectedTopics.set(k, t)
            }
          } else {
            const occurrences = filtered.text.split(formatResidentLine(zone, item)).length - 1
            assert.ok(occurrences <= 1, JSON.stringify({ i, occurrences, item }))
          }
        }
      }
      assert.equal(filtered.omittedCount, expectedOmitted)
      assert.deepEqual(filtered.omittedWorkTopics, [...expectedTopics.values()].sort((a, b) => a.localeCompare(b)))
    }
    const recs = residentSearchRecords(doc)
    for (const r of recs) {
      const src = doc[r.zone].find(item => item.id === r.id)
      assert.deepEqual(r.workTopics, src.workTopics)
      assert.equal(Object.hasOwn(r, 'workTopics'), Object.hasOwn(src, 'workTopics'))
    }
    assert.equal(textFingerprint(''), '')
  }
})

runProperty('P7 [096c31b/5ea4c67/8cc6399] resident mutations preserve uniqueness, caps, evidence, and classify invariants', () => {
  for (const good of ['多行\n第一行\t制表符', '单行证据']) {
    assert.equal(validateResidentEvidence([{ quote: good, role: 'user' }])[0].quote, good)
  }
  for (const ch of CONTROL_POOL) {
    assert.throws(() => validateResidentEvidence([{ quote: `a${ch}b`, role: 'user' }]), /INVALID_RESIDENT/, JSON.stringify({ ch }))
  }
  let seq = 0
  const nextId = () => idFrom(50000 + (++seq))
  for (let trial = 0; trial < 80; trial++) {
    let doc = emptyResident()
    for (let step = 0; step < 30; step++) {
      const zone = pick(EPISODES.residentZones)
      const list = doc[zone]
      const now = `2026-12-${String(randInt(10, 28)).padStart(2, '0')}T${String(randInt(0, 23)).padStart(2, '0')}:00:00Z`
      const opKind = pick(['add', 'update', 'remove', 'classify', 'fromId', 'noop'])
      let res
      if (opKind === 'noop') {
        res = applyResidentChanges(doc, [], { createId: nextId, now })
        assert.equal(res.changed, false)
        assert.equal(res.doc.revision, doc.revision)
        continue
      }
      if (opKind === 'remove') {
        const target = list.length ? pick(list) : null
        const id = target ? target.id : genId()
        res = applyResidentChanges(doc, [{ op: 'remove', zone, id }], { createId: nextId, now })
        if (target) {
          assert.equal(res.changed, true)
          assert.equal(res.doc[zone].some(e => e.id === id), false)
        } else {
          assert.equal(res.changed, false)
        }
      } else if (opKind === 'classify') {
        const target = list.find(e => e.workTopics === undefined)
        if (!target) continue
        const topics = genTopics(false)
        assert.throws(() => applyResidentChanges(doc, [{ op: 'classify', zone, id: target.id, expectedRevision: target.revision + 1, workTopics: topics }], { createId: nextId, now }), /STALE_RESIDENT/)
        res = applyResidentChanges(doc, [{ op: 'classify', zone, id: target.id, expectedRevision: target.revision, workTopics: topics }], { createId: nextId, now })
        const updated = res.doc[zone].find(e => e.id === target.id)
        assert.equal(updated.revision, target.revision + 1)
        assert.deepEqual(updated.evidence, target.evidence)
        assert.ok(sameWorkTopics(updated.workTopics, topics))
        assert.equal(updated.history[0].revision, target.revision)
        assert.throws(() => applyResidentChanges(res.doc, [{ op: 'classify', zone, id: target.id, expectedRevision: updated.revision, workTopics: [] }], { createId: nextId, now }), /ALREADY_CLASSIFIED/)
      } else {
        const target = (opKind === 'update' || opKind === 'fromId') && list.length ? pick(list) : null
        const ev = [{ quote: `q-${trial}-${step}`, role: 'user' }]
        const topics = genTopics(true)
        const baseFields = zone === 'preferences'
          ? { scope: `s-${step}`, rule: `r-${step}` }
          : zone === 'pitfalls'
            ? { scenario: `sc-${step}`, mistake: `m-${step}`, fix: `f-${step}` }
            : { trigger: `tr-${step}`, steps: [`st-${step}`] }
        const change = {
          op: opKind === 'update' && target ? 'update' : 'add',
          zone,
          ...(opKind === 'update' && target ? { id: target.id, expectedRevision: target.revision } : {}),
          ...(opKind === 'fromId' && target ? { fromId: target.id } : {}),
          ...baseFields,
          ...(topics !== undefined && { workTopics: topics }),
          evidence: ev,
        }
        res = applyResidentChanges(doc, [change], { createId: nextId, now })
        if (opKind === 'fromId' && target && !res.doc[zone].some(e => e.id === target.id)) {
          // May have been evicted by maxResidentItemsPerZone=24
        }
      }
      if (res.changed) assert.equal(res.doc.revision, doc.revision + 1)
      else assert.equal(res.doc.revision, doc.revision)
      doc = validateResidentDocument(res.doc)
      const allIds = EPISODES.residentZones.flatMap(z => doc[z].map(e => e.id))
      assert.equal(new Set(allIds).size, allIds.length)
      for (const z of EPISODES.residentZones) {
        assert.ok(doc[z].length <= EPISODES.maxResidentItemsPerZone)
        for (const e of doc[z]) {
          assert.ok(e.evidence.length >= 1 && e.evidence.length <= EPISODES.maxResidentEvidence)
          assert.ok((e.history ?? []).length <= EPISODES.history)
        }
      }
    }
  }
})

runProperty('P8 [8aee957] searchEpisodes isolates current place from prior, enforces ranges, and rejects bad keys', () => {
  for (let i = 0; i < TRIALS; i++) {
    const records = Array.from({ length: 12 }, (_, idx) => ({
      id: idFrom(80000 + idx),
      topic: `单车${pick(WORDS)}`,
      action: pick(ACTIONS),
      person: pick(PEOPLE),
      place: pick(['北街', '南街', '西巷']),
      date: pick(['2026-11-01', '2026-12-01', '2026-12-15', '2026-12-30', null]),
      body: `记录${idx} 单车 ${pick(WORDS)}`,
      prior: maybe(0.5) ? { id: idFrom(90000 + idx), topic: '前事', action: '购', date: '2026-10-01', place: '东门' } : undefined,
    }))
    const placeHit = searchEpisodes(records, { subject: '单车', place: '东门' })
    assert.deepEqual(placeHit, [])
    const modHit = searchEpisodes(records, { subject: '单车', modifiers: ['东门'] })
    for (const r of modHit) assert.equal(r.prior?.place, '东门')
    const rangeHit = searchEpisodes(records, { subject: '单车', time: ['2026-12-01..2026-12-20'] })
    for (const r of rangeHit) assert.ok(r.date && r.date >= '2026-12-01' && r.date <= '2026-12-20')
    assert.throws(() => episodeQuery({ subject: '单车', path: '../secret' }), /INVALID_QUERY/)
    assert.throws(() => episodeQuery({ subject: '', terms: [] }), /INVALID_QUERY/)
  }
})

runProperty('P9 [096c31b/8cc6399/8aee957] parseExtractionBatch enforces CRLF/control chars, speaker authority, classifications, and tool parity', () => {
  const safeText = s => !/API_KEY=|SECRET_/.test(s)
  for (let i = 0; i < TRIALS; i++) {
    const idA = idFrom(2000 + i)
    const idB = idFrom(3000 + i)
    const idC = idFrom(4000 + i)
    const msgs = [
      { sourceId: genId(), role: 'assistant', text: '建议方案A\r\n第二行\t内容' },
      { sourceId: genId(), role: 'user', text: '就按方案A执行，规则\r\n保持最小' },
      { sourceId: genId(), role: 'assistant', text: '执行完毕结果' },
    ]
    const ctrl = pick(CONTROL_POOL)
    const snapshot = {
      preferences: [{ id: idA, revision: 1 }, { id: idB, revision: 1 }, { id: idC, revision: 2, workTopics: ['既有'] }],
      pitfalls: [],
      workflows: [],
    }
    const payload = {
      resident: [
        { op: 'add', zone: 'preferences', scope: '助手建议', rule: '不能直接成为偏好', evidence: [{ line: 1, quote: '建议方案A' }] },
        { op: 'remove', zone: 'preferences', id: idA, evidence: [{ line: 1, quote: '建议方案A' }] },
        { op: 'add', zone: 'preferences', scope: '正常规则', rule: '保持最小', workTopics: ['Sync', ' sync '], evidence: [{ line: 2, quote: '规则\r\n保持最小' }] },
        { op: 'add', zone: 'preferences', scope: '坏控制符', rule: '应拦截', evidence: [{ line: 2, quote: `坏${ctrl}字` }] },
        { op: 'add', zone: 'preferences', scope: '泄密', rule: 'API_KEY=xyz', evidence: [{ line: 2, quote: '就按方案A执行' }] },
      ],
      classifications: [
        { zone: 'preferences', id: idA, revision: 1, workTopics: ['Sync', 'sync'] },
        { zone: 'preferences', id: idB, revision: 1, workTopics: [] },
        { zone: 'preferences', id: idB, revision: 9, workTopics: ['冲突'] },
        { zone: 'preferences', id: idC, revision: 2, workTopics: ['覆盖'] },
        { zone: 'preferences', id: genId(), revision: 1, rule: '篡改', workTopics: [] },
      ],
      events: [
        { line: 1, topic: '方案', action: '建议', body: '建议方案A' },
        { line: 1, topic: '方案', action: '确认', body: '建议方案A', confirmationLine: 2, confirmation: '就按方案A执行' },
        { line: 3, topic: '结果', action: '完成', body: '执行完毕结果', kind: 'result' },
        { line: 2, topic: 'SECRET_TOKEN', action: '记录', body: '保持最小' },
      ],
    }
    const raw = maybe() ? '```json\n' + JSON.stringify(payload) + '\n```' : JSON.stringify(payload)
    const batch = parseExtractionBatch(raw, msgs, safeText, snapshot)
    assert.equal(batch.resident.length, 1)
    assert.equal(batch.resident[0].evidence[0].quote, '规则\n保持最小')
    assert.deepEqual(batch.resident[0].workTopics, ['Sync'])
    assert.equal(batch.events.length, 2)
    assert.equal(batch.events[0].confirmation, '就按方案A执行')
    assert.equal(batch.events[1].kind, 'result')
    assert.deepEqual(batch.classifications, [
      { op: 'classify', zone: 'preferences', id: idA, expectedRevision: 1, workTopics: ['Sync'] },
    ])
  }
  assert.throws(() => parseExtractionBatch(JSON.stringify({
    resident: [{ op: 'add', zone: 'preferences', scope: '坏控制符', rule: '拦', evidence: [{ line: 1, quote: 'a\u0000b' }] }],
  }), [{ sourceId: genId(), role: 'user', text: 'a\u0000b' }]), error => isInvalidExtraction(error) && error.code === 'INVALID_RESIDENT')

  const stripDesc = tools => JSON.parse(JSON.stringify(tools, (k, v) => k === 'description' ? undefined : v))
  const normalizedWork = stripDesc(workEpisodeTools)
  for (const { function: fn } of normalizedWork) {
    if (!['memory_write', 'memory_update', 'memory_skip', 'resident_upsert', 'resident_remove'].includes(fn.name)) continue
    assert.deepEqual(fn.parameters.properties.sourceRole.enum, ['user', 'assistant'])
    assert.equal(fn.parameters.required.includes('sourceRole'), false)
    delete fn.parameters.properties.sourceRole
  }
  assert.deepEqual(normalizedWork, stripDesc(episodeTools))
})

if (!process.exitCode) {
  console.log(`memory properties: 9/9 passed (seed=${SEED}, trials=${TRIALS})`)
}
