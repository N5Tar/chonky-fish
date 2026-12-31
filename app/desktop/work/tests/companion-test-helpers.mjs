import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after } from 'node:test'
import { setImmediate as flushImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { createPiHost } from '../../pi-host.ts'
import { openWorkspace } from '../store.ts'

export const workHostPath = fileURLToPath(new URL('../host.ts', import.meta.url))
export const pageServerPath = fileURLToPath(new URL('../../page-server.ts', import.meta.url))

// Windows keeps the workspace database locked until the per-test shutdown hooks finish.
const tempRoots = []
after(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

export function tempRoot(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempRoots.push(dir)
  return dir
}

export function makeOrigin(overrides = {}) {
  return { sessionId: 'desktop', epoch: 'epoch-1', messageId: 'msg-1', ...overrides }
}

export function freshOrigin(overrides = {}) {
  return makeOrigin({ messageId: 'msg-' + randomUUID(), ...overrides })
}

export function toHandoffResult(requestId, reply) {
  return {
    type: 'work.handoff.result',
    requestId,
    ok: reply.ok,
    ...(reply.status ? { status: reply.status } : {}),
    ...(reply.data !== undefined ? { data: reply.data } : {}),
    ...(reply.error ? { error: reply.error } : {}),
  }
}

export function assertErr(res, code, msg) {
  assert.equal(res.ok, false, msg)
  assert.equal(res.error.code, code, msg)
  return res
}

export function assertOk(res, fields = {}, msg) {
  assert.equal(res.ok, true, msg)
  for (const [key, value] of Object.entries(fields)) {
    assert.deepEqual(res.data[key], value, msg ? `${msg} (${key})` : key)
  }
  return res
}

export function createWorkspaceFixture(t, {
  prefix,
  projects,
  initialHandoff = true,
  availableProviders = ['codex'],
  clockStart = null,
  background,
  trackRelease = false,
  details,
  workspaceOptions = {},
  extendCall,
  includeSessionIdOnFinish = false,
  defaultOrigin = makeOrigin,
  onFrame,
} = {}) {
  const root = tempRoot(prefix)
  const directory = join(root, 'data')
  mkdirSync(directory)
  const projectDirs = projects.map(name => {
    const dir = join(root, name)
    mkdirSync(dir)
    return dir
  })
  if (clockStart !== null) {
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: clockStart })
  }
  let handoffAllowed = initialHandoff
  let workspace
  const calls = []
  const released = []
  const runner = {
    inspect: name => ({
      available: availableProviders.includes(name),
      name: name === 'codex' ? 'Codex' : name === 'agy' ? 'Antigravity' : name,
      model: '',
      reason: availableProviders.includes(name) ? '' : '未安装执行器',
    }),
    agentEnabled: driver => availableProviders.includes(driver),
    notices: () => true,
    ...(background !== undefined ? { background: () => background } : {}),
    ...(trackRelease ? { release(threadId) { released.push(threadId) } } : {}),
    run(options) {
      const deferred = Promise.withResolvers()
      const call = {
        ...options,
        finish(status = 'completed', error = '') {
          deferred.resolve({
            status,
            ...(includeSessionIdOnFinish ? { sessionId: 'cli-' + options.threadId } : {}),
            ...(error ? { error } : {}),
          })
        },
        reply(text, phase = 'final_answer') {
          options.onEvent({ type: 'delta', id: 'ans-' + randomUUID(), text, phase })
        },
      }
      extendCall?.(call, options)
      calls.push(call)
      options.signal.addEventListener('abort', () => call.finish('cancelled'), { once: true })
      options.onEvent({ type: 'session', sessionId: 'cli-' + options.threadId, model: 'test-model' })
      return deferred.promise
    },
  }
  const reopen = () => {
    workspace = openWorkspace({
      directory,
      protectedRoots: [],
      runner,
      ...(details ? { details, detailsEnabled: () => true } : {}),
      handoffEnabled: () => handoffAllowed,
      ...workspaceOptions,
    })
    if (onFrame) workspace.subscribe(onFrame)
  }
  reopen()
  t.after(async () => { await workspace?.close() })

  const dbPath = join(directory, DESKTOP.files.workDirectory, DESKTOP.files.workStore)
  const ui = (type, body = {}, ok = true) => {
    const res = workspace.handle({ requestId: randomUUID(), type, ...body })
    assert.equal(res.ok, ok, `${type}: ${res.error}`)
    return res
  }
  const handoff = (op, args = {}, origin = defaultOrigin()) =>
    workspace.handleCompanion({ type: 'companionHandoff', requestId: 'req-' + randomUUID(), op, args, origin })
  const thread = id => ui('snapshot').state.threads.find(item => item.id === id)
  const startTurn = async (threadId, draft, inputId = randomUUID()) => {
    ui('saveDraft', { threadId, draft })
    ui('startTurn', { threadId, inputId, draft })
    await flushImmediate()
    return calls.at(-1)
  }
  const runTurn = async (threadId, draft, { reply, phase = 'final_answer', status = 'completed', error = '', inputId } = {}) => {
    const call = await startTurn(threadId, draft, inputId)
    if (reply !== undefined) call.reply(reply, phase)
    call.finish(status, error)
    await flushImmediate()
    return call
  }
  const answerApproval = async (threadId, approvalPromise, optionIndex = 0) => {
    const snap = thread(threadId)
    const approval = snap.approvals[0]
    ui('answer', { threadId, turnId: snap.turnId, approvalId: approval.id, optionId: approval.options[optionIndex].id })
    return approvalPromise
  }
  const withDb = fn => {
    const raw = new DatabaseSync(dbPath)
    try { return fn(raw) } finally { raw.close() }
  }

  return {
    root,
    directory,
    projectA: projectDirs[0],
    projectB: projectDirs[1],
    dbPath,
    calls,
    released,
    get workspace() { return workspace },
    reopen,
    async restart() {
      await workspace.close()
      reopen()
    },
    setAllowed(value) { handoffAllowed = value },
    ui,
    handoff,
    thread,
    startTurn,
    runTurn,
    answerApproval,
    withDb,
  }
}

