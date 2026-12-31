import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { modelDisplayNames } from '../../providers/algorithms/display-names.ts'
import { packCatalogs, unpackCatalogs } from '../../providers/algorithms/catalog-wire.ts'
import {
  apiId,
  catalogModels,
  connectionNames,
  conversationId,
  editCatalog,
  safeCompanionConfig,
  supportsChat,
  validApiModel,
} from '../../providers/algorithms/catalog.ts'
import { containsCredential, credentialFilter } from '../../providers/algorithms/credential-filter.ts'
import { apiConnections } from '../../providers/api.ts'
import { openDatabase } from '../database.ts'
import { openWorkspace } from '../store.ts'
import { providerSettings } from '../provider-settings.ts'
import {
  argumentsOf,
  authIssue,
  defaults,
  driverOf,
  effective,
  providerId,
  providerModels,
  providerNames,
  runtimeEnvironment,
  suggestInstance,
} from '../algorithms/provider-settings.ts'
import { cleanGeneration, codexMemoryRoute, generationPrompt } from '../algorithms/text-generation.ts'
import { agyModels, catalogRows, cursorModels, grokModels } from '../models.ts'
import { deepseekKey } from '../provider-credentials.ts'
import { generatorEndpoint } from '../text-api.ts'

const SEED = 0x20261230

function makeRng(seed) {
  let s = seed | 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    const t = Math.imul(s ^ (s >>> 15), 1 | s)
    return (((t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t) >>> 0) / 4294967296
  }
}

const pick = (r, list) => list[Math.floor(r() * list.length)]
const randInt = (r, min, max) => min + Math.floor(r() * (max - min + 1))

