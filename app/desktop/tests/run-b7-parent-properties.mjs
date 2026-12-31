import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../../core/contracts/spec.ts'

const { pluginId, command, reply } = DESKTOP.scheduledTasks

// b4062d0 + ba3bcef. The selection is durable. The loaded instance changes only on restart.
test('桌面控制管道在交错启停、旧版写入和重启时仅允许当前获授权的实例读取定时任务', async t => {
  const home = mkdtempSync(join(tmpdir(), 'cf-parent-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'product')
  const directory = join(root, DESKTOP.dataDir)
  const selection = join(directory, DESKTOP.files.pluginState)
  const env = {
    ...process.env, HOME: home, CFFIXED_USER_HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, 'Local'),
    CHONKYFISH_DESKTOP_PARENT: '1', CHONKYFISH_DESKTOP_HOME: root, DSH_HOME: join(home, 'cli'),
    CODEX_HOME: join(home, 'codex'), AGY_HOME: join(home, 'agy'), XDG_CONFIG_HOME: join(home, 'config'),
    TMPDIR: join(home, 'tmp'), TMP: join(home, 'tmp'), TEMP: join(home, 'tmp'),
  }
  mkdirSync(env.TMPDIR)
  let seed = 0x7b4062d0
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)
  let enabled = true
  let revision
  for (let cycle = 0; cycle < 3; cycle++) {
    const loaded = enabled
    const child = spawn(process.execPath, [fileURLToPath(new URL('../page-server.ts', import.meta.url))],
      { env, stdio: ['pipe', 'pipe', 'inherit'] })
    const exit = once(child, 'exit')
    const timeout = setTimeout(() => child.kill('SIGKILL'), DESKTOP.plugins.startupTimeoutMs)
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    async function receive(key) {
      for (;;) {
        const { value, done } = await lines.next()
        assert.ok(!done, 'missing ' + key)
        if (value.startsWith('PREF:') || !value.includes('=')) continue
        const split = value.indexOf('=')
        assert.equal(value.slice(0, split), key)
        return JSON.parse(value.slice(split + 1))
      }
    }
    function send(message) {
      const bytes = Buffer.from(JSON.stringify(message) + '\n')
      const split = next() % bytes.length
      child.stdin.write(bytes.subarray(0, split))
      child.stdin.write(bytes.subarray(split))
    }
    function verify(catalog) {
      const row = catalog.plugins.find(item => item.id === pluginId)
      assert.equal(row.enabled, enabled)
      assert.equal(Boolean(row.pendingRestart), loaded !== enabled)
      assert.equal(catalog.active.includes(pluginId), loaded)
    }
    try {
      const initial = await receive('PLUGINS')
      verify(initial)
      if (revision !== undefined) assert.equal(initial.revision, revision)
      revision = initial.revision
      assert.ok(await receive('PORT') > 0)
      for (const invalid of [null, 1, [], {}, '__proto__']) {
        const before = readFileSync(selection)
        for (const key of ['id', 'enabled', 'revision']) {
          send({ type: 'plugins.set', id: pluginId, enabled: !enabled, revision, [key]: invalid })
          assert.equal((await receive('PLUGIN_RESULT')).ok, false)
          assert.deepEqual(readFileSync(selection), before)
        }
      }
      for (let step = 0; step < 24; step++) {
        const final = step === 23
        const stale = !final && next() % 4 === 0
        const target = final ? !loaded : next() >= 0x80000000
        const before = readFileSync(selection)
        send({ type: 'plugins.set', id: pluginId, enabled: target, revision: stale ? 'old-' + revision : revision })
        if (stale) {
          assert.equal((await receive('PLUGIN_RESULT')).ok, false)
          assert.deepEqual(readFileSync(selection), before)
        } else {
          const catalog = await receive('PLUGINS')
          if (target === enabled) {
            assert.equal(catalog.revision, revision)
            assert.deepEqual(readFileSync(selection), before)
          } else {
            assert.notEqual(catalog.revision, revision)
          }
          revision = catalog.revision
          enabled = target
          verify(catalog)
          assert.deepEqual(await receive('PLUGIN_RESULT'), { ok: true, revision })
        }
        const outdated = !final && next() % 3 === 0
        const requestId = 'schedule-' + cycle + '-' + step
        send({ type: command, requestId, revision: outdated ? 'old-' + revision : revision, input: { action: 'list' } })
        const result = await receive(reply)
        assert.equal(result.requestId, requestId)
        const permitted = loaded && enabled
        assert.equal(result.ok, permitted && !outdated)
        if (result.ok) assert.deepEqual(result.items, [])
        else assert.equal(result.error.code, permitted ? 'VERSION_CONFLICT' : 'DISABLED')
      }
      child.stdin.end(cycle % 2 ? '' : '{"type":"shutdown"}\n')
      const remaining = []
      for await (const line of lines) if (line.startsWith('SHUTDOWN=')) remaining.push(line)
      assert.deepEqual(remaining, ['SHUTDOWN=OK'])
      assert.equal((await exit)[0], 0)
      assert.equal(existsSync(join(directory, DESKTOP.files.running)), false)
    } finally {
      clearTimeout(timeout)
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
      await exit
    }
  }
})