export async function startFakeOpenAi(t, script) {
  const requests = []
  let index = 0
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : {}
      requests.push(body)
      const step = typeof script === 'function'
        ? await script(body, requests.length - 1)
        : script[Math.min(index++, script.length - 1)]
      if (step.error) {
        res.writeHead(step.error === true ? 500 : step.error)
        res.end('boom')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (step.wait) await step.wait
      if (step.destroy) {
        if (step.text) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: step.text } }] })}\n\n`)
        res.destroy()
        return
      }
      const delta = step.tool
        ? {
            tool_calls: [{
              index: 0,
              id: step.tool.id || 'call_1',
              type: 'function',
              function: { name: step.tool.name, arguments: JSON.stringify(step.tool.arguments ?? {}) },
            }],
          }
        : { content: step.text ?? '' }
      const finishReason = step.tool ? 'tool_calls' : (step.finishReason || 'stop')
      res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` }
}

export function childEnv(home, dsh = join(home, 'dsh')) {
  return { ...process.env, CHONKYFISH_DESKTOP_HOME: home, DSH_HOME: dsh, CHONKYFISH_DESKTOP_PARENT: '1' }
}

async function closeChild(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  const exited = once(proc, 'exit')
  proc.stdin.end()
  await exited
}

export function spawnWorkHost(t, { env, plugins, onMessage }) {
  const proc = spawn(process.execPath, [workHostPath], {
    env: { ...env, CHONKYFISH_WORK_PLUGINS: plugins },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => closeChild(proc))
  const pending = new Map()
  createInterface({ input: proc.stdout }).on('line', line => {
    const msg = JSON.parse(line)
    if (onMessage?.(msg)) return
    const cb = pending.get(msg.requestId)
    if (cb) {
      pending.delete(msg.requestId)
      cb(msg)
    }
  })
  return {
    proc,
    send(payload) { proc.stdin.write(JSON.stringify(payload) + '\n') },
    ask(payload) {
      return new Promise(resolve => {
        pending.set(payload.requestId, resolve)
        proc.stdin.write(JSON.stringify(payload) + '\n')
      })
    },
  }
}

export function spawnPageServer(t, { env, onLine }) {
  const proc = spawn(process.execPath, [pageServerPath], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => closeChild(proc))
  const ready = Promise.withResolvers()
  let catalog
  createInterface({ input: proc.stdout }).on('line', line => {
    if (line.startsWith('PLUGINS=')) catalog = JSON.parse(line.slice('PLUGINS='.length))
    if (line.startsWith('PORT=')) ready.resolve({ port: Number(line.slice('PORT='.length)), catalog })
    onLine?.(line)
  })
  return {
    proc,
    ready: ready.promise,
    send(payload) { proc.stdin.write(JSON.stringify(payload) + '\n') },
  }
}

export function makeFakePi(dir, script) {
  const fakePi = join(dir, 'fake-pi.mjs')
  writeFileSync(fakePi, script)
  const log = []
  const pi = createPiHost({
    command: process.execPath,
    argsPrefix: [fakePi],
    sessionDir: join(dir, 'pi-sessions'),
    spawnImpl(cmd, args, opts) {
      log.push({ args, env: opts.env })
      return spawn(cmd, args, opts)
    },
  })
  return { pi, log }
}
