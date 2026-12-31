import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, realpathSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EPISODES } from '../../../../core/contracts/spec.ts'
import { redactSecrets, safeEpisodeText } from '../../../shared/adapters/memory/algorithms/redact.ts'
import { consumeEpisodeEvent, sourceKey } from '../../../shared/adapters/memory/episode-events.ts'
import { createEpisodeStore, readEpisodeCollections } from '../../../shared/storage/memory/episodes.ts'
import { createResidentStore } from '../../../shared/storage/memory/resident.ts'
import { createEpisodeTurn } from '../../modules/episode-memory.ts'
import { remainingIdleMs } from '../memories/algorithms/idle.ts'
import { memoryPage, residentItemCount } from '../memories/algorithms/memory-page.ts'
import { memoryView, normalizeWorkTopicFilter, workTopicFilterValue, workTopicInfoOf, workTopicKey } from '../../ui/work/algorithms/memory-list.ts'

const SEED = Number(process.env.MEMORY_GROUP_PROP_SEED ?? 20261230)
const TRIALS = Number(process.env.MEMORY_GROUP_PROP_TRIALS ?? 400)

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
const shuffle = arr => {
  const out = [...arr]
  for (let i = out.length - 1; i > 0; i--) {
    const j = randInt(0, i)
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}
const hexChars = '0123456789abcdef'
const idFrom = n => n.toString(16).padStart(32, '0')
const genId = () => Array.from({ length: 32 }, () => hexChars[randInt(0, 15)]).join('')
const isWellFormedText = s => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)

async function runProperty(name, fn) {
  try {
    await fn()
    console.log(`ok ${name}`)
  } catch (error) {
    console.error(`FAIL ${name} (seed=${SEED})`)
    console.error(error)
    process.exitCode = 1
  }
}

