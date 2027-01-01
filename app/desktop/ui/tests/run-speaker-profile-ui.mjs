import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { test } from 'node:test'

class Element extends EventTarget {
  constructor(tag) { super(); this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.attrs = {}; this.className = ''; this.disabled = false; this.hidden = false; this.parentElement = null; this.textContent = '' }
  append(...nodes) { for (const child of nodes) { child.parentElement = this; this.children.push(child) } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes) }
  setAttribute(name, value) { this.attrs[name] = value }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')) }
  find(predicate) { if (predicate(this)) return this; for (const child of this.children) { const found = child.find(predicate); if (found) return found } return null }
}

globalThis.HTMLElement = Element
globalThis.document = { createElement: tag => new Element(tag) }
const built = await build({
  entryPoints: ['app/desktop/ui/settings/speaker-profile.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  plugins: [{ name: 'mock-i18n', setup(buildApi) {
    buildApi.onResolve({ filter: /^\.\.\/i18n\.ts$/ }, () => ({ path: 'mock-i18n', namespace: 'mock' }))
    buildApi.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
      contents: `export const onLocaleChange = () => () => {}; export const t = (key, params) => key + (params ? JSON.stringify(params) : '')`,
      loader: 'ts',
    }))
  } }],
})
const encoded = Buffer.from(built.outputFiles[0].text).toString('base64')
const ui = await import(`data:text/javascript;base64,${encoded}`)
const uuid = '11111111-1111-4111-8111-111111111111'

function setup(handler, options = {}) {
  const host = new Element('div')
  const calls = []
  const request = async input => { calls.push(input); return handler(input, calls.length) }
  const card = ui.mountSpeakerProfileCard(host, request, { active: () => true, createSessionId: () => uuid, ...options })
  const button = text => host.find(node => node.tagName === 'BUTTON' && node.textContent.includes(text))
  return { host, calls, card, button }
}

test('speaker enrollment sends only allowlisted operations, handles retake/cancel, and protects old profile', async () => {
  let next = 0
  const x = setup(input => {
    if (input.op === 'inspect') return { status: 'ready', enrolled: true, available: true, template: 'must-not-escape' }
    if (input.op === 'record') return ++next === 1
      ? { status: 'retake', enrolled: true, available: true, position: 2 }
      : { status: 'next', enrolled: true, available: true, position: 3 }
    if (input.op === 'cancel') return { status: 'cancelled', enrolled: true, available: true }
  })
  await x.card.load()
  x.button('.speaker.btnReenroll').click()
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(x.calls[1], { op: 'record', position: 1, sessionId: uuid })
  assert.equal(x.button('.speaker.btnRetake').disabled, false)
  x.button('.speaker.btnRetake').click()
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(x.calls[2], { op: 'record', position: 2, sessionId: uuid })
  x.button('.speaker.btnCancel').click()
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(x.calls[3], { op: 'cancel', sessionId: uuid })
  assert.equal(x.host.find(node => node.textContent.includes('.speaker.cancelledKeptOld')) !== null, true)
  assert.equal(x.host.find(node => node.textContent.includes('template')), null)
})

test('delete requires a second click and stale recording response cannot restore a left panel', async () => {
  let finishRecord
  const x = setup(input => {
    if (input.op === 'inspect') return { status: 'ready', enrolled: true, available: false }
    if (input.op === 'delete') return { status: 'deleted', enrolled: false, available: false }
    if (input.op === 'cancel') return { status: 'cancelled', enrolled: true, available: false }
    if (input.op === 'record') return new Promise(resolve => { finishRecord = resolve })
  })
  await x.card.load()
  x.button('.speaker.btnDelete').click()
  assert.equal(x.calls.some(call => call.op === 'delete'), false)
  x.button('.speaker.btnDeleteConfirm').click()
  await Promise.resolve(); await Promise.resolve()
  assert.equal(x.calls.at(-1).op, 'delete')

  // Model-unavailable still permits deletion; a separate fresh card verifies late results.
  const y = setup(input => input.op === 'inspect'
    ? { status: 'ready', enrolled: false, available: true }
    : input.op === 'cancel' ? { status: 'cancelled', enrolled: false, available: true }
      : new Promise(resolve => { finishRecord = resolve }))
  await y.card.load()
  y.button('.speaker.btnStart').click()
  await Promise.resolve()
  y.card.deactivate()
  finishRecord({ status: 'enrolled', enrolled: true, available: true })
  await Promise.resolve(); await Promise.resolve()
  assert.equal(y.calls.some(call => call.op === 'cancel'), true)
  assert.equal(y.host.find(node => node.textContent === 'companion.settings.voice.speaker.badgeEnrolled'), null)
})

