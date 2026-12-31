import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import { buildSync } from 'esbuild'
import { effortLabel, modelOptions, selectedOption } from '../model-options.ts'

const SEED = 0x5b50d31a
const AGY_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function flushMicrotasks(turns = 10) {
  return (async () => {
    for (let i = 0; i < turns; i++) await new Promise(resolve => setImmediate(resolve))
  })()
}

function createFakeTimers() {
  let nextId = 1
  const timeouts = new Map()
  const intervals = new Map()
  return {
    timeouts,
    intervals,
    setTimeout(fn, delay) {
      const id = nextId++
      timeouts.set(id, { fn, delay })
      return id
    },
    clearTimeout(id) {
      timeouts.delete(id)
    },
    setInterval(fn, delay) {
      const id = nextId++
      intervals.set(id, { fn, delay })
      return id
    },
    clearInterval(id) {
      intervals.delete(id)
    },
    fireTimeouts() {
      const batch = [...timeouts.entries()]
      timeouts.clear()
      for (const [, entry] of batch) entry.fn()
    },
    fireIntervals() {
      for (const entry of [...intervals.values()]) entry.fn()
    },
    get activeCount() {
      return timeouts.size + intervals.size
    },
  }
}

// Independent reference oracle for model-options.
function oracleModelOptions(models = []) {
  const order = []
  const byId = new Map()
  for (const item of models) {
    if (!item.familyId) {
      if (!byId.has(item.id)) order.push(item.id)
      byId.set(item.id, { kind: 'single', value: item })
      continue
    }
    const prev = byId.get(item.familyId)
    if (!prev || prev.kind !== 'family') {
      if (!byId.has(item.familyId)) order.push(item.familyId)
      const variants = new Map()
      if (item.effort !== undefined) variants.set(item.effort, item.id)
      byId.set(item.familyId, {
        kind: 'family',
        id: item.familyId,
        name: item.familyName,
        initial: item.id,
        favorite: Boolean(item.favorite),
        variants,
      })
    } else {
      if (item.favorite) prev.favorite = true
      if (item.effort !== undefined) prev.variants.set(item.effort, item.id)
    }
  }
  return order.map(id => {
    const entry = byId.get(id)
    if (entry.kind === 'single') return entry.value
    const efforts = [...entry.variants.keys()].sort((a, b) => AGY_ORDER.indexOf(a) - AGY_ORDER.indexOf(b))
    return {
      id: entry.id,
      name: entry.name,
      initial: entry.initial,
      variants: entry.variants,
      efforts,
      ...(entry.favorite ? { favorite: true } : {}),
    }
  })
}

function oracleSelectedOption(state, thread) {
  const models = state.providers?.[thread.provider]?.models
  const item = models?.find(m => m.id === thread.model)
  const choice = item?.familyId ? oracleModelOptions(models).find(c => c.id === item.familyId) : item
  return {
    choice,
    level: item?.effort || thread.effort || '',
    name: choice?.displayName || choice?.name || thread.model || '跟随 CLI 设置',
  }
}

function normalizeChoice(choice) {
  if (!choice) return undefined
  if ('variants' in choice) {
    return {
      id: choice.id,
      name: choice.name,
      initial: choice.initial,
      favorite: Boolean(choice.favorite),
      efforts: [...choice.efforts],
      variants: [...choice.variants.entries()],
    }
  }
  return { id: choice.id, name: choice.name, displayName: choice.displayName, favorite: Boolean(choice.favorite) }
}

