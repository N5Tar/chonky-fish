import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createAnalysisScheduler } from '../analysis/scheduler.ts'

function fixture(t, backgroundWaiting) {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE turn(threadId TEXT, status TEXT)')
  const scheduler = createAnalysisScheduler({ db, backgroundWaiting })
  t.after(() => { try { db.close() } catch {} })
  return { db, scheduler }
}

test('registered consumers share one serial lane and keep failures local', async t => {
  const { scheduler } = fixture(t)
  const events = []
  let running = 0, maximum = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const first = scheduler.register({ active: () => true, through: () => 1, async run(_thread, key) {
    running++; maximum = Math.max(maximum, running); events.push('start:' + key)
    if (key === 'a') await gate
    running--; events.push('end:' + key)
  } })
  const failures = []
  const second = scheduler.register({ active: () => true, through: () => 1, async run(_thread, key) {
    running++; maximum = Math.max(maximum, running); events.push('start:' + key)
    if (key === 'broken') throw new Error('fixture failure')
    running--; events.push('end:' + key)
  }, onError: key => failures.push(key) })

  first.enqueue('one', 'a', 1)
  second.enqueue('two', 'b', 1)
  await delay(0)
  assert.deepEqual(events, ['start:a'])
  release()
  await first.idle()
  await second.idle()
  assert.equal(maximum, 1)
  assert.deepEqual(events, ['start:a', 'end:a', 'start:b', 'end:b'])

  second.enqueue('two', 'broken', 2)
  await second.idle()
  first.enqueue('one', 'after-failure', 2)
  await first.idle()
  assert.deepEqual(failures, ['broken'])
  assert.equal(events.at(-1), 'end:after-failure')
})

test('interrupt parks its own request at the head and leaves another client intact', async t => {
  const { db, scheduler } = fixture(t)
  const calls = []
  let finish
  const first = scheduler.register({ active: () => true, through: () => 2, run(thread, key, through, signal) {
    calls.push([thread, key, through, signal.aborted])
    if (calls.length === 1) return new Promise(resolve => { finish = resolve })
    return Promise.resolve()
  } })
  const second = scheduler.register({ active: () => true, through: () => 1, async run(thread, key) { calls.push([thread, key]) } })
  first.enqueue('worker', 'memory', 2)
  await delay(0)
  db.prepare("INSERT INTO turn(threadId,status) VALUES('front','running')").run()
  first.interrupt('front')
  first.enqueue('worker', 'memory', 3)
  second.enqueue('other', 'other-client', 1)
  finish()
  await delay(0)
  assert.equal(calls.length, 1)
  db.exec('DELETE FROM turn')
  first.resume()
  await first.idle()
  await second.idle()
  assert.deepEqual(calls.slice(1).map(call => call.slice(0, 2)), [['worker', 'memory'], ['other', 'other-client']])
  assert.equal(calls[1][2], 3)
})

test('scheduled watermarks are read at firing time and interruption cancels only that thread timer', async t => {
  const { scheduler } = fixture(t)
  const calls = []
  let water = 1
  const first = scheduler.register({ active: () => true, through: () => water, async run(thread, key, through) { calls.push([thread, key, through]) } })
  const second = scheduler.register({ active: () => true, through: () => 7, async run(thread, key, through) { calls.push([thread, key, through]) } })
  first.schedule('cancelled', 'a', 10)
  first.schedule('live', 'b', 10)
  second.schedule('independent', 'c', 10)
  first.interrupt('cancelled')
  water = 5
  await delay(30)
  await first.idle()
  await second.idle()
  assert.deepEqual(calls, [['live', 'b', 5], ['independent', 'c', 7]])
})

test('disposing one consumer and database shutdown cannot leak across clients', async t => {
  const { db, scheduler } = fixture(t)
  const failures = []
  const first = scheduler.register({ active: () => true, through: () => 1, async run() { assert.fail('must not run') }, onError() { throw new Error('reporter failure') } })
  const second = scheduler.register({ active: () => true, through: () => 1, async run() { assert.fail('must not run') }, onError(key) { failures.push(key) } })
  first.enqueue('a', 'first', 1)
  first.dispose()
  await first.idle()
  db.close()
  assert.doesNotThrow(() => second.enqueue('b', 'second', 1))
  assert.deepEqual(failures, ['second'])
  second.dispose()
})