test('permission failure is shown without retaining any native-only fields', async () => {
  const x = setup(input => input.op === 'inspect'
    ? { status: 'ready', enrolled: false, available: true }
    : { status: 'error', enrolled: false, available: true, code: 'permission', audio: 'secret' })
  await x.card.load()
  x.button('.speaker.btnStart').click()
  await Promise.resolve(); await Promise.resolve()
  assert.equal(x.host.find(node => node.textContent.includes('.speaker.errPermission')) !== null, true)
  assert.equal(x.host.find(node => node.textContent.includes('secret')), null)
  assert.deepEqual(x.calls[1], { op: 'record', position: 1, sessionId: uuid })
  assert.deepEqual(x.calls[2], { op: 'cancel', sessionId: uuid })
})

test('all three prompts can complete in one session and recording exceptions cancel that session', async () => {
  const positions = []
  const x = setup(input => {
    if (input.op === 'inspect') return { status: 'ready', enrolled: false, available: true }
    if (input.op === 'record') {
      positions.push([input.position, input.sessionId])
      return input.position < 3
        ? { status: 'next', enrolled: false, available: true, position: input.position + 1 }
        : { status: 'enrolled', enrolled: true, available: true }
    }
  })
  await x.card.load()
  x.button('.speaker.btnStart').click(); await Promise.resolve(); await Promise.resolve()
  x.button('.speaker.btnRecordNext').click(); await Promise.resolve(); await Promise.resolve()
  x.button('.speaker.btnRecordNext').click(); await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(positions, [[1, uuid], [2, uuid], [3, uuid]])
  assert.equal(x.host.find(node => node.textContent.includes('.speaker.enrolledDone')) !== null, true)

  const y = setup(input => {
    if (input.op === 'inspect') return { status: 'ready', enrolled: true, available: true }
    if (input.op === 'record') throw new Error('synthetic capture failure')
    if (input.op === 'cancel') return { status: 'cancelled', enrolled: true, available: true }
  })
  await y.card.load()
  y.button('.speaker.btnReenroll').click(); await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(y.calls[2], { op: 'cancel', sessionId: uuid })
  assert.equal(y.host.find(node => node.textContent.includes('.speaker.cancelled')) === null, true)
})

test('failed inspect stays unknown and cannot reuse the prior availability', async () => {
  let fail = false
  const x = setup(input => {
    if (!fail) return { status: 'ready', enrolled: false, available: true }
    throw new Error('synthetic storage failure')
  })
  await x.card.load()
  assert.equal(x.button('.speaker.btnStart').disabled, false)
  fail = true
  await x.card.load()
  assert.equal(x.button('.speaker.btnStart').disabled, true)
  assert.equal(x.host.find(node => node.textContent === 'companion.settings.voice.speaker.badgeUnknown') !== null, true)
  assert.equal(x.host.find(node => node.textContent === 'companion.settings.voice.speaker.badgeOff'), null)
})

test('invalid cancel response reports an error instead of claiming cancellation', async () => {
  const x = setup(input => {
    if (input.op === 'inspect') return { status: 'ready', enrolled: false, available: true }
    if (input.op === 'record') return { status: 'next', enrolled: false, available: true, position: 2 }
    if (input.op === 'cancel') return { status: 'ready', enrolled: false, available: true }
  })
  await x.card.load()
  x.button('.speaker.btnStart').click(); await Promise.resolve(); await Promise.resolve()
  x.button('.speaker.btnCancel').click(); await Promise.resolve(); await Promise.resolve()
  assert.equal(x.host.find(node => node.textContent.includes('.speaker.cancelled')) === null, true)
  assert.equal(x.host.find(node => node.textContent.includes('.speaker.errInvalid')) !== null, true)
})

test('countdown ticks update the hint without replacing the cancel control', async () => {
  let tick
  const x = setup(input => input.op === 'inspect'
    ? { status: 'ready', enrolled: false, available: true }
    : new Promise(() => {}), {
      timers: { setInterval(handler) { tick = handler; return 1 }, clearInterval() {} },
    })
  await x.card.load()
  x.button('.speaker.btnStart').click()
  const hint = x.host.find(node => node.className.includes('cp-speaker-countdown'))
  const cancel = x.button('.speaker.btnCancel')
  tick()
  assert.equal(x.host.find(node => node.className.includes('cp-speaker-countdown')), hint)
  assert.equal(x.button('.speaker.btnCancel'), cancel)
  x.card.deactivate()
})