function bundleModule(entryUrl, { timers, extraGlobals = {} } = {}) {
  const built = buildSync({
    entryPoints: [new URL(entryUrl, import.meta.url).pathname],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    globalName: '__b5Module',
    target: 'es2022',
    define: {
      __PROVIDER_COLOR__: JSON.stringify('#3b82f6'),
      __PROVIDER_ID_LENGTH__: '40',
      __PROVIDER_REFRESH_MS__: '60000',
    },
  })
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Error,
    TypeError,
    URL,
    FormData: class {},
    Element: class {},
    HTMLElement: class {},
    HTMLInputElement: class {},
    HTMLButtonElement: class {},
    HTMLTemplateElement: class {},
    HTMLImageElement: class {},
    Node: class {},
    Event: class {},
    CustomEvent: class {},
    navigator: { language: 'zh-CN' },
    setTimeout: timers ? timers.setTimeout : setTimeout,
    clearTimeout: timers ? timers.clearTimeout : clearTimeout,
    setInterval: timers ? timers.setInterval : setInterval,
    clearInterval: timers ? timers.clearInterval : clearInterval,
    ...extraGlobals,
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  sandbox.self = sandbox
  vm.runInNewContext(built.outputFiles[0].text, sandbox, { filename: entryUrl })
  return sandbox.__b5Module
}

function makeProviderRow(id, overrides = {}) {
  const driver = id.includes('.') ? id.slice(0, id.indexOf('.')) : id
  return {
    id,
    driver,
    enabled: true,
    usageAccess: false,
    name: '',
    color: '',
    binaryPath: '',
    homePath: '',
    launchArgs: '',
    authMethod: 'oauth-personal',
    gcpProject: '',
    gcpLocation: '',
    environment: [],
    customModels: [],
    labels: {},
    hidden: [],
    favorites: [],
    modelOrder: [],
    overrides: {},
    plugin: true,
    available: true,
    checkedAt: 1000,
    generation: 'gen-1',
    ...overrides,
  }
}

function makeGeneratorRow(id, overrides = {}) {
  return {
    id,
    name: 'API ' + id,
    kind: 'compatible',
    endpoint: 'https://example.test/v1',
    hasKey: true,
    enabled: true,
    chat: true,
    revision: 'rev-1',
    generation: 'gen-api-1',
    models: ['mini'],
    catalog: [{ id: 'mini', name: 'Mini' }],
    ...overrides,
  }
}

function makeGeneratorsData(overrides = {}) {
  return {
    generators: [makeGeneratorRow('api.00000000-0000-4000-8000-000000000001')],
    selections: { title: null, git: null, speech: null, memory: null },
    cleanup: false,
    ...overrides,
  }
}

function makeHostState(overrides = {}) {
  return {
    projects: [{ id: 'p1', name: 'Project 1', path: '/tmp/p1' }],
    providers: {},
    providerSettings: true,
    providerRefreshSeconds: 0,
    textGeneration: { manage: true },
    standalone: false,
    deviceName: 'Test Mac',
    ...overrides,
  }
}

test('model-options: effortLabel, modelOptions, and selectedOption match independent oracle across seeded catalogs', () => {
  assert.equal(effortLabel('xhigh'), 'Extra High')
  assert.equal(effortLabel('high'), 'High')
  assert.equal(effortLabel(''), '')
  assert.deepEqual(modelOptions(), [])

  const rng = mulberry32(SEED)
  const effortPool = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'custom-tier']
  for (let trial = 0; trial < 250; trial++) {
    const models = []
    const familyCount = randInt(rng, 0, 6)
    const singleCount = randInt(rng, 0, 12)
    for (let f = 0; f < familyCount; f++) {
      const familyId = `fam-${f}`
      const variants = randInt(rng, 1, 5)
      for (let v = 0; v < variants; v++) {
        const effort = pick(rng, effortPool)
        models.push({
          id: `${familyId}-${effort}-${v}`,
          name: `Family ${f} (${effort})`,
          familyId,
          familyName: `Family ${f}`,
          effort,
          ...(rng() < 0.3 ? { favorite: true } : {}),
          ...(rng() < 0.2 ? { hidden: true } : {}),
        })
      }
    }
    for (let s = 0; s < singleCount; s++) {
      models.push({
        id: `single-${s}`,
        name: `Single ${s}`,
        ...(rng() < 0.25 ? { displayName: `Single ${s} · id` } : {}),
        ...(rng() < 0.3 ? { favorite: true } : {}),
      })
    }
    // Fisher-Yates shuffle to test order-sensitive grouping and initial selection.
    for (let i = models.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      const tmp = models[i]
      models[i] = models[j]
      models[j] = tmp
    }
    const snapshot = structuredClone(models)
    const actualOptions = modelOptions(models)
    const expectedOptions = oracleModelOptions(models)
    assert.deepEqual(models, snapshot, 'modelOptions must not mutate input items')
    assert.deepEqual(actualOptions.map(normalizeChoice), expectedOptions.map(normalizeChoice))

    const state = { providers: { p: { models } } }
    const candidates = [undefined, '', 'missing-id', ...models.map(m => m.id)]
    for (let q = 0; q < 8; q++) {
      const thread = {
        provider: rng() < 0.9 ? 'p' : 'missing-provider',
        model: pick(rng, candidates),
        effort: rng() < 0.5 ? pick(rng, ['', 'low', 'xhigh']) : undefined,
      }
      const actual = selectedOption(state, thread)
      const expected = oracleSelectedOption(state, thread)
      assert.deepEqual(
        { choice: normalizeChoice(actual.choice), level: actual.level, name: actual.name },
        { choice: normalizeChoice(expected.choice), level: expected.level, name: expected.name },
      )
    }
  }
  // Boundary: late non-family item with id matching familyId overwrites the family (matches oracle).
  const collision = [
    { id: 'dup-high', name: 'Dup (High)', familyId: 'dup', familyName: 'Dup', effort: 'high' },
    { id: 'dup', name: 'Plain Dup' },
  ]
  const res = selectedOption({ providers: { p: { models: collision } } }, { provider: 'p', model: 'dup-high' })
  assert.equal(res.choice?.id, 'dup')
  assert.equal('variants' in res.choice, false)
  assert.equal(res.name, 'Plain Dup')
})