function shuffle(r, list) {
  const out = list.slice()
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function fakeUuid(r) {
  const hex = () => Math.floor(r() * 16).toString(16)
  const seg = n => Array.from({ length: n }, hex).join('')
  return `${seg(8)}-${seg(4)}-${seg(4)}-${seg(4)}-${seg(12)}`
}

// Independent naive oracle for containsCredential
function oracleContainsCredential(text, secret) {
  if (!secret || typeof text !== 'string' || !text.includes(secret)) return false
  if (secret.length >= 4) return true
  const re = new RegExp(`(?<![a-z0-9])${escapeRe(secret)}(?![a-z0-9])`, 'i')
  return re.test(text)
}

// Independent naive O(N^2) oracle for connectionNames
function oracleConnectionNames(rows) {
  const label = row => row.name || (Object.hasOwn(providerNames, row.id) ? providerNames[row.id] : row.id)
  const counts = new Map()
  for (const row of rows) counts.set(label(row), (counts.get(label(row)) || 0) + 1)
  return rows.map(row => {
    const name = label(row)
    if (counts.get(name) < 2) return row
    const suffix = apiId(row.id) ? row.id.slice(0, 12) : row.id
    const unique = !rows.some(other => other !== row && other.id.startsWith(suffix) && label(other) === name)
    return { ...row, displayName: name + ' · ' + (unique ? suffix : row.id) }
  })
}

// Independent naive oracle for argumentsOf
function oracleArgumentsOf(value) {
  const args = []
  let quote
  let escape = false
  let word = null
  for (const c of value.trim()) {
    if (escape) { word = (word ?? '') + c; escape = false }
    else if (c === '\\' && quote !== "'") escape = true
    else if (quote && quote === c) quote = null
    else if (!quote && (c === '"' || c === "'")) { quote = c; word ??= '' }
    else if (!quote && /\s/.test(c)) { if (word != null) args.push(word); word = null }
    else word = (word ?? '') + c
  }
  if (quote || escape) throw new Error('启动参数中的引号或转义未结束。')
  if (word != null) args.push(word)
  return args
}

// Independent naive O(N*H) oracle for providerModels
function oracleProviderModels(config, reported) {
  const known = new Set(reported.map(m => m.id))
  const rows = [...reported, ...config.customModels.filter(m => !known.has(m.id)).map(m => ({ ...m, custom: true }))]
  const favorite = new Set(config.favorites)
  const rank = new Map(config.modelOrder.map((id, i) => [id, i]))
  const group = row => row.favorite ? 0 : row.hidden ? 2 : 1
  return modelDisplayNames(rows.map(row => ({
    ...row,
    ...(!row.custom && Object.hasOwn(config.labels || {}, row.id) && { name: config.labels[row.id] }),
    ...(favorite.has(row.id) && { favorite: true }),
    ...(!row.custom && config.hidden.includes(row.id) && { hidden: true }),
  }))).sort((a, b) => group(a) - group(b) || (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
}

// Independent naive oracle for catalogModels
function oracleCatalogModels(config, ids) {
  const ranks = new Map((config.modelOrder || []).map((id, index) => [id, index]))
  const favorites = new Set(config.favorites)
  const hidden = new Set(config.hidden)
  return modelDisplayNames(ids.map(id => ({
    id,
    name: (Object.hasOwn(config.labels || {}, id) && config.labels[id]) || id,
    ...(favorites.has(id) && { favorite: true }),
    ...(hidden.has(id) && { hidden: true }),
  }))).sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite) || (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity))
}

test('property: containsCredential and cross-frame credentialFilter match oracle and never leak secrets', () => {
  const r = makeRng(SEED)
  const alphabet = ['a', 'b', 'k', '0', '9', '_', '-', '.', '/', ' ', ':', '"', '\\', '*', '?', '(', ')', '中', '🐟']
  const randStr = (min, max) => Array.from({ length: randInt(r, min, max) }, () => pick(r, alphabet)).join('')

  for (let i = 0; i < 400; i++) {
    const secret = i % 10 === 0 ? '' : randStr(1, i % 3 === 0 ? 3 : 8)
    const base = randStr(0, 24)
    const text = r() < 0.5 ? base : base.slice(0, randInt(r, 0, base.length)) + secret + base.slice(randInt(r, 0, base.length))
    assert.equal(containsCredential(text, secret), oracleContainsCredential(text, secret), `trial=${i} secret=${JSON.stringify(secret)} text=${JSON.stringify(text)}`)
  }
  assert.equal(containsCredential(null, 'secret'), false)
  assert.equal(containsCredential(123, '123'), false)
  assert.equal(containsCredential('work', 'k'), false)
  assert.equal(containsCredential('k', 'k'), true)
  assert.equal(containsCredential('token=k;', 'k'), true)

  // Streaming chunk-split properties
  for (let i = 0; i < 150; i++) {
    const secret = i % 2 === 0 ? fakeUuid(r) : randStr(4, 12)
    const prefix = 'safe-' + randStr(0, 12).replaceAll(secret, 'X')
    const suffix = '-end-' + randStr(0, 12).replaceAll(secret, 'Y')
    const clean = (prefix + suffix).replaceAll(secret, 'Z')

    // Clean string split at arbitrary chunk sizes (including 0-length chunks)
    const chunks = []
    let pos = 0
    while (pos < clean.length) {
      const step = randInt(r, 0, 5)
      chunks.push(clean.slice(pos, pos + step))
      pos += step
    }
    const seen = []
    let lastFull = ''
    const flt = credentialFilter(secret, (delta, full) => {
      seen.push(delta)
      lastFull = full
      if (i % 7 === 0) throw new Error('listener error must not abort')
    })
    for (const c of chunks) flt.write(c)
    flt.finish({ content: clean })
    assert.equal(seen.join(''), clean)
    assert.equal(lastFull, clean)

    // Secret split across random boundaries must throw and never emit the secret
    const leaked = prefix + secret + suffix
    const splitAt = randInt(r, prefix.length, prefix.length + secret.length)
    const leakedChunks = [leaked.slice(0, splitAt), leaked.slice(splitAt, splitAt + 1), leaked.slice(splitAt + 1)]
    const emitted = []
    const leakFilter = credentialFilter(secret, delta => emitted.push(delta))
    assert.throws(() => {
      for (const c of leakedChunks) leakFilter.write(c)
      leakFilter.finish({})
    }, /凭据/)
    assert.equal(emitted.join('').includes(secret), false)

    // Secret inside tool call fields must be caught at finish
    const field = pick(r, ['id', 'name', 'arguments'])
    const call = { id: 'c1', function: { name: 'fn', arguments: '{}' } }
    if (field === 'id') call.id = 'x-' + secret
    else call.function[field] = 'x-' + secret
    assert.throws(() => credentialFilter(secret).finish({ tool_calls: [call] }), /凭据/)
    assert.equal(credentialFilter(secret).redact(`a=${secret}&b=${secret}`), 'a=••••&b=••••')
    assert.equal(credentialFilter(secret).redact(42), 42)
  }

  // Short secret boundary split across chunks: 'a' + 'bc' with secret 'ab' is clean
  const shortDeltas = []
  const shortFilter = credentialFilter('ab', d => shortDeltas.push(d))
  shortFilter.write('a')
  shortFilter.write('bc')
  shortFilter.finish({})
  assert.equal(shortDeltas.join(''), 'abc')
})

test('property: catalogModels, editCatalog, connectionNames, and prototype-safety invariants', () => {
  const r = makeRng(SEED)
  const specialIds = ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'alpha', 'beta', 'gamma', 'delta']

  for (let i = 0; i < 120; i++) {
    const ids = shuffle(r, specialIds).slice(0, randInt(r, 1, specialIds.length))
    const labels = {}
    for (const id of ids) {
      if (r() < 0.5) {
        const label = pick(r, ['同名', '常用', 'other', id])
        Object.defineProperty(labels, id, { value: label, enumerable: true, writable: true, configurable: true })
      }
    }
    const config = {
      labels,
      favorites: shuffle(r, ids).slice(0, randInt(r, 0, ids.length)),
      hidden: shuffle(r, ids).slice(0, randInt(r, 0, ids.length)),
      modelOrder: shuffle(r, [...ids, 'stale-id']).slice(0, randInt(r, 0, ids.length + 1)),
    }
    const actual = catalogModels(config, ids)
    const expected = oracleCatalogModels(config, ids)
    assert.deepEqual(actual, expected)
    assert.equal(actual.length, ids.length)
    assert.equal(Object.prototype.polluted, undefined)

    // Favorites strictly precede non-favorites
    const firstNonFav = actual.findIndex(m => !m.favorite)
    if (firstNonFav !== -1) {
      assert.equal(actual.slice(firstNonFav).some(m => m.favorite), false)
    }

    // Operation sequence on editCatalog
    let curIds = ids.slice()
    let curCfg = { ...config, labels: { ...config.labels } }
    for (let step = 0; step < 8; step++) {
      const action = pick(r, ['hideAll', 'showAll', 'add', 'remove', 'rename', 'move', 'show', 'hide', 'star', 'unstar'])
      const target = action === 'add' ? 'new-' + step : pick(r, [...curIds, 'missing'])
      const offset = pick(r, [-1, 1, 2])
      const name = r() < 0.3 ? target : pick(r, ['重命名', '同名'])
      const beforeJson = JSON.stringify({ curIds, curCfg })
      const patch = editCatalog(curIds, curCfg, { action, id: target, name, offset })
      assert.equal(JSON.stringify({ curIds, curCfg }), beforeJson, 'editCatalog must not mutate inputs')
      assert.equal(Object.prototype.polluted, undefined)
      if (!patch) continue
      if (action === 'move') {
        const order = oracleCatalogModels(curCfg, curIds).map(m => m.id)
        const idx = order.indexOf(target)
        assert.ok(idx + offset >= 0 && idx + offset < curIds.length)
        order.splice(idx, 1)
        order.splice(idx + offset, 0, target)
        assert.deepEqual(patch, { modelOrder: order })
      }
      if (action === 'rename' && name === target && Object.hasOwn(patch.labels, target)) {
        assert.fail('rename to id must delete own label property')
      }
      if (action === 'hideAll') {
        assert.deepEqual(patch.hidden, curIds)
        assert.notEqual(patch.hidden, curIds, 'hideAll must return a copy')
      }
      if (patch.models) curIds = patch.models
      if (patch.labels) curCfg = { ...curCfg, labels: patch.labels }
      if (patch.hidden) curCfg = { ...curCfg, hidden: patch.hidden }
      if (patch.favorites) curCfg = { ...curCfg, favorites: patch.favorites }
      if (patch.modelOrder) curCfg = { ...curCfg, modelOrder: patch.modelOrder }
    }
  }

  // connectionNames matches O(N^2) oracle across colliding API prefixes and non-API IDs
  for (let i = 0; i < 120; i++) {
    const sharedPrefix = fakeUuid(r).slice(0, 8)
    const rows = Array.from({ length: randInt(r, 0, 14) }, (_, j) => {
      const kind = pick(r, ['api-shared', 'api-uniq', 'codex', 'nonapi', 'proto'])
      const id = kind === 'api-shared'
        ? `api.${sharedPrefix}-${fakeUuid(r).slice(9)}`
        : kind === 'api-uniq'
          ? `api.${fakeUuid(r)}`
          : kind === 'codex'
            ? (j % 2 === 0 ? 'codex' : `codex.${j}`)
            : kind === 'proto'
              ? pick(r, ['constructor', 'toString', '__proto__'])
              : (r() < 0.5 ? 'foo' : 'foobar')
      const name = pick(r, ['', '同名', 'Codex', 'Alpha', 'Beta'])
      return { id, name }
    })
    assert.deepEqual(connectionNames(rows), oracleConnectionNames(rows))
  }

  // Guards
  assert.equal(apiId('api.' + fakeUuid(r)), true)
  assert.equal(apiId('api.' + fakeUuid(r).toUpperCase()), false)
  assert.equal(apiId('codex'), false)
  assert.equal(conversationId('codex.lab'), true)
  assert.equal(conversationId('api.' + fakeUuid(r)), true)
  assert.equal(conversationId('claude'), false)
  assert.equal(supportsChat('compatible'), true)
  assert.equal(supportsChat('openai'), true)
  assert.equal(supportsChat('anthropic'), false)
  assert.equal(validApiModel('__proto__', 32), true)
  assert.equal(validApiModel('bad id', 32), false)
  assert.equal(validApiModel('a\ud800b', 32), false)
  assert.equal(validApiModel('x'.repeat(33), 32), false)
  const units = ['a', '\ud800', '\udbff', '\udc00', '\udfff']
  for (let i = 0; i < 200; i++) {
    const s = Array.from({ length: randInt(r, 1, 6) }, () => pick(r, units)).join('')
    assert.equal(validApiModel(s, 32), s.isWellFormed(), `surrogate=${JSON.stringify(s)}`)
  }
  assert.equal(safeCompanionConfig({ driver: 'codex', environment: [] }), true)
  assert.equal(safeCompanionConfig({ driver: 'codex', environment: [{ name: 'A' }] }), false)
  assert.equal(safeCompanionConfig({ driver: 'codex', launchArgs: '--x', environment: [] }), false)
  assert.equal(safeCompanionConfig({ driver: 'agy', environment: [] }), false)
})