// Independent un-prefiltered reference oracle for redactSecrets (matches spec regex passes directly).
function createRedactOracle() {
  const marker = '[REDACTED_SECRET]'
  const credentialNames = String.raw`api(?:[_-]|[ \t]+)?key|password|passwd|passcode|otp`
  const compactValue = String.raw`(?:\s*["'“‘【\[（(「『]\s*)?(?:[0-9０-９]{4}|[a-z._@!#-]+[0-9０-９]{2})`
  const credentialValue = new RegExp(
    String.raw`(?:密码|验证码|私钥|助记词|密钥|\b(?:${credentialNames})\b)(?:["']?\s*(?:是|为|[:：=]|\bis\b)\s*\S|\s+["'“‘]?[a-z._@!#-]*[0-9０-９]|${compactValue})`,
    'iu',
  )
  const explicitSecretCore = String.raw`${credentialNames}|access[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret|(?:access|refresh|auth|bearer|id|session|csrf)[_-]?token|secret|authorization|(?:set[_-])?cookie`
  const explicitSecretName = new RegExp(String.raw`(?:^|[_-])(?:${explicitSecretCore})$`, 'i')
  const secretName = String.raw`(?:[\w.-]*[_-])?(?:${explicitSecretCore}|token)`
  const privateKey = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g
  const controlHeader = /\b(set-cookie|cookie|authorization)["']?[ \t]*:[ \t]*/gi
  const standaloneAuthorization = /\b((?:Bearer|Basic)[ \t]+)([a-z0-9._~+\/=-]{8,})/gi
  const cookiePair = String.raw`[A-Za-z0-9_][A-Za-z0-9_.-]*[ \t]*=[ \t]*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^;,\s]+)`
  const inlineCookiePairs = new RegExp(
    String.raw`(\b(?:set-cookie|cookie)["']?[ \t]*:[ \t]*)${cookiePair}(?:[ \t]*;[ \t]*${cookiePair})*`,
    'gi',
  )
  const assignment = new RegExp(
    String.raw`\b(${secretName})(["']?[ \t]*[:=][ \t]*)(?:(")((?:\\[\s\S]|[^"\\])*)"|(')((?:\\[\s\S]|[^'\\])*)'|"((?:\\.|[^"\\\r\n])*)|'((?:\\.|[^'\\\r\n])*)|(\[REDACTED_SECRET\]|[^\s,;}\]"']+))`,
    'gi',
  )
  const cliOption = new RegExp(String.raw`(--${secretName})([ \t]*=[ \t]*|[ \t]+)`, 'gi')
  const knownToken = /\b(?:sk-(?:ant-|proj-)?[a-z0-9_-]{16,}|(?:gh[pousr]_|github_pat_)[a-z0-9_]{16,}|xox[baprs]-[a-z0-9-]{12,}|AIza[a-z0-9_-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)\b/gi
  const urlAuth = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi
  function quoteStateBefore(text, start, end) {
    let quote = ''
    for (let i = start; i < end; i++) {
      const c = text[i]
      if (c === '\\') { i++; continue }
      if (quote) { if (c === quote) quote = '' }
      else if (c === '"' || c === "'") quote = c
    }
    return quote
  }
  function closingQuote(text, start, quote, limit) {
    for (let i = start; i < limit; i++) {
      if (text[i] === '\\') { i++; continue }
      if (text[i] === quote) return i
    }
    return -1
  }
  function controlHeaderContext(text, lineStart, headerStart) {
    const prefix = text.slice(lineStart, headerStart)
    if (!prefix.trim() || prefix === '+' || prefix === '-') return true
    const structured = prefix.trim()
    if (structured.startsWith('{') && /[{,][ \t]*["']?$/.test(structured)) return true
    return /(?:^|\s)(?:-H|--header|-b|--cookie)(?:[ \t]*=[ \t]*|[ \t]*)["']?$/i.test(prefix)
  }
  function shellArgumentEnd(text, start) {
    let quote = '', escaped = false
    const lf = text.indexOf('\n', start), cr = text.indexOf('\r', start)
    const lineEnd = Math.min(lf < 0 ? text.length : lf, cr < 0 ? text.length : cr)
    for (let i = start; i < lineEnd; i++) {
      const c = text[i]
      if (quote === "'") { if (c === "'") quote = ''; continue }
      if (escaped) { escaped = false; continue }
      if (c === '\\') { escaped = true; continue }
      if (quote) { if (c === quote) quote = ''; continue }
      if (c === '"' || c === "'") { quote = c; continue }
      if (/\s/.test(c)) return i
    }
    return lineEnd
  }
  function redactCli(text) {
    let output = '', copied = 0
    cliOption.lastIndex = 0
    for (let m = cliOption.exec(text); m; m = cliOption.exec(text)) {
      const vs = cliOption.lastIndex
      if (vs >= text.length || text[vs] === '\n' || (!m[2].includes('=') && text.startsWith('--', vs))) continue
      const first = text[vs]
      let ve, rep = marker
      if (first === '"' || first === "'") {
        const cl = closingQuote(text, vs + 1, first, text.length)
        if (cl >= 0 && (cl + 1 === text.length || /\s/.test(text[cl + 1]))) { ve = cl + 1; rep = first + marker + first }
      }
      if (ve === undefined) { ve = shellArgumentEnd(text, vs); if (ve <= vs) continue }
      output += text.slice(copied, vs) + rep
      copied = ve
      cliOption.lastIndex = ve
    }
    return copied ? output + text.slice(copied) : text
  }
  function redactHeaders(text) {
    let output = '', copied = 0
    controlHeader.lastIndex = 0
    for (let m = controlHeader.exec(text); m; m = controlHeader.exec(text)) {
      const vs = controlHeader.lastIndex
      const ls = text.lastIndexOf('\n', m.index - 1) + 1
      const lei = text.indexOf('\n', vs)
      const le = lei < 0 ? text.length : lei
      if (!controlHeaderContext(text, ls, m.index)) continue
      const state = quoteStateBefore(text, ls, m.index)
      const keyText = text.slice(m.index, m.index + m[0].indexOf(':')).trimEnd()
      const outer = state && keyText.at(-1) === state ? '' : state
      const openVal = !outer && (text[vs] === '"' || text[vs] === "'") ? text[vs] : ''
      let rs = vs, end = le, closed = false
      if (outer) { const cl = closingQuote(text, vs, outer, le); if (cl >= 0) { end = cl; closed = true } }
      else if (openVal) { rs++; const cl = closingQuote(text, rs, openVal, le); if (cl >= 0) { end = cl; closed = true } }
      output += text.slice(copied, outer ? vs : rs) + marker
      copied = end
      controlHeader.lastIndex = closed ? end + 1 : end
    }
    return copied ? output + text.slice(copied) : text
  }
  const redact = text => {
    let clean = text.replace(privateKey, marker)
    clean = redactHeaders(clean)
    clean = clean.replace(inlineCookiePairs, (_, l) => l + marker)
    clean = redactCli(clean)
    clean = clean.replace(standaloneAuthorization, (_, l) => l + marker)
    clean = clean.replace(assignment, (whole, key, sep, dq, dqVal, sq, sqVal, openDq, openSq, bareVal) => {
      const value = dqVal ?? sqVal ?? openDq ?? openSq ?? bareVal
      if (value === marker) return whole
      if (!explicitSecretName.test(key) && /^\d+$/.test(value)) return whole
      if (dq) return key + sep + '"' + marker + '"'
      if (sq) return key + sep + "'" + marker + "'"
      if (openDq !== undefined) return key + sep + '"' + marker
      if (openSq !== undefined) return key + sep + "'" + marker
      return key + sep + marker
    })
    return clean.replace(knownToken, marker).replace(urlAuth, (_, s) => s + marker + '@')
  }
  const safe = text => typeof text === 'string' && !credentialValue.test(text) && text === redact(text)
  return { redact, safe }
}

await runProperty('G1 [f3c4cdb/096c31b] redactSecrets fast-path matches oracle, is idempotent, and hides generated secrets', () => {
  const oracle = createRedactOracle()
  const ORDINARY = [
    '普通中文讨论', '徽标采用墨绿', '构建先测试再打包', 'primary_key "id"', 'cache_key "user"',
    'Basic setup guide', 's\u212a-ant-abcdefghijklmnop', 'private key discussion', 'dash - single',
    '验证码（6位）', '密码8位以上', '🐟 测试换行\n第二行', 'token 4096', 'API key documentation',
  ]
  const SECRET_FRAGS = [
    () => { const s = `sk-proj-${genId().slice(0, 20)}`; return { text: s, secret: s } },
    () => { const s = `ghp_${genId().slice(0, 20)}`; return { text: s, secret: s } },
    () => { const s = `xoxb-${genId().slice(0, 16)}`; return { text: s, secret: s } },
    () => { const s = `AKIA${genId().slice(0, 16).toUpperCase()}`; return { text: s, secret: s } },
    () => { const s = `secretval-${genId().slice(0, 12)}`; return { text: `api_key=${s}`, secret: s } },
    () => { const s = `clival-${genId().slice(0, 12)}`; return { text: `--token "${s}" --mode keep`, secret: s } },
    () => { const s = `climl-${genId().slice(0, 12)}`; return { text: `--client-secret="${s}\nline2" --keep`, secret: s } },
    () => { const s = `hdr-${genId().slice(0, 12)}`; return { text: `Authorization: Bearer ${s}`, secret: s } },
    () => { const s = `ck-${genId().slice(0, 12)}`; return { text: `Cookie: sid=${s}; theme=dark`, secret: s } },
    () => { const s = `jc-${genId().slice(0, 12)}`; return { text: `{"Cookie": "id=${s}"}`, secret: s } },
    () => { const s = `urlp-${genId().slice(0, 10)}`; return { text: `https://alice:${s}@example.invalid/x`, secret: s } },
    () => { const s = `pk-${genId().slice(0, 12)}`; return { text: `-----BEGIN PRIVATE KEY-----\n${s}\n-----END PRIVATE KEY-----`, secret: s } },
    () => { const s = `123456`; return { text: `验证码【${s}】`, secret: null, unsafe: true } },
    () => { const s = `s\u212a-proj-${genId().slice(0, 20)}`; return { text: s, secret: null } },
  ]
  const sep = () => pick([' ', '\n', '\r\n', '，', '\t'])
  for (let i = 0; i < TRIALS * 2; i++) {
    const parts = []
    const secrets = []
    let mustBeUnsafe = false
    const count = randInt(1, 4)
    for (let j = 0; j < count; j++) {
      if (maybe(0.55)) parts.push(pick(ORDINARY))
      else {
        const frag = pick(SECRET_FRAGS)()
        parts.push(frag.text)
        if (frag.secret) { secrets.push(frag.secret); mustBeUnsafe = true }
        if (frag.unsafe) mustBeUnsafe = true
      }
    }
    const text = parts.join(sep())
    const actual = redactSecrets(text)
    assert.equal(actual, oracle.redact(text), JSON.stringify({ i, text }))
    assert.equal(safeEpisodeText(text), oracle.safe(text), JSON.stringify({ i, text }))
    assert.equal(redactSecrets(actual), actual, JSON.stringify({ i, actual }))
    for (const secret of secrets) {
      assert.equal(actual.includes(secret), false, JSON.stringify({ i, secret, actual }))
    }
    if (mustBeUnsafe) assert.equal(safeEpisodeText(text), false, JSON.stringify({ i, text }))
  }
  for (const nonStr of [null, undefined, 0, {}, []]) assert.equal(safeEpisodeText(nonStr), false)
})

await runProperty('G2 [8aee957] remainingIdleMs stays bounded and resists clock rollback or invalid timestamps', () => {
  const base = Date.UTC(2026, 11, 30, 10, 0, 0)
  for (let i = 0; i < TRIALS; i++) {
    const delay = pick([0, 1, 1000, 300_000, 3_600_000])
    const offset = randInt(-600_000, 600_000)
    const updatedAt = new Date(base + offset).toISOString()
    const now1 = base + randInt(-600_000, 600_000)
    const now2 = now1 + randInt(0, 600_000)
    const r1 = remainingIdleMs(updatedAt, now1, delay)
    const r2 = remainingIdleMs(updatedAt, now2, delay)
    assert.ok(Number.isFinite(r1) && r1 >= 0 && r1 <= delay)
    assert.ok(Number.isFinite(r2) && r2 >= 0 && r2 <= delay)
    assert.ok(r2 <= r1)
    assert.equal(remainingIdleMs(updatedAt, Date.parse(updatedAt) - 50_000, delay), delay)
  }
  for (const bad of ['', 'not-a-date', '2026-99-99', null, undefined]) {
    assert.equal(remainingIdleMs(bad, base, 300_000), 300_000)
  }
})

await runProperty('G3 [f3c4cdb/5ea4c67/8cc6399] memoryPage preserves order, redaction, chunk round-trip and the public byte budget', () => {
  const secret = 'sk-proj-abcdefghijklmnop1234'
  const zones = EPISODES.zones
  for (let trial = 0; trial < 120; trial++) {
    const count = randInt(1, 25)
    const rows = Array.from({ length: count }, (_, i) => {
      const zone = pick(zones)
      const ownerId = idFrom(100 + (i % 4))
      const id = idFrom(1000 + trial * 100 + i)
      const source = { projectId: 'p' + (i % 2), project: `proj ${secret}`, scratch: maybe(0.2) ? 1 : 0, threadId: 't' + (i % 3), thread: `th ${secret}`, index: i % 5 }
      if (zone !== 'episodes') {
        const updatedAt = `2026-12-${String(randInt(10, 28)).padStart(2, '0')}T0${randInt(0, 9)}:00:00.000Z`
        const baseEntry = { id, zone, revision: 1, updatedAt, evidence: [{ quote: `q ${secret}`, role: pick(['user', 'assistant']) }], workTopics: ['Sync', `t-${secret}`, ' sync '] }
        const entry = zone === 'preferences'
          ? { ...baseEntry, scope: `sc ${secret}`, rule: `rl ${secret}` }
          : zone === 'pitfalls'
            ? { ...baseEntry, scenario: `sn ${secret}`, mistake: `mk ${secret}`, fix: `fx ${secret}` }
            : { ...baseEntry, trigger: `tr ${secret}`, steps: [`st1 ${secret}`, `st2 ${secret}`] }
        return {
          ownerId, source, entry,
          record: { id, zone, revision: 1, topic: `top ${secret}`, action: `act ${secret}`, person: '', place: '', date: null, body: `bd ${secret}` },
        }
      }
      return {
        ownerId, source,
        record: { id, zone: 'episodes', revision: 1, topic: `ep ${secret}`, action: `act ${secret}`, person: `ps ${secret}`, place: `pl ${secret}`, date: '2026-12-28', body: `bd ${secret}`, sourceRole: 'assistant', kind: 'result', confirmation: `cf ${secret}`, workTopics: ['Sync', ' sync '] },
      }
    })
    const large = 512 * 1024
    const single = memoryPage([...rows], 0, large)
    const shuffled = memoryPage(shuffle(rows), 0, large)
    assert.deepEqual(shuffled.items, single.items)
    assert.equal(single.nextOffset, null)
    assert.equal(JSON.stringify(single.items).includes(secret), false)
    assert.deepEqual(single.owners, new Set(rows.map(r => r.ownerId)))

    const chunks = []
    const seenOwners = new Set()
    let offset = 0
    while (offset != null) {
      const page = memoryPage([...rows], offset, 2048)
      assert.ok(page.items.length >= 1)
      assert.ok(Buffer.byteLength(JSON.stringify({ items: page.items, nextOffset: page.nextOffset })) <= 2048)
      if (page.nextOffset != null) assert.ok(page.nextOffset > offset)
      chunks.push(...page.items)
      for (const o of page.owners) seenOwners.add(o)
      offset = page.nextOffset
    }
    assert.deepEqual(chunks, single.items)
    assert.deepEqual(seenOwners, single.owners)
  }
  assert.equal(residentItemCount({ preferences: [1, 2], pitfalls: [3], workflows: [4, 5, 6] }), 6)

  // owners is internal to the host's permission recheck. At a five-digit offset,
  // including it would exceed the budget reserved for the actual response.
  const hugeRows = Array.from({ length: 10002 }, (_, i) => ({
    ownerId: idFrom(1),
    source: { projectId: 'p', project: 'P', threadId: 't', thread: 'T', index: 0 },
    record: { id: idFrom(10000 + i), zone: 'episodes', revision: 1, topic: 'a', action: 'b', person: '', place: '', date: null, body: 'c' },
  }))
  const firstBudget = Buffer.byteLength(JSON.stringify({ items: [], nextOffset: Number.MAX_SAFE_INTEGER })) +
    Buffer.byteLength(JSON.stringify(memoryPage([hugeRows[0]], 0, 4096).items[0]))
  const witness = memoryPage(hugeRows, 10000, firstBudget)
  assert.equal(witness.nextOffset, 10001)
  const { items, nextOffset } = witness
  assert.ok(Buffer.byteLength(JSON.stringify({ items, nextOffset })) <= firstBudget)
  assert.ok(Buffer.byteLength(JSON.stringify(witness)) > firstBudget)
})

await runProperty('G4 [5ea4c67/8cc6399] memoryView conserves counters, canonicalizes topics, preserves #number, and handles locale cache', () => {
  const TOPICS = ['macOS', 'MacOS', 'ｍａｃＯＳ', 'Sync', ' sync ', 'general', 'all', '__proto__', 'constructor', 'toString', '记忆系统', '智能体编排']
  const LOCALES = ['zh-CN', 'en', 'ja', 'fr', 'de', 'es', 'it', 'ko', 'pt', 'ru', 'nl', 'sv', 'pl', 'tr', 'vi', 'th', 'ar', 'hi', undefined]
  for (let i = 0; i < TRIALS; i++) {
    const n = randInt(0, 30)
    const items = Array.from({ length: n }, (_, idx) => {
      const zone = pick([undefined, ...EPISODES.zones])
      const mode = randInt(0, 4)
      const workTopics = mode === 0 ? undefined : mode === 1 ? null : mode === 2 ? [] : mode === 3 ? ['invalid', 42, '   '] : Array.from({ length: randInt(1, 3) }, () => pick(TOPICS))
      return {
        id: `id-${i}-${idx}`,
        zone,
        projectId: pick(['p1', 'p2']),
        project: pick(['Fish', 'Core']),
        threadId: zone === 'episodes' || zone === undefined ? pick(['t1', 't2']) : undefined,
        thread: pick(['主会话', '调试']),
        topic: `主题${idx}`,
        action: pick(['确认', '修改']),
        body: `正文${idx}`,
        workTopics,
        sourceRole: pick([undefined, 'user', 'assistant']),
        kind: maybe(0.3) ? 'result' : undefined,
        confirmation: maybe(0.3) ? '可以' : undefined,
        evidence: maybe() ? [{ quote: `证据${idx}`, role: pick([undefined, 'user', 'assistant']) }] : undefined,
      }
    })
    const filter = {
      project: pick(['', 'p1', 'p2']),
      thread: pick(['', 't1', 't2']),
      zone: pick(['all', ...EPISODES.zones, 'bogus']),
      source: pick(['all', 'user', 'confirmed', 'result', 'assistant', 'unknown']),
      workTopic: pick(['all', 'general', 'unassigned', 'bogus', 'topic:macOS', 'topic: ｍａｃＯＳ ', 'topic:general', 'topic:__proto__']),
      query: pick(['', 'Fish', '#1', `#${Math.max(1, n)}`]),
    }
    const pageSize = pick([1, 2, 5, 20])
    const locale = LOCALES[i % LOCALES.length]
    const quickTopicLimit = pick([0, 2, 6])
    const first = memoryView(items, filter, 0, pageSize, { locale, quickTopicLimit })

    assert.equal(first.zones.preferences + first.zones.pitfalls + first.zones.workflows + first.zones.episodes, first.zones.all)
    assert.equal(first.workTopics.general + first.workTopics.scoped + first.workTopics.unassigned, first.workTopics.all)
    const srcSum = first.totals.user + first.totals.confirmed + first.totals.result + (first.totals.assistant ?? 0) + (first.totals.unknown ?? 0)
    assert.equal(srcSum, first.totals.all)
    const topicKeys = [...first.workTopics.topics.keys()].map(workTopicKey)
    assert.equal(new Set(topicKeys).size, topicKeys.length)
    assert.equal(new Set(first.workTopics.quickTopics.map(([name]) => workTopicKey(name))).size, first.workTopics.quickTopics.length)

    const allRows = []
    for (let p = 0; p < first.pages; p++) {
      const pageView = memoryView(items, filter, p, pageSize, { locale, quickTopicLimit })
      assert.equal(pageView.current, p)
      allRows.push(...pageView.rows)
    }
    assert.equal(allRows.length, first.total)
    for (const row of allRows) {
      assert.equal(items[row.number - 1], row.item)
      assert.equal(row.workTopic.scope, workTopicInfoOf(row.item).scope)
    }

    const v1 = memoryView(items, { ...filter, workTopic: 'topic:macOS' }, 0, 20, { locale, quickTopicLimit })
    const v2 = memoryView(items, { ...filter, workTopic: 'topic: ｍａｃＯＳ ' }, 0, 20, { locale, quickTopicLimit })
    assert.equal(normalizeWorkTopicFilter('topic:MacOS'), workTopicFilterValue('ｍａｃＯＳ'))
    assert.equal(v1.total, v2.total)
    assert.deepEqual(v1.rows.map(r => r.item.id), v2.rows.map(r => r.item.id))
    assert.deepEqual([...v1.workTopics.topics.entries()], [...v2.workTopics.topics.entries()])
    assert.equal(v1.workTopics.activeMissingTopic, v2.workTopics.activeMissingTopic)
  }
})

await runProperty('G5 [8aee957/096c31b] consumeEpisodeEvent keeps UTF-16 chunks valid, blocks boundary secrets, deduplicates, and honors abort', async () => {
  const { batchChars, maxPerMessage } = EPISODES
  for (let i = 0; i < 30; i++) {
    const cleanText = '甲'.repeat(batchChars - 1) + '🐟' + '乙'.repeat(batchChars - 2) + '\n' + '丙'.repeat(randInt(1, 200))
    const secretText = 'x'.repeat(batchChars - 6) + ' API_KEY=fixture-secret ' + 'y'.repeat(100)
    const event = { sessionId: 's', epoch: String(i), messages: [{ id: 'a', text: cleanText }, { id: 'b', text: secretText }] }
    const received = []
    let through = null
    const commits = []
    await consumeEpisodeEvent(event, {
      signal: new AbortController().signal,
      enabled: () => true,
      store: {
        snapshot: () => ({ generation: '1'.repeat(32), through }),
        form(_, nextThrough, inputs, cursor) {
          assert.equal(cursor, through)
          assert.ok(inputs.length <= maxPerMessage * 2)
          through = nextThrough
          return { generation: '1'.repeat(32), through, records: [] }
        },
      },
      extract: parts => {
        for (const p of parts) {
          assert.ok(isWellFormedText(p.text))
          assert.ok(p.text.length <= batchChars)
          assert.equal(p.text.includes('fixture-secret'), false)
          received.push(p.text)
        }
        return parts.flatMap(p => Array.from({ length: maxPerMessage + 2 }, (_, k) => ({
          sourceId: p.sourceId, topic: 't', action: 'a', body: k < 2 ? 'dup' : `b-${k}`,
        })))
      },
      onCommit(_, batch) { commits.push(...batch.map(b => b.id)) },
    })
    assert.equal(received.join(''), cleanText)
    assert.equal(through, sourceKey(event, event.messages[1]))
    assert.deepEqual(commits, ['a', 'b'])
  }

  // Abort after store.form must trigger onInterruptedWrite instead of onCommit.
  const controller = new AbortController()
  let committed = false, interrupted = false
  await consumeEpisodeEvent(
    { sessionId: 's', epoch: 'e', messages: [{ id: 'm1', text: '普通消息' }] },
    {
      signal: controller.signal,
      enabled: () => true,
      store: {
        snapshot: () => ({ generation: '1'.repeat(32), through: null }),
        form() { controller.abort(); return { generation: '1'.repeat(32), through: '2'.repeat(32), records: [{ id: 'x' }] } },
      },
      extract: () => [],
      onCommit() { committed = true },
      onInterruptedWrite() { interrupted = true },
    },
  )
  assert.equal(committed, false)
  assert.equal(interrupted, true)
})

await runProperty('G6 [8aee957/5ea4c67/8cc6399] episode store op sequences and turn access enforce isolation, revocation, and stale guards', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cf-mem-props-')))
  try {
    const owner = genId()
    const resources = { paths: { home: root }, work: true }
    const store = createEpisodeStore(resources, owner)
    const resident = createResidentStore(resources, genId())
    let snap = store.snapshot()
    const live = new Map()
    for (let step = 0; step < 60; step++) {
      const op = pick(['form', 'confirm', 'forget', 'correct', 'bad-gen'])
      const ids = [...live.keys()]
      if (op === 'form' || !ids.length) {
        const src = genId()
        const body = `事实${step}`
        const res = store.form(snap.generation, null, [{ sourceId: src, topic: `主题${step}`, action: '记录', body }])
        const savedId = res.value[0]
        assert.ok(savedId)
        snap = res
        live.set(savedId, body)
      } else if (op === 'bad-gen') {
        assert.throws(() => store.form(genId(), null, [{ sourceId: genId(), topic: '错', action: '写', body: '错' }]), /STALE_EPISODE/)
      } else if (op === 'confirm' && ids.length >= 2) {
        const a = pick(ids), b = ids.find(x => x !== a)
        const docA = snap.records.find(r => r.id === a), docB = snap.records.find(r => r.id === b)
        snap = store.change(snap.generation, a, docA.revision, { type: 'confirm', prior: b, priorRevision: docB.revision, basis: genId(), quote: '关联' })
        assert.equal(snap.records.find(r => r.id === a).prior?.id, b)
      } else if (op === 'correct') {
        const target = pick(ids)
        const doc = snap.records.find(r => r.id === target)
        const body = `修正${step}`
        snap = store.change(snap.generation, target, doc.revision, { type: 'correct', basis: genId(), input: { topic: `新${step}`, action: '改', body } })
        live.set(target, body)
      } else if (op === 'forget') {
        const target = pick(ids)
        const doc = snap.records.find(r => r.id === target)
        const oldGen = snap.generation
        snap = store.change(snap.generation, target, doc.revision, { type: 'forget' })
        live.delete(target)
        assert.notEqual(snap.generation, oldGen)
        assert.throws(() => store.form(oldGen, null, []), /STALE_EPISODE/)
        for (const r of snap.records) assert.notEqual(r.prior?.id, target)
      }
      assert.equal(snap.records.length, live.size)
      assert.equal(new Set(snap.records.map(r => r.id)).size, live.size)
    }

    // Read-only collection read sees pending deletion immediately without rewriting control file.
    const [victim] = live.keys()
    const controlPath = join(root, EPISODES.workRoot, owner, EPISODES.control)
    const rawControl = JSON.stringify({ generation: snap.generation, pending: victim })
    writeFileSync(controlPath, rawControl, { mode: 0o600 })
    const roRows = readEpisodeCollections(resources, [owner])
    assert.equal(roRows.some(r => r.record.id === victim), false)
    assert.equal(readFileSync(controlPath, 'utf8'), rawControl)
    const recovered = store.snapshot()
    assert.equal(recovered.records.length, live.size - 1)
    assert.equal(JSON.parse(readFileSync(controlPath, 'utf8')).pending, null)
    assert.equal(store.clear().records.length, 0)
    assert.deepEqual(readdirSync(join(root, EPISODES.workRoot, owner, EPISODES.records)), [])

    // Resident store ignores stale classify and keeps read/write disabled when active() is false.
    let active = true
    const gated = createResidentStore(resources, genId(), () => active)
    const added = gated.apply([{ op: 'add', zone: 'preferences', scope: '规则', rule: '保持最小', evidence: [{ quote: '保持最小', role: 'user' }] }])
    const item = added.doc.preferences[0]
    assert.equal(gated.classify([{ zone: 'preferences', id: item.id, expectedRevision: 99, workTopics: ['同步'] }]).applied, 0)
    assert.equal(gated.classify([{ zone: 'preferences', id: item.id, expectedRevision: item.revision, workTopics: ['同步'] }]).applied, 1)
    assert.equal(gated.classify([{ zone: 'preferences', id: item.id, expectedRevision: item.revision + 1, workTopics: [] }]).applied, 0)
    active = false
    assert.equal(gated.read().preferences.length, 0)
    assert.throws(() => gated.apply([]), /EPISODE_DISABLED/)
    assert.ok(existsSync(join(root, EPISODES.workResidentRoot)))
    resident.clear()

    // Turn access enforces search-first, skip lock, and immediate revocation.
    let allowed = true
    const fakeStore = {
      ownerId: owner,
      snapshot: () => ({ generation: 'g', records: [] }),
      audit: () => [],
      form: () => ({ generation: 'g', records: [], value: [genId()] }),
      change: () => ({ generation: 'g', records: [] }),
    }
    const turn = createEpisodeTurn({
      text: '保留这段原话', sourceId: genId(), sourceRole: 'user', signal: new AbortController().signal,
      enabled: () => allowed, current: () => fakeStore, markHandled() {},
      lookup: () => [{ store: fakeStore, generation: 'g', record: { id: idFrom(77), revision: 1, topic: '原话', action: '记', person: '', place: '', date: null, body: '保留这段原话', relation: 'unknown' } }],
    })
    assert.equal((await turn('memory_forget', { id: idFrom(77), revision: 1, quote: '原话' })).error, 'SEARCH_FIRST')
    await turn('memory_search', { subject: '原话' })
    assert.ok((await turn('memory_skip', {})).ok)
    assert.equal((await turn('memory_write', { topic: '原话', action: '记', body: '保留这段原话' })).error, 'EPISODE_EXCLUDED')
    allowed = false
    assert.equal((await turn('memory_history', { id: idFrom(77), revision: 1 })).error, 'EPISODE_DISABLED')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  }
})

if (!process.exitCode) {
  console.log(`memory group properties: 6/6 passed (seed=${SEED}, trials=${TRIALS})`)
}
