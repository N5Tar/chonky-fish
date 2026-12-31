import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createObservationPipeline, createScopedEventBus } from '../pipeline.ts'

const config = (overrides = {}) => ({ maxQueue: 32, batchSize: 8, flushIntervalMs: 60000,
  retryDelaysMs: [], closeTimeoutMs: 100, writeBatch: () => {}, ...overrides })
const event = (eventId, scope = 'a') => ({ eventId, scope, value: Number(eventId.slice(1)) })

test('shared synchronous bus isolates listener errors and supports idempotent unsubscribe', async () => {
  const seen = [], errors = []
  const bus = createScopedEventBus({ onListenerError: error => errors.push(error.message) })
  const removeBad = bus.subscribe('turns', () => { throw Error('listener failed') })
  const remove = bus.subscribe('turns', event => seen.push(event.turnId))
  bus.publish('other', { turnId: 'ignored' })
  bus.publish('turns', { turnId: 't1' })
  removeBad(); remove(); remove()
  bus.publish('turns', { turnId: 't2' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen, ['t1'])
  assert.deepEqual(errors, ['listener failed'])
  bus.close()
  bus.publish('turns', { turnId: 't3' })
  assert.deepEqual(seen, ['t1'])
})

test('scoped subscriptions are isolated, removable and listener failures do not stop delivery', async () => {
  const seenA = [], seenB = [], errors = []
  const pipe = createObservationPipeline(config({ onListenerError: error => errors.push(error) }))
  const remove = pipe.subscribe('a', item => seenA.push(item.eventId))
  pipe.subscribe('b', () => { throw Error('isolated') })
  pipe.subscribe('b', item => seenB.push(item.eventId))
  pipe.publish(event('e1', 'a'))
  pipe.publish(event('e2', 'b'))
  remove(); remove()
  pipe.publish(event('e3', 'a'))
  await pipe.close()
  assert.deepEqual(seenA, ['e1'])
  assert.deepEqual(seenB, ['e2'])
  assert.equal(errors.length, 1)
  assert.equal(pipe.publish(event('e4')), false)
})

test('typed binding gives equal-value sends distinct stable identities and ordered timestamps', async () => {
  const persisted = []
  const pipe = createObservationPipeline(config({ writeBatch: items => persisted.push(...items) }))
  const send = pipe.bind(input => input.projectId, input => ({ type: 'context.injected', eventVersion: 1, turnId: input.turnId, chars: input.chars }))
  send({ projectId: 'p1', turnId: 't1', chars: 37 })
  send({ projectId: 'p1', turnId: 't1', chars: 37 })
  assert.equal(pipe.flushNow(), true)
  await pipe.close()
  assert.equal(persisted.length, 2)
  assert.notEqual(persisted[0].eventId, persisted[1].eventId)
  assert.equal(persisted[0].scope, 'p1')
  assert.equal(persisted[0].streamId, persisted[1].streamId)
  assert.deepEqual(persisted.map(item => item.seq), [1, 2])
  assert.ok(persisted.every(item => Number.isFinite(Date.parse(item.occurredAt))))
})

test('binding overwrites captured scope and identity with host-owned values', async () => {
  const persisted = []
  const pipe = createObservationPipeline(config({ writeBatch: items => persisted.push(...items) }))
  const send = pipe.bind(input => input.scope, () => ({
    eventId: 'forged', scope: 'forged', type: 'context.injected', eventVersion: 1,
  }))
  send({ scope: 'trusted' })
  assert.equal(pipe.flushNow(), true)
  await pipe.close()
  assert.equal(persisted[0].scope, 'trusted')
  assert.notEqual(persisted[0].eventId, 'forged')
  assert.equal(persisted[0].seq, 1)
})

test('flushNow drains every synchronous batch even on adjacent calls in one stack', async () => {
  const written = []
  const pipe = createObservationPipeline(config({ writeBatch: items => written.push(...items.map(item => item.eventId)) }))
  for (const eventId of ['first', 'second']) {
    pipe.publish({ eventId, scope: 'a', value: eventId })
    assert.equal(pipe.flushNow(), true)
  }
  assert.equal(await pipe.close(), true)
  assert.deepEqual(written, ['first', 'second'])
})

test('concurrent async drains preserve queued events and close waits for all batches', async () => {
  const written = [], releases = []
  const pipe = createObservationPipeline(config({ batchSize: 1, writeBatch: items => new Promise(resolve => {
    releases.push(() => { written.push(items[0].eventId); resolve() })
  }) }))
  pipe.publish(event('e1'))
  assert.equal(pipe.flushNow(), false)
  pipe.publish(event('e2'))
  const closing = pipe.close()
  releases.shift()()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(releases.length, 1)
  releases.shift()()
  assert.equal(await closing, true)
  assert.deepEqual(written, ['e1', 'e2'])
})

test('listener reentrant close drains its event, listener mutation is isolated, and async rejection is caught', async () => {
  const written = [], errors = []
  let pipe, closing
  pipe = createObservationPipeline(config({ writeBatch: items => written.push(...items), onListenerError: error => errors.push(error.message) }))
  pipe.subscribe('a', item => {
    item.eventId = 'tampered'
    closing = pipe.close()
    return Promise.reject(Error('listener reject'))
  })
  pipe.publish(event('e1'))
  assert.equal(await closing, true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(written[0].eventId, 'e1')
  assert.deepEqual(errors, ['listener reject'])
})

test('bounded queue reports overflow, batches in order and retries the identical batch', async () => {
  const written = [], gaps = []
  let fail = true
  const pipe = createObservationPipeline(config({ maxQueue: 3, batchSize: 3, retryDelaysMs: [0],
    writeBatch(items) {
      if (fail) { fail = false; throw Error('temporary') }
      written.push(items.map(item => item.eventId))
    }, onGap: (ranges, reason) => gaps.push([ranges.map(range => [range.scope, range.firstSeq, range.lastSeq, range.eventCount]), reason]) }))
  for (let i = 1; i <= 50; i++) pipe.publish(event('e' + i))
  await pipe.close()
  assert.deepEqual(written, [['e1', 'e2', 'e3']])
  assert.equal(gaps.length, 1)
  assert.deepEqual(gaps[0], [[['a', 4, 50, 47]], 'overflow'])
})

test('interleaved overflow scopes coalesce into bounded, visible gap summaries', async () => {
  let report, calls = 0
  const pipe = createObservationPipeline(config({ maxQueue: 1, maxGapScopes: 2, batchSize: 64,
    onGap: (ranges, reason) => { calls++; report = { ranges, reason } } }))
  for (let i = 0; i < 500; i++) pipe.publish(event('e' + i, 'project-' + i))
  await pipe.close()
  assert.equal(report.reason, 'overflow')
  assert.equal(calls, 1)
  assert.ok(report.ranges.length <= 3)
  assert.equal(report.ranges.reduce((count, range) => count + range.eventCount, 0), 499)
  assert.ok(report.ranges.some(range => range.scope === null))
})

test('reaching batch size advances a pending timer and commits before the long interval', async () => {
  const writes = []
  const pipe = createObservationPipeline(config({ batchSize: 2, flushIntervalMs: 60000, writeBatch: items => writes.push(items.length) }))
  pipe.publish(event('e1'))
  pipe.publish(event('e2'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes, [2])
  await pipe.close()
})

test('generated publish, unsubscribe and close sequences preserve scope and closed-state invariants', async () => {
  // Fixed-seed operation generator keeps failures reproducible while varying event order.
  let seed = 0x51f15e
  const next = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed }
  const persisted = [], observed = new Map([['a', []], ['b', []]])
  const pipe = createObservationPipeline(config({ maxQueue: 128, batchSize: 4, writeBatch: items => persisted.push(...items) }))
  const offB = pipe.subscribe('b', item => observed.get('b').push(item.eventId))
  pipe.subscribe('a', item => observed.get('a').push(item.eventId))
  const accepted = []
  for (let i = 0; i < 80; i++) {
    if (i === 37) offB()
    const item = event('e' + i, next() >>> 31 ? 'a' : 'b')
    if (next() >>> 31) item.details = { index: i }
    assert.equal(pipe.publish(item), true)
    accepted.push(structuredClone(item))
    item.value = -1
    if (item.details) item.details.index = -1
    if (next() % 3 === 0) assert.equal(pipe.flushNow(), true)
  }
  await pipe.close()
  assert.deepEqual(persisted.map(({ streamId, seq, occurredAt, ...item }) => item), accepted)
  assert.deepEqual(observed.get('a'), accepted.filter(item => item.scope === 'a').map(item => item.eventId))
  assert.deepEqual(observed.get('b'), accepted.slice(0, 37).filter(item => item.scope === 'b').map(item => item.eventId))
  assert.equal(pipe.publish(event('after-close')), false)
})

test('permanent storage failure leaves an explicit gap and does not reject close', async () => {
  const gaps = []
  const pipe = createObservationPipeline(config({ batchSize: 1, retryDelaysMs: [], writeBatch() { throw Error('offline') },
    onGap: (ranges, reason) => gaps.push([ranges.map(range => [range.firstSeq, range.lastSeq, range.eventCount]), reason]) }))
  pipe.publish(event('e1'))
  await pipe.close()
  assert.deepEqual(gaps, [[[[1, 1, 1]], 'write-failed']])
})

test('close is bounded when an in-flight write never settles and reports its uncertain event', async () => {
  const gaps = []
  let release
  let attempts = 0
  const pipe = createObservationPipeline(config({ closeTimeoutMs: 5,
    retryDelaysMs: [0, 20], writeBatch: () => {
      attempts++
      return new Promise(resolve => { release = resolve }).then(() => { throw Error('late failure') })
    }, onGap: (ranges, reason) => gaps.push([ranges.map(range => [range.firstSeq, range.lastSeq, range.eventCount]), reason]) }))
  pipe.publish(event('e1'))
  assert.equal(await pipe.close(), false)
  assert.deepEqual(gaps, [[[[1, 1, 1]], 'close-timeout']])
  release()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(attempts, 1)
  assert.deepEqual(gaps, [[[[1, 1, 1]], 'close-timeout']])
})

test('interleaved losses preserve exact subjects without expanding the bounded gap map', async () => {
  const lost = []
  const pipe = createObservationPipeline(config({ maxQueue: 1, batchSize: 1, maxGapScopes: 2,
    gapSubject: row => row.turn, onGap: rows => lost.push(...rows) }))
  pipe.publish(event('e0'))
  const subjects = Array.from({ length: 60 }, (_, i) => 't' + (i % 3))
  subjects.forEach((turn, i) => pipe.publish({ ...event('e' + (i + 1)), turn }))
  await pipe.close()
  assert.deepEqual(lost.map(row => [row.subject, row.scope, row.eventCount]),
    [['t0', 'a', 20], ['t1', 'a', 20], [undefined, null, 20]])
})