test('property: packCatalogs/unpackCatalogs round-trip and v50 native pipe bound', () => {
  const r = makeRng(SEED)
  for (let i = 0; i < 80; i++) {
    const ids = Array.from({ length: randInt(r, 1, 16) }, (_, j) => pick(r, ['__proto__', 'constructor', `m-${j}`, `vendor/m-${j}`]))
    const uniqIds = [...new Set(ids)]
    const labels = {}
    for (const id of uniqIds) {
      if (r() < 0.4) Object.defineProperty(labels, id, { value: pick(r, ['dup', 'alias-' + id, id]), enumerable: true, writable: true, configurable: true })
    }
    const config = {
      labels,
      favorites: shuffle(r, uniqIds).slice(0, randInt(r, 0, uniqIds.length)),
      hidden: shuffle(r, uniqIds).slice(0, randInt(r, 0, uniqIds.length)),
      modelOrder: shuffle(r, uniqIds),
    }
    const catalog = catalogModels(config, uniqIds)
    const entry = { id: 'api.' + fakeUuid(r), models: uniqIds, catalog, name: 'conn' }

    const genPacket = { data: { generators: [entry] } }
    const unpackedGen = unpackCatalogs(packCatalogs(genPacket))
    assert.deepEqual(unpackedGen.data.generators[0].models, uniqIds)
    assert.deepEqual(unpackedGen.data.generators[0].catalog, catalog)

    const stateEntry = { driver: 'api', name: 'conn', models: catalog }
    const cliEntry = { driver: 'codex', name: 'Codex', models: [{ id: 'c1', name: 'C1' }] }
    const statePacket = { state: { providers: { 'api.1': stateEntry, codex: cliEntry } } }
    const unpackedState = unpackCatalogs(packCatalogs(statePacket))
    assert.deepEqual(unpackedState.state.providers['api.1'].models, catalog)
    assert.equal(unpackedState.state.providers.codex, cliEntry)

    // Unpacked entry without modelRows is returned unchanged
    assert.equal(unpackCatalogs(genPacket).data.generators[0], entry)
  }

  // Extra flag preservation matches original semantics: dropped iff name===id && !hidden && !favorite
  const extraPacket = {
    data: {
      generators: [{
        models: ['a', 'b'],
        catalog: [
          { id: 'a', name: 'a', hidden: false, favorite: false, extra: 1 },
          { id: 'b', name: 'B', hidden: false, favorite: false, extra: 2 },
        ],
      }],
    },
  }
  const packed = packCatalogs(extraPacket)
  assert.deepEqual(packed.data.generators[0].modelRows, ['a', { id: 'b', name: 'B', hidden: false, favorite: false, extra: 2 }])

  // v50 upper-bound directory fits under native response pipe limit
  const bigIds = Array.from({ length: 1350 }, (_, i) => 'x'.repeat(238) + i)
  const bigCatalog = catalogModels({}, bigIds)
  const bigPacket = { state: { providers: { 'api.big': { driver: 'api', name: 'big', models: bigCatalog } } } }
  const rawBytes = Buffer.byteLength(JSON.stringify(bigPacket))
  const packedBytes = Buffer.byteLength(JSON.stringify(packCatalogs(bigPacket)))
  assert.ok(packedBytes < rawBytes)
  assert.ok(packedBytes <= DESKTOP.work.maxResponseBytes)
})