test('text-generators: revocation, stale results, unmount cleanup, reload coalescing, and malformed payloads', async () => {
  const timers = createFakeTimers()
  const mod = bundleModule('../text-generators.tsx', { timers })
  const calls = []
  let handler = () => Promise.resolve(makeGeneratorsData())
  const store = mod.createTextGenerators({
    providers(input) {
      calls.push(input)
      return handler(input)
    },
  })
  let notifications = 0
  store.subscribe(() => { notifications++ })

  // No eager probe when disabled.
  store.setEnabled(false)
  assert.equal(calls.length, 0)
  assert.equal(await store.run({ op: 'read' }), undefined)
  assert.equal(calls.length, 0)

  // Enable triggers exactly one read; repeated setEnabled(true) never duplicates.
  const firstRead = createDeferred()
  handler = () => firstRead.promise
  store.setEnabled(true)
  store.setEnabled(true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].op, 'read')
  assert.equal(store.getSnapshot().busy, true)

  // Concurrent non-read while busy is rejected immediately without sending a second RPC.
  assert.equal(await store.run({ op: 'cleanup', enabled: true }), undefined)
  assert.equal(calls.length, 1)

  // Multiple reload() calls while busy coalesce into a single follow-up read.
  void store.reload()
  void store.reload()
  void store.reload()
  const secondRead = createDeferred()
  handler = () => secondRead.promise
  firstRead.resolve(makeGeneratorsData({ cleanup: false }))
  await flushMicrotasks()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].op, 'read')

  // Revoke while secondRead is in flight: data/error/busy clear immediately, late result is ignored.
  store.setEnabled(false)
  assert.deepEqual({ ...store.getSnapshot() }, { data: null, error: '', busy: false })
  const notifAtRevoke = notifications
  secondRead.resolve(makeGeneratorsData({ cleanup: true }))
  await flushMicrotasks()
  assert.equal(store.getSnapshot().data, null)
  assert.equal(store.getSnapshot().busy, false)
  assert.equal(notifications, notifAtRevoke)

  // Re-enable fetches fresh data; malformed responses do not overwrite valid data.
  const good = makeGeneratorsData({ cleanup: true })
  handler = () => Promise.resolve(good)
  store.setEnabled(true)
  await flushMicrotasks()
  assert.equal(store.getSnapshot().data.cleanup, true)
  for (const bad of [undefined, null, 42, 'bad', [], { generators: 'bad', selections: {} }, { generators: [{}], selections: {} }, { generators: [], selections: null }]) {
    handler = () => Promise.resolve(bad)
    await store.run({ op: 'read' })
    assert.equal(store.getSnapshot().data.cleanup, true, 'malformed payload must not overwrite valid data')
  }

  // Test op returning { ok: true } preserves existing data while returning truthy result.
  handler = () => Promise.resolve({ ok: true })
  const tested = await store.run({ op: 'test', provider: good.generators[0].id, model: 'mini', generation: 'gen-api-1' })
  assert.deepEqual({ ...tested }, { ok: true })
  assert.equal(store.getSnapshot().data.generators.length, 1)

  // Rejected save sets error, clears busy, keeps prior data, returns undefined.
  handler = () => Promise.reject(new Error('revision mismatch'))
  const failed = await store.run({ op: 'connect', id: good.generators[0].id, revision: 'stale' })
  assert.equal(failed, undefined)
  assert.equal(store.getSnapshot().error, 'revision mismatch')
  assert.equal(store.getSnapshot().busy, false)
  assert.equal(store.getSnapshot().data.generators.length, 1)

  // Unmount cleanup: late rejection after dispose never notifies or mutates.
  const late = createDeferred()
  handler = () => late.promise
  const pendingPromise = store.run({ op: 'read' })
  store.dispose()
  const notifAtDispose = notifications
  late.reject(new Error('should be ignored'))
  assert.equal(await pendingPromise, undefined)
  await flushMicrotasks()
  assert.equal(notifications, notifAtDispose)
  assert.equal(await store.run({ op: 'read' }), undefined)

  // affected() includes companion, threads, roles, direct and inherited task bindings.
  const msg = mod.affected(
    { id: 'api.1', impact: { companion: true, threads: 2, roles: 1 } },
    makeGeneratorsData({ selections: { title: { provider: 'api.1', model: 'm' }, git: null, speech: null, memory: { provider: 'codex', model: 'b' } } }),
  )
  assert.match(msg, /悄悄话/)
  assert.match(msg, /2/)
  assert.match(msg, /1/)
  assert.match(msg, /文本生成/)
  assert.doesNotMatch(msg, /记忆整理/)
})

