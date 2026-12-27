// Shared test transport. Every job uses a fresh ephemeral thread.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'

export async function withIsolatedModel({ model, developerInstructions, handle }, run) {
  const child = spawn(process.platform === 'win32' ? 'codex.exe' : 'codex', ['app-server', '--stdio'], {
    cwd: tmpdir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const pending = new Map()
  let serial = 0, current
  const send = msg => child.stdin.write(JSON.stringify(msg) + '\n')
  function rpc(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++serial
      pending.set(id, { resolve, reject })
      send({ method, params, id })
    })
  }
  async function receive(msg) {
    const { id, method, params: p } = msg
    if (!method) {
      const target = pending.get(id)
      pending.delete(id)
      if (msg.error) target?.reject(new Error(msg.error.message))
      else target?.resolve(msg.result)
      return
    }
    if (id != null) {
      if (method !== 'item/tool/call' || !current || current.threadId !== p.threadId ||
          !current.job.dynamicTools.some(t => t.name === p.tool)) {
        send({ id, error: { code: -32601, message: 'Unavailable in isolated evaluation' } })
        return
      }
      const { records, trace } = await handle(current.job, p.arguments, current.turnIndex)
      current.calls.push(trace)
      const data = { records }
      const result = p.supportedResultFormat === 'structuredContent'
        ? { success: true, structuredContent: data }
        : { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(data) }] }
      send({ id, result })
      return
    }
    if (!current || current.threadId !== p?.threadId) return
    if (method === 'item/completed' && p.item.type === 'agentMessage') current.reply = p.item.text
    if (method === 'turn/completed') current.complete(p.turn)
  }
  createInterface({ input: child.stdout }).on('line', line => receive(JSON.parse(line)).catch(err => {
    console.error(err)
    child.kill()
  }))
  child.on('exit', () => {
    for (const req of pending.values()) req.reject(new Error('app-server exited'))
    current?.complete({ status: 'server exited' })
  })
  const timer = setTimeout(() => child.kill(), 120000)
  async function runTurn(job, threadId, text, start, turnIndex) {
    timer.refresh()
    const done = new Promise(resolve => { current = { job, threadId, turnIndex, calls: [], reply: '', complete: resolve } })
    const { turn: started } = await rpc('turn/start', { threadId, effort: 'low', input: [{ type: 'text', text }] })
    const turn = await done
    if (turn.status !== 'completed') throw new Error(turn.error?.message ?? turn.status)
    assert.equal(turn.id, started.id)
    const { calls, reply } = current
    assert.ok(reply.trim())
    current = null
    return { calls, reply, ms: Math.round(performance.now()-start) }
  }
  try {
    await rpc('initialize', { clientInfo: { name: 'fish_memory_eval', version: '1.0.0' }, capabilities: { experimentalApi: true } })
    send({ method: 'initialized' })
    const models = await rpc('model/list', {})
    assert.ok(models.data.some(m => m.model === model))
    return await run(async job => {

      timer.refresh()
      const start = performance.now()
      const info = await rpc('thread/start', {
        ephemeral: true, isolatedDynamicTools: true, dynamicTools: job.dynamicTools,
        model, allowProviderModelFallback: false, baseInstructions: job.baseInstructions, developerInstructions,
        environments: [], selectedCapabilityRoots: [],
      })
      assert.equal(info.model, model)
      assert.ok(info.isolatedDynamicTools)
      const threadId = info.thread.id
      const messages = Array.isArray(job.message) ? job.message : [job.message]
      const turns = []
      for (const text of messages) {
        turns.push(await runTurn(job, threadId, text, turns.length ? performance.now() : start, turns.length))
      }
      const row = { id: job.id, digest: job.digest, model: info.model, ...(Array.isArray(job.message) ? { turns } : turns[0]) }
      await rpc('thread/unsubscribe', { threadId })
      return row
    })
  } finally {
    clearTimeout(timer)
    child.stdin.end()
    child.kill()
  }
}