test('property: argumentsOf, providerModels, driverOf, suggestInstance, authIssue, and runtimeEnvironment', () => {
  const r = makeRng(SEED)
  const tokens = ['a', 'b', ' ', '\t', '\n', '\u00a0', "'", '"', '\\', '=', '$', '(', ')', '🐟', '-', 'flag']
  for (let i = 0; i < 300; i++) {
    const raw = Array.from({ length: randInt(r, 0, 24) }, () => pick(r, tokens)).join('')
    let expected, expErr = null
    try { expected = oracleArgumentsOf(raw) } catch (e) { expErr = e.message }
    if (expErr !== null) assert.throws(() => argumentsOf(raw), err => err.message === expErr)
    else assert.deepEqual(argumentsOf(raw), expected, `raw=${JSON.stringify(raw)}`)
  }

  // Round-trip double-quoted safe args
  for (let i = 0; i < 100; i++) {
    const args = Array.from({ length: randInt(r, 0, 8) }, () =>
      Array.from({ length: randInt(r, 0, 10) }, () => pick(r, ['a', ' ', '"', '\\', "'", '$(x)', '🐟', '-'])).join(''))
    const encoded = args.map(a => '"' + a.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"').join(' ')
    assert.deepEqual(argumentsOf(encoded), args)
  }

  // providerModels matches naive O(N*H) oracle
  const modelIds = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'c1', 'c2']
  for (let i = 0; i < 150; i++) {
    const reported = shuffle(r, modelIds).slice(0, randInt(r, 0, 6)).map(id => ({
      id,
      name: pick(r, [id, 'dup', 'Model ' + id]),
      ...(r() < 0.15 && { custom: true }),
    }))
    const labels = {}
    for (const id of modelIds) if (r() < 0.4) labels[id] = pick(r, ['dup', 'L-' + id])
    const config = {
      customModels: shuffle(r, modelIds).slice(0, randInt(r, 0, 5)).map(id => ({ id, name: pick(r, ['dup', 'C-' + id]) })),
      favorites: shuffle(r, modelIds).slice(0, randInt(r, 0, 4)),
      hidden: shuffle(r, modelIds).slice(0, randInt(r, 0, 4)),
      modelOrder: shuffle(r, modelIds).slice(0, randInt(r, 0, 6)),
      labels,
    }
    assert.deepEqual(providerModels(config, reported), oracleProviderModels(config, reported))
  }

  // driverOf / providerId / suggestInstance / effective / authIssue / runtimeEnvironment
  for (const input of [undefined, null, '', 'codex', 'codex.lab', 'codex.a.b', '.dot']) {
    assert.equal(driverOf(input), input?.split('.')[0])
  }
  assert.equal(providerId('constructor'), false)
  assert.equal(providerId('__proto__'), false)
  assert.equal(providerId('codex.Lab_1-2'), true)
  assert.equal(providerId('codex.a.b'), false)
  assert.equal(providerId('Codex'), false)
  const existing = [{ id: 'codex.lab' }, { id: 'codex.lab-2' }]
  assert.equal(suggestInstance('codex', 'Lab!', existing, 64), 'lab-3')
  assert.equal(suggestInstance('codex', '!!!', [], 64), 'codex')
  assert.equal(effective({ enabled: false, overrides: { p1: true } }, 'p1'), true)
  assert.equal(effective({ enabled: true, overrides: { p1: false } }, 'p1'), false)
  assert.equal(effective({ enabled: false, overrides: {} }, 'p1'), false)

  for (const authMethod of ['oauth-personal', 'oauth-business', 'gemini-api-key', 'agent-platform']) {
    for (const hasKey of [false, true]) {
      for (const gcp of [false, true]) {
        const issue = authIssue({ authMethod, hasKey, gcpProject: gcp ? 'p' : '', gcpLocation: gcp ? 'l' : '' })
        const env = runtimeEnvironment(
          { driver: 'agy', authMethod, gcpProject: gcp ? 'p' : '', gcpLocation: gcp ? 'l' : '', environment: [{ name: 'FOO', value: 'bar' }] },
          { apiKey: 'sk-test' },
        )
        if (authMethod === 'gemini-api-key') {
          assert.equal(issue === '', hasKey)
          assert.equal(env.GEMINI_API_KEY, 'sk-test')
          assert.equal(env.GOOGLE_API_KEY, undefined)
        } else if (authMethod === 'agent-platform') {
          assert.equal(issue === '', hasKey || gcp)
          assert.equal(env.GOOGLE_GENAI_USE_VERTEXAI, 'true')
          assert.equal(env.GOOGLE_API_KEY, 'sk-test')
        } else if (authMethod === 'oauth-business') {
          assert.equal(issue === '', gcp)
          assert.equal(env.GEMINI_API_KEY, undefined)
          assert.equal(env.GOOGLE_API_KEY, undefined)
        } else {
          assert.equal(issue, '')
          assert.equal(env.GEMINI_API_KEY, undefined)
        }
        assert.equal(env.FOO, 'bar')
      }
    }
  }
})