test('provider-panel controller: serialization, generation guard, revocation, polling, and timer cleanup', async () => {
  const timers = createFakeTimers()
  const mod = bundleModule('../provider-panel.tsx', { timers })
  const calls = []
  let handler = input => {
    if (input.action === 'textGenerators') return Promise.resolve(makeGeneratorsData())
    return Promise.resolve([makeProviderRow('codex', { generation: 'g1' })])
  }
  const workspace = {
    providers(input) {
      calls.push(structuredClone(input))
      return handler(input)
    },
  }
  const controller = mod.createProviderPanelController(workspace, true, makeHostState(), 'connections')
  assert.equal(calls.length, 0, 'must not probe before start()')

  controller.start()
  await flushMicrotasks()
  assert.equal(calls.filter(c => c.action === 'read').length, 1)
  assert.equal(calls.filter(c => c.action === 'textGenerators' && c.op === 'read').length, 1)
  assert.equal(timers.intervals.size, 1)
  assert.equal(timers.timeouts.size, 0)

  // Repeated sync() with unchanged authority must never trigger duplicate probes.
  controller.sync(true, makeHostState({ deviceName: 'Renamed Mac' }))
  await flushMicrotasks()
  assert.equal(calls.filter(c => c.action === 'read').length, 1)
  assert.equal(calls.filter(c => c.action === 'textGenerators').length, 1)

  // Serialized saves: second save sees row name & updated generation from first save.
  const firstSave = createDeferred()
  let rows = [makeProviderRow('codex', { generation: 'g1', name: 'Old' })]
  handler = input => {
    if (input.action === 'textGenerators') return Promise.resolve(makeGeneratorsData())
    if (input.action === 'save' && input.config.name === 'Step1' && !input.config.color) {
      return firstSave.promise.then(() => {
        rows = [makeProviderRow('codex', { generation: 'g2', name: 'Step1' })]
        return structuredClone(rows)
      })
    }
    if (input.action === 'save') {
      rows = [makeProviderRow('codex', { ...input.config, generation: 'g3' })]
      return Promise.resolve(structuredClone(rows))
    }
    return Promise.resolve(structuredClone(rows))
  }
  const p1 = controller.send({ action: 'save', id: 'codex', changes: { name: 'Step1' } })
  const p2 = controller.send({ action: 'save', id: 'codex', changes: { color: '#ff0000' } })
  assert.equal(controller.getSnapshot().saving, 2)
  firstSave.resolve()
  const [ok1, ok2] = await Promise.all([p1, p2])
  assert.equal(ok1, true)
  assert.equal(ok2, true)
  assert.equal(controller.getSnapshot().saving, 0)
  const saves = calls.filter(c => c.action === 'save')
  assert.equal(saves.length, 2)
  assert.equal(saves[0].generation, 'g1')
  assert.equal(saves[1].generation, 'g2')
  assert.equal(saves[1].config.name, 'Step1')
  assert.equal(saves[1].config.color, '#ff0000')
  // Generation changes trigger textGenerators reload.
  assert.equal(calls.filter(c => c.action === 'textGenerators' && c.op === 'read').length, 3)

  // cancel omits generation; malformed non-array provider response keeps rows intact.
  await controller.send({ action: 'cancel', id: 'codex' })
  assert.equal('generation' in calls.at(-1), false)
  handler = () => Promise.resolve({ bad: true })
  assert.equal(await controller.send({ action: 'read' }), false)
  assert.equal(controller.getSnapshot().rows[0].name, 'Step1')

  // Polling: checking row schedules exactly one 600ms poll; non-checking clears it.
  handler = () => Promise.resolve([makeProviderRow('codex', { checking: true, generation: 'g3' })])
  await controller.send({ action: 'read' })
  assert.equal(timers.timeouts.size, 1)
  handler = () => Promise.resolve([makeProviderRow('codex', { checking: false, generation: 'g3' })])
  timers.fireTimeouts()
  await flushMicrotasks()
  assert.equal(timers.timeouts.size, 0)

  // Revocation discards in-flight request, clears rows/pending/saving, and blocks new writes.
  const inflight = createDeferred()
  handler = () => inflight.promise
  controller.confirm({ id: 'codex' }, 'Confirm?', () => {})
  const revokedSave = controller.send({ action: 'save', id: 'codex', changes: { name: 'Revoked' } })
  controller.sync(true, makeHostState({ providerSettings: false, textGeneration: false }))
  assert.equal(controller.getSnapshot().rows.length, 0)
  assert.equal(controller.getSnapshot().pending, null)
  assert.equal(controller.getSnapshot().saving, 0)
  assert.equal(controller.generators.getSnapshot().data, null)
  inflight.resolve([makeProviderRow('codex', { name: 'Zombie' })])
  assert.equal(await revokedSave, false)
  assert.equal(controller.getSnapshot().rows.length, 0)
  assert.equal(await controller.send({ action: 'refresh' }), false)

  // Re-grant reloads once; background refresh ticks only when providerRefreshSeconds > 0.
  handler = input => input.action === 'textGenerators'
    ? Promise.resolve(makeGeneratorsData())
    : Promise.resolve([makeProviderRow('codex', { checking: true, generation: 'g4' })])
  controller.sync(true, makeHostState({ providerSettings: true, textGeneration: { manage: true }, providerRefreshSeconds: 0 }))
  await flushMicrotasks()
  assert.equal(controller.getSnapshot().rows.length, 1)
  assert.equal(timers.timeouts.size, 1)
  const readsBeforeTick = calls.filter(c => c.action === 'read').length
  timers.fireIntervals()
  await flushMicrotasks()
  assert.equal(calls.filter(c => c.action === 'read').length, readsBeforeTick)
  controller.sync(true, makeHostState({ providerSettings: true, textGeneration: { manage: true }, providerRefreshSeconds: 30 }))
  timers.fireIntervals()
  await flushMicrotasks()
  assert.equal(calls.filter(c => c.action === 'read').length, readsBeforeTick + 1)

  // Delete selects 'codex' and reloads textGenerators.
  const tgReadsBeforeDelete = calls.filter(c => c.action === 'textGenerators' && c.op === 'read').length
  controller.select('codex.extra')
  await controller.send({ action: 'delete', id: 'codex.extra' })
  assert.equal(controller.getSnapshot().selected, 'codex')
  assert.equal(calls.filter(c => c.action === 'textGenerators' && c.op === 'read').length, tgReadsBeforeDelete + 1)

  // Dispose clears all timers and stops notifications.
  controller.dispose()
  assert.equal(timers.activeCount, 0)
  const countBefore = calls.length
  timers.fireIntervals()
  timers.fireTimeouts()
  await flushMicrotasks()
  assert.equal(calls.length, countBefore)
})