test('property: text-generation algorithms, model parsers, endpoint validation, and credential filtering', () => {
  // codexMemoryRoute rejects mismatched quotes, extra flags, undefined values
  for (const bad of [
    ['--config', undefined],
    ['-c', 'model_provider="team\''],
    ['--config=model_provider=\'team"'],
    ['--config', 'model_provider=team', '--extra'],
    ['--profile', 'team'],
  ]) {
    assert.throws(() => codexMemoryRoute(bad), /启动参数/)
  }
  assert.deepEqual(codexMemoryRoute(['--config=model_provider="team.v2"']), ['--config', 'model_provider="team.v2"'])

  // generationPrompt guards prototype keys, lone surrogates, and speech cap
  assert.equal(generationPrompt('__proto__', 'hi', 100), undefined)
  assert.equal(generationPrompt('constructor', 'hi', 100), undefined)
  assert.equal(generationPrompt('speech', 'x'.repeat(11), 10), undefined)
  const prompt = generationPrompt('title', 'a\ud800b', 100)
  const jsonPart = prompt.split('\n\n').at(-1)
  assert.equal(JSON.parse(jsonPart), 'a\ufffdb')

  // cleanGeneration allows \t\n\r, rejects other controls and fences (except memory)
  assert.equal(cleanGeneration('title', '  "Hello"\nIgnored  ', 100), 'Hello')
  assert.equal(cleanGeneration('title', '```json\n{}\n```', 100), undefined)
  assert.equal(cleanGeneration('memory', '```json\n{}\n```', 100), '```json\n{}\n```')
  assert.equal(cleanGeneration('memory', 'ok\x07bad', 100), undefined)
  assert.equal(cleanGeneration('memory', 'a\tb\nc\rd', 100), 'a\tb\nc\rd')

  // Model parsers & cache whitelist
  assert.deepEqual(cursorModels('\x1b[32mauto (default)\x1b[0m\nvendor/m-1 - Fancy\nnoise'), [
    { id: 'auto', name: 'auto', isDefault: true },
    { id: 'vendor/m-1', name: 'Fancy' },
  ])
  assert.deepEqual(grokModels('* grok-3 (default)\n- grok-4\ninvalid'), [
    { id: 'grok-3', name: 'grok-3', isDefault: true },
    { id: 'grok-4', name: 'grok-4' },
  ])
  assert.equal(catalogRows('codex', [{ id: 'a', name: 'A' }, { id: 'a', name: 'Dup' }]), undefined)
  assert.equal(catalogRows('agy', [{ id: 'm-high', name: 'M (High)' }])[0].familyId, 'm')
  assert.equal(agyModels('m\tM\nm-high\tM (High)')[1].familyId, undefined)

  // generatorEndpoint boundaries
  assert.equal(generatorEndpoint('openai', 'http://evil.invalid'), DESKTOP.work.textGeneration.endpoints.openai)
  assert.equal(generatorEndpoint('compatible', 'https://example.test/v1///'), 'https://example.test/v1')
  assert.equal(generatorEndpoint('compatible', 'http://localhost:8080/v1/'), 'http://localhost:8080/v1')
  assert.equal(generatorEndpoint('compatible', 'http://[::1]:8080/v1'), 'http://[::1]:8080/v1')
  for (const bad of [
    'http://192.0.2.1/v1',
    'https://user:pass@example.test/v1',
    'https://example.test/v1?key=1',
    'https://example.test/v1#frag',
    'ftp://example.test/v1',
  ]) {
    assert.throws(() => generatorEndpoint('compatible', bad))
  }
  assert.equal(generatorEndpoint('compatible', 'http://192.0.2.1/v1', true), 'http://192.0.2.1/v1')

  // deepseekKey ignores non-refs indented entries and mismatched DEEPSEEK_BASE_URL origin
  const root = mkdtempSync(join(tmpdir(), 'cf-b4-cred-'))
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    writeFileSync(join(root, DESKTOP.files.dshCredentials), [
      'other:',
      '  DEEPSEEK_API_KEY: wrong-key',
      'refs:',
      '  DEEPSEEK_API_KEY: "official-key" # comment',
    ].join('\n'), { mode: 0o600 })
    assert.equal(deepseekKey({ env: { DSH_HOME: root } }), 'official-key')
    assert.equal(deepseekKey({ env: { DSH_HOME: root, DEEPSEEK_BASE_URL: 'https://proxy.invalid/v1' } }), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('property: SQLite apiConnections isolation, credential guards, and providerSettings constructor env guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-b4-db-'))
  const database = openDatabase(dir)
  try {
    const api = apiConnections({ db: database.db, directory: dir, transaction: database.transaction })
    const secret = 'sk-' + randomUUID()
    // Rejects secret inside name, endpoint, model ID, or label
    await assert.rejects(() => api.connect({ kind: 'compatible', name: secret, endpoint: 'https://example.test/v1', key: secret, models: ['m'] }, AbortSignal.timeout(5000)))
    await assert.rejects(() => api.connect({ kind: 'compatible', name: 'ok', endpoint: 'https://example.test/' + secret, key: secret, models: ['m'] }, AbortSignal.timeout(5000)))
    await assert.rejects(() => api.connect({ kind: 'compatible', name: 'ok', endpoint: 'https://example.test/v1', key: secret, models: [secret] }, AbortSignal.timeout(5000)))
    await assert.rejects(() => api.connect({ kind: 'compatible', name: 'ok', endpoint: 'https://example.test/v1', key: secret, models: ['m'], labels: { m: secret } }, AbortSignal.timeout(5000)))

    // Duplicate IDs rejected
    await assert.rejects(() => api.connect({ kind: 'compatible', name: 'ok', endpoint: 'https://example.test/v1', key: secret, models: ['m', 'm'] }, AbortSignal.timeout(5000)))

    // Regression: reset/save with sensitive env var named 'constructor' must NOT inherit Object from Object.prototype
    const settings = providerSettings({ db: database.db, transaction: database.transaction, directory: dir }, null)
    assert.throws(() => settings.handle({
      action: 'add',
      id: 'codex.ctor',
      config: { ...defaults('codex.ctor'), environment: [{ name: 'constructor', sensitive: true }] },
    }))
    assert.throws(() => settings.handle({
      action: 'save',
      id: 'codex',
      config: { ...defaults('codex'), environment: [{ name: 'constructor', sensitive: true }] },
    }))
    assert.equal(settings.has('codex.ctor'), false)

    // Atomic legacy rollback leaves no partial rows and does not set 'imported'
    assert.throws(() => api.importLegacy({
      providers: [
        { id: 'good', name: 'Good', model: 'm1', baseUrl: 'https://example.test/v1', apiKey: secret },
        { id: 'bad', name: 'Bad', model: 'm1', baseUrl: 'http://insecure.invalid/v1', apiKey: secret },
      ],
    }))
    assert.deepEqual(api.list(), [])
    assert.equal(database.db.prepare("SELECT value FROM modelChoice WHERE scope='imported'").get(), undefined)
  } finally {
    database.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('regression: store providerSettings/textGenerators guards preserve original objects, reject malformed fields without writes, and keep __proto__ labels', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cf-b4-store-input-'))
  const wsDir = join(dir, 'ws')
  const projDir = join(dir, 'project')
  mkdirSync(wsDir)
  mkdirSync(projDir)
  let registry
  const runner = {
    configure(value) { registry = value },
    inspect: () => ({ available: true, models: [] }),
    status: () => ({ plugin: true, available: true }),
    reconfigure() {},
    scheduleChecks() {},
    checkProviders() {},
    manageProvider() {},
    notices: () => false,
  }
  const ws = openWorkspace({ directory: wsDir, protectedRoots: [], runner })
  const send = input => ws.handle({ requestId: randomUUID(), type: 'providerSettings', input })
  const sendApi = (op, values = {}) => send({ action: 'textGenerators', op, ...values })
  try {
    const project = ws.handle({ requestId: randomUUID(), type: 'openProject', path: projDir })
    assert.equal(project.ok, true, project.error)
    const { projectId } = project

    // Valid CLI add / save / scope (including nullable enabled: null)
    const added = send({ action: 'add', id: 'codex.guard', config: { ...defaults('codex.guard'), name: 'Guard CLI' } })
    assert.equal(added.ok, true, added.error)
    const initialCli = added.data.find(row => row.id === 'codex.guard')
    assert.ok(initialCli?.generation)
    const savedCli = send({
      action: 'save', id: 'codex.guard', generation: initialCli.generation,
      config: { ...defaults('codex.guard'), name: 'Guard CLI v2' },
    })
    assert.equal(savedCli.ok, true, savedCli.error)
    assert.equal(savedCli.data.find(row => row.id === 'codex.guard').name, 'Guard CLI v2')
    assert.equal(send({ action: 'scope', id: 'codex.guard', projects: [projectId], enabled: true }).ok, true)
    assert.equal(send({ action: 'scope', id: 'codex.guard', projects: [projectId], enabled: null }).ok, true)
    assert.ok(registry?.entries.has('codex.guard'))

    // Malformed CLI generation / optional fields fail without writing
    const cliBefore = send({ action: 'read' }).data.find(row => row.id === 'codex.guard')
    for (const badGeneration of [123, null, {}, []]) {
      const res = send({
        action: 'save', id: 'codex.guard', generation: badGeneration,
        config: { ...defaults('codex.guard'), name: 'SHOULD_NOT_WRITE' },
      })
      assert.equal(res.ok, false)
      assert.match(res.error, /变化|重开|刷新|重新打开|连接/)
    }
    assert.equal(send({ action: 'save', id: 'codex.guard', generation: initialCli.generation, config: 'bad' }).ok, false)
    assert.equal(send({ action: 'save', id: 'codex.guard', generation: initialCli.generation, config: null }).ok, false)
    assert.equal(send({ action: 'scope', id: 'codex.guard', projects: 'p1', enabled: true }).ok, false)
    assert.equal(send({ action: 'scope', id: 'codex.guard', projects: [123], enabled: true }).ok, false)
    assert.equal(send({ action: 'scope', id: 'codex.guard', projects: [projectId], enabled: 'yes' }).ok, false)
    assert.equal(send({ action: 'interval', seconds: '60' }).ok, false)
    const cliAfter = send({ action: 'read' }).data.find(row => row.id === 'codex.guard')
    assert.equal(cliAfter.name, cliBefore.name)
    assert.equal(cliAfter.generation, cliBefore.generation)

    // Valid API connect with own "__proto__" label from JSON.parse
    const secret = 'sk-' + randomUUID()
    const protoLabels = JSON.parse('{"__proto__":"原型标签","m1":"普通标签"}')
    assert.equal(Object.hasOwn(protoLabels, '__proto__'), true)
    const conn = await sendApi('connect', {
      kind: 'compatible', name: 'Guard API', endpoint: 'https://example.test/v1',
      key: secret, models: ['__proto__', 'm1'], labels: protoLabels, contextWindow: 8192, enabled: true,
    })
    assert.equal(conn.ok, true, conn.error)
    const apiRow = conn.data.generators.find(row => row.id === conn.data.connected)
    assert.ok(apiRow?.revision)
    const protoEntry = apiRow.catalog.find(item => item.id === '__proto__')
    assert.equal(protoEntry?.name, '原型标签')
    assert.equal(apiRow.catalog.find(item => item.id === 'm1')?.name, '普通标签')
    assert.equal(apiRow.contextWindow, 8192)
    assert.equal(apiRow.enabled, true)

    // Valid catalogEdit, cleanup, and nullable provider: null selection
    const renamed = await sendApi('connect', {
      id: apiRow.id, revision: apiRow.revision,
      catalogEdit: { action: 'rename', id: 'm1', name: '新标签' },
    })
    assert.equal(renamed.ok, true, renamed.error)
    const afterRename = renamed.data.generators.find(row => row.id === apiRow.id)
    assert.equal(afterRename.catalog.find(item => item.id === 'm1')?.name, '新标签')
    // Select a real model first, then clear back to automatic using the exact UI payload
    // from app/desktop/ui/work/text-generators.jsx:139-145 ({ op: 'select', name, provider: null, model: null, generation: undefined })
    const picked = await sendApi('select', { name: 'speech', provider: apiRow.id, model: 'm1', generation: apiRow.generation })
    assert.equal(picked.ok, true, picked.error)
    assert.deepEqual({ ...picked.data.selections.speech }, { provider: apiRow.id, model: 'm1' })
    const clearedUi = await sendApi('select', { name: 'speech', provider: null, model: null, generation: undefined })
    assert.equal(clearedUi.ok, true, clearedUi.error)
    assert.equal(clearedUi.data.selections.speech, null)
    // Clearing without a model still preserves version validation and rejects non-null provider + null model
    assert.equal((await sendApi('select', { name: 'speech', provider: apiRow.id, model: null, generation: apiRow.generation })).ok, false)
    assert.equal((await sendApi('select', { name: 'speech', provider: null, model: null, generation: 123 })).ok, false)
    assert.equal((await sendApi('read')).data.selections.speech, null)
    assert.equal((await sendApi('select', { name: 'speech', provider: null })).ok, true)
    assert.equal((await sendApi('cleanup', { enabled: true })).ok, true)
    assert.equal((await sendApi('cleanup', { enabled: false })).ok, true)

    // Malformed revision / contextWindow / enabled / catalogEdit / list / labels fail without writing
    const badCases = [
      { op: 'connect', values: { id: apiRow.id, revision: 123, name: 'MUTATED' }, errRe: /变化|刷新|过期|已更改/ },
      { op: 'connect', values: { id: apiRow.id, revision: null, name: 'MUTATED' }, errRe: /变化|刷新|过期|已更改/ },
      { op: 'remove', values: { id: apiRow.id, revision: 123 }, errRe: /变化|刷新|过期|已更改/ },
      { op: 'remove', values: { id: apiRow.id, revision: null }, errRe: /变化|刷新|过期|已更改/ },
      { op: 'connect', values: { id: apiRow.id, revision: afterRename.revision, contextWindow: '4096' }, errRe: /上下文|数值|数字|窗口/ },
      { op: 'connect', values: { id: apiRow.id, revision: afterRename.revision, contextWindow: null }, errRe: /上下文|数值|数字|窗口/ },
      { op: 'connect', values: { id: apiRow.id, revision: afterRename.revision, enabled: 'false' }, errRe: /启用|开关|状态/ },
      { op: 'connect', values: { id: apiRow.id, revision: afterRename.revision, enabled: null }, errRe: /启用|开关|状态/ },
      { op: 'connect', values: { id: apiRow.id, revision: afterRename.revision, catalogEdit: { action: 1 } }, errRe: /变化|刷新|过期|已更改/ },
      { op: 'connect', values: { id: apiRow.id, revision: afterRename.revision, catalogEdit: { action: 'move', id: 'm1', offset: '1' } }, errRe: /变化|刷新|过期|已更改/ },
      { op: 'connect', values: { id: apiRow.id, revision: afterRename.revision, catalogEdit: null }, errRe: /变化|刷新|过期|已更改/ },
      { op: 'connect', values: { id: apiRow.id, revision: afterRename.revision, models: [123] }, errRe: /模型|列表|标识/ },
      { op: 'connect', values: { id: apiRow.id, revision: afterRename.revision, hidden: [123] }, errRe: /列表|隐藏|收藏|排序|模型/ },
      { op: 'connect', values: { id: apiRow.id, revision: afterRename.revision, labels: JSON.parse('{"__proto__":123}') }, errRe: /名称|标签/ },
    ]
    for (const { op, values, errRe } of badCases) {
      const res = await sendApi(op, values)
      assert.equal(res.ok, false, `${op} ${JSON.stringify(values)} should fail`)
      assert.match(res.error, errRe, `${op} error mismatch: ${res.error}`)
    }
    const readAfter = await sendApi('read')
    assert.equal(readAfter.ok, true)
    const apiAfter = readAfter.data.generators.find(row => row.id === apiRow.id)
    assert.ok(apiAfter)
    assert.equal(apiAfter.revision, afterRename.revision)
    assert.equal(apiAfter.name, 'Guard API')
    assert.equal(apiAfter.contextWindow, 8192)
    assert.equal(apiAfter.enabled, true)
    assert.equal(apiAfter.catalog.find(item => item.id === '__proto__')?.name, '原型标签')
    assert.equal(apiAfter.catalog.find(item => item.id === 'm1')?.name, '新标签')
  } finally {
    await ws.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