test('provider-panel controller: fixed-seed randomized interleaving preserves authorization & saving invariants', async () => {
  const rng = mulberry32(SEED ^ 0x13579bdf)
  const timers = createFakeTimers()
  const mod = bundleModule('../provider-panel.tsx', { timers })
  const pending = []
  let seq = 0
  const workspace = {
    providers(input) {
      const id = ++seq
      const d = createDeferred()
      pending.push({ id, input, d })
      return d.promise
    },
  }
  let authorized = true
  let textGen = true
  const controller = mod.createProviderPanelController(
    workspace,
    true,
    makeHostState({ providerSettings: true, textGeneration: { manage: true }, providerRefreshSeconds: 30 }),
    'connections',
  )
  controller.start()

  for (let step = 0; step < 120; step++) {
    const roll = rng()
    if (roll < 0.12) {
      authorized = !authorized
      controller.sync(authorized, makeHostState({
        providerSettings: authorized,
        textGeneration: textGen ? { manage: true } : false,
        providerRefreshSeconds: 30,
      }))
    } else if (roll < 0.24) {
      textGen = !textGen
      controller.sync(authorized, makeHostState({
        providerSettings: authorized,
        textGeneration: textGen ? { manage: true } : false,
        providerRefreshSeconds: 30,
      }))
    } else if (roll < 0.45) {
      const action = pick(rng, ['read', 'refresh', 'save', 'cancel'])
      const req = action === 'save'
        ? { action, id: 'codex', changes: { name: 'N' + step } }
        : action === 'cancel'
          ? { action, id: 'codex' }
          : { action }
      void controller.send(req)
    } else if (roll < 0.55) {
      void controller.generators.run({ op: pick(rng, ['read', 'cleanup', 'test']), enabled: step % 2 === 0 })
    } else if (roll < 0.62) {
      timers.fireTimeouts()
    } else if (roll < 0.68) {
      timers.fireIntervals()
    } else if (pending.length) {
      const idx = Math.floor(rng() * pending.length)
      const item = pending.splice(idx, 1)[0]
      if (rng() < 0.2) {
        item.d.reject(new Error('err-' + item.id))
      } else if (item.input.action === 'textGenerators') {
        item.d.resolve(rng() < 0.15 ? null : makeGeneratorsData({ cleanup: step % 2 === 0 }))
      } else {
        item.d.resolve(rng() < 0.15 ? 'invalid' : [makeProviderRow('codex', { checking: rng() < 0.4, generation: 'g' + item.id })])
      }
      await flushMicrotasks(4)
    }
    const snap = controller.getSnapshot()
    assert.ok(snap.saving >= 0, 'saving counter must never go negative')
    if (!authorized) {
      assert.equal(snap.rows.length, 0, 'revoked panel must hold no provider rows')
      assert.equal(snap.saving, 0, 'revoked panel must hold zero saving count')
      assert.equal(controller.generators.getSnapshot().data, null, 'revoked panel must hold no generator data')
      assert.equal(timers.timeouts.size, 0, 'revoked panel must not keep poll timers')
    }
    if (!textGen) {
      assert.equal(controller.generators.getSnapshot().data, null, 'revoked textGeneration must hold no generator data')
    }
  }
  controller.dispose()
  assert.equal(timers.activeCount, 0)
  for (const item of pending.splice(0)) item.d.resolve([])
  await flushMicrotasks(6)
  assert.equal(timers.activeCount, 0)
})
