import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.js'
import { cliEnvironment } from './cli.js'

const NEUTRAL_ENV = Object.freeze({})
const FAIL = Symbol('non-canonical')

function canonicalize(value, seen) {
  if (value === null) return null
  const type = typeof value
  if (type === 'boolean' || type === 'string') return value
  if (type === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : FAIL
  if (type === 'bigint') return { $bigint: value.toString() }
  if (type !== 'object' || seen.has(value)) return FAIL
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const items = []
      for (const item of value) {
        if (item === undefined) { items.push({ $undef: 1 }); continue }
        const entry = canonicalize(item, seen)
        if (entry === FAIL) return FAIL
        items.push(entry)
      }
      return items
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return FAIL
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue
      const entry = canonicalize(value[key], seen)
      if (entry === FAIL) return FAIL
      out[key] = entry
    }
    return out
  } finally { seen.delete(value) }
}

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export const childDisconnected = child =>
  !child || !child.stdin?.writable || Boolean(child.stdin?.destroyed) ||
  Boolean(child.stdout?.readableEnded) || Boolean(child.stdout?.destroyed) ||
  child.exitCode != null || child.signalCode != null

function detachListeners(proc) {
  const child = proc.cli?.child
  if (!child || !proc.onPhysicalClose) return
  const off = typeof child.off === 'function' ? 'off' : 'removeListener'
  child[off]?.('exit', proc.onPhysicalClose)
  child[off]?.('error', proc.onPhysicalClose)
  child.stdin?.[off]?.('error', proc.onPhysicalClose)
}

export function codexScope({
  instanceId,
  provider,
  cwd,
  project,
  binaryIdentity,
  mcpServers = [],
  runtime,
  processEnv = cliEnvironment(provider, runtime),
}) {
  const normalizedInstanceId = instanceId ?? provider
  const generation = runtime?.generation ?? ''
  const canonicalRuntime = runtime === undefined ? null : canonicalize(runtime, new Set())
  const canonicalMcp = canonicalize(mcpServers, new Set())
  const canonicalEnv = canonicalize(processEnv, new Set())
  if (canonicalRuntime === FAIL || canonicalMcp === FAIL || canonicalEnv === FAIL) return null
  const accountPayload = canonicalize({
    codexHome: processEnv?.CODEX_HOME ?? '',
    home: processEnv?.HOME ?? '',
    xdgConfigHome: processEnv?.XDG_CONFIG_HOME ?? null,
    env: runtime?.env ?? null,
  }, new Set())
  if (accountPayload === FAIL) return null
  return {
    key: digest({
      provider,
      instanceId: normalizedInstanceId,
      generation,
      binaryIdentity: binaryIdentity ?? null,
      cwd,
      device: project?.device ?? null,
      inode: project?.inode ?? null,
      env: canonicalEnv,
      mcpServers: canonicalMcp,
      runtime: canonicalRuntime,
    }),
    instanceId: normalizedInstanceId,
    generation,
    accountKey: digest(accountPayload),
  }
}

export function createCodexPool({
  launch,
  createMultiplexer,
  maxIdleProcesses = DESKTOP.work.maxIdleProcesses,
  maxEmptyProcesses = DESKTOP.work.maxIdleProcesses,
} = {}) {
  const byKey = new Map(), byInstance = new Map(), allProcesses = new Set()
  const empty = new Set(), parkedOnly = new Set(), stopping = new Set()
  const counters = { launches: 0, launchFailures: 0, reuses: 0, evictions: 0, invalidations: 0, closes: 0 }
  let closed = false

  function trackStop(promise) {
    stopping.add(promise)
    const done = () => stopping.delete(promise)
    promise.then(done, done)
    return promise
  }

  function syncBucket(proc) {
    empty.delete(proc)
    parkedOnly.delete(proc)
    if (proc.closed || proc.dead || proc.draining) return
    if (proc.leases.size === 0) empty.add(proc)
    else if (proc.activeCount === 0 && proc.bgCount === 0) parkedOnly.add(proc)
  }

  function remove(proc) {
    if (byKey.get(proc.key) === proc) byKey.delete(proc.key)
    const group = byInstance.get(proc.instanceId)
    if (group) {
      group.delete(proc)
      if (!group.size) byInstance.delete(proc.instanceId)
    }
    allProcesses.delete(proc)
    empty.delete(proc)
    parkedOnly.delete(proc)
  }

  // The multiplexer owns cli.close() once created. Fall back to cli.close()
  // only when the mux was never created or threw synchronously on close().
  function closeProcess(proc) {
    if (proc.stop) return proc.stop
    proc.closed = proc.dead = proc.draining = true
    remove(proc)
    detachListeners(proc)
    if (proc.registered) counters.closes++
    proc.controller.abort()
    let stop
    if (proc.mux) {
      try { stop = proc.mux.close() }
      catch { try { stop = proc.cli?.close() } catch { /* ignore close error */ } }
    } else if (proc.cli) {
      try { stop = proc.cli.close() } catch { /* ignore close error */ }
    }
    proc.stop = trackStop(Promise.resolve(stop).catch(() => {}))
    return proc.stop
  }

  function invalidate(proc, notify = true) {
    if (proc.closed) return proc.stop
    proc.dead = proc.draining = true
    remove(proc)
    if (proc.registered) counters.invalidations++
    if (notify) proc.onDisconnect?.(proc, 'disconnect')
    return closeProcess(proc)
  }

  // Keep draining processes in allProcesses/byInstance until closeProcess runs,
  // so host close() and releaseInstance() can always terminate them.
  function retireProcess(proc) {
    if (proc.closed || proc.draining) return
    proc.draining = true
    if (byKey.get(proc.key) === proc) byKey.delete(proc.key)
    empty.delete(proc)
    parkedOnly.delete(proc)
    proc.onDisconnect?.(proc, 'stale')
    if (proc.leases.size === 0) closeProcess(proc)
  }

  function retireStale(instanceId, generation, accountKey) {
    const group = byInstance.get(instanceId)
    if (!group) return
    for (const proc of [...group]) {
      if (proc.generation !== generation || proc.accountKey !== accountKey) retireProcess(proc)
    }
  }

  function trim() {
    if (closed) return
    while (empty.size > maxEmptyProcesses || (empty.size > 0 && empty.size + parkedOnly.size > maxIdleProcesses)) {
      const oldest = empty.values().next().value
      if (!oldest) break
      empty.delete(oldest)
      if (oldest.closed || oldest.dead || oldest.draining || oldest.leases.size > 0 || oldest.activeCount > 0 || oldest.bgCount > 0) continue
      counters.evictions++
      closeProcess(oldest)
    }
  }

  function attachLease(proc, virtual, reused) {
    const state = { state: 'active', hasBackground: false, closed: false, stop: undefined }
    proc.leases.add(state)
    proc.activeCount++
    syncBucket(proc)

    function setState(nextState, nextBg = state.hasBackground) {
      if (state.closed) return
      const bg = Boolean(nextBg)
      if (state.state !== nextState) {
        proc.activeCount += nextState === 'active' ? 1 : -1
        state.state = nextState
      }
      if (state.hasBackground !== bg) {
        proc.bgCount += bg ? 1 : -1
        state.hasBackground = bg
      }
      syncBucket(proc)
    }

    function closeLease() {
      if (state.closed) return state.stop
      state.closed = true
      proc.leases.delete(state)
      if (state.state === 'active') proc.activeCount--
      if (state.hasBackground) proc.bgCount--
      syncBucket(proc)
      try { state.stop = Promise.resolve(virtual.close()).catch(() => {}) }
      catch { state.stop = Promise.resolve() }
      if (proc.leases.size === 0 && (proc.draining || proc.dead)) {
        state.stop = Promise.allSettled([state.stop, closeProcess(proc)])
      }
      else if (!closed) trim()
      return state.stop
    }

    return {
      cli: { child: virtual.child, close: closeLease },
      process: proc,
      reused,
      setState,
      setBackground: hasBackground => setState(state.state, hasBackground),
      rememberSession(id) {
        // Unsubscribing releases the subscription, not necessarily the rollout writer.
        proc.sessions.delete(id)
        proc.sessions.add(id)
        if (proc.sessions.size > DESKTOP.work.maxEntries) proc.sessions.delete(proc.sessions.values().next().value)
      },
      isSolo: () => proc.leases.size === 1 && proc.leases.has(state),
      invalidate: () => invalidate(proc, true),
    }
  }

  const validVirtual = virtual =>
    Boolean(virtual?.child?.stdin && virtual.child.stdout && typeof virtual.close === 'function' && !childDisconnected(virtual.child))

  function spawnProcess({ key, instanceId, generation, accountKey, provider, cwd, runtime, onDisconnect }) {
    if (!isAbsolute(cwd)) throw new Error('执行器工作目录无效。')
    const controller = new AbortController()
    let cli
    try { cli = launch(provider, cwd, controller.signal, NEUTRAL_ENV, runtime) }
    catch (error) { counters.launchFailures++; controller.abort(); throw error }
    if (!cli?.child?.pid || childDisconnected(cli.child)) {
      counters.launchFailures++
      controller.abort()
      if (cli?.close) try { trackStop(Promise.resolve(cli.close()).catch(() => {})) } catch { /* ignore cleanup error */ }
      throw new Error('无法启动本机执行器。')
    }
    const proc = {
      key, instanceId, generation, accountKey, cli, controller,
      mux: null, leases: new Set(), sessions: new Set(), activeCount: 0, bgCount: 0,
      dead: false, draining: false, closed: false, registered: false, stop: null,
      onDisconnect, onPhysicalClose: null,
    }
    proc.onPhysicalClose = () => { invalidate(proc, true) }
    cli.child.once('exit', proc.onPhysicalClose)
    cli.child.once('error', proc.onPhysicalClose)
    cli.child.stdin?.once('error', proc.onPhysicalClose)
    let virtual
    try {
      proc.mux = createMultiplexer(cli, {
        onClose: proc.onPhysicalClose,
        onRetire: () => retireProcess(proc),
      })
      if (!proc.mux || typeof proc.mux.open !== 'function' || typeof proc.mux.close !== 'function' || proc.dead) {
        throw new Error('无法创建 Codex 复用器。')
      }
      virtual = proc.mux.open()
      if (!validVirtual(virtual) || proc.dead) {
        try { virtual?.close?.() } catch { /* ignore failed handle cleanup */ }
        throw new Error('无法打开 Codex 会话通道。')
      }
    } catch (error) {
      counters.launchFailures++
      invalidate(proc, false)
      throw error
    }
    proc.registered = true
    counters.launches++
    byKey.set(key, proc)
    if (!byInstance.has(instanceId)) byInstance.set(instanceId, new Set())
    byInstance.get(instanceId).add(proc)
    allProcesses.add(proc)
    return attachLease(proc, virtual, false)
  }

  function acquire(request) {
    if (closed) throw new Error('Codex 进程池已关闭。')
    const { key, instanceId, generation, accountKey } = request
    retireStale(instanceId, generation, accountKey)
    const existing = byKey.get(key)
    if (existing) {
      if (existing.closed || existing.dead || existing.draining || childDisconnected(existing.cli.child)) {
        invalidate(existing, true)
      } else {
        try {
          const virtual = existing.mux.open()
          if (!validVirtual(virtual) || existing.dead) {
            try { virtual?.close?.() } catch { /* ignore failed handle cleanup */ }
            throw new Error('复用通道无效。')
          }
          counters.reuses++
          return attachLease(existing, virtual, true)
        } catch {
          invalidate(existing, true)
        }
      }
    }
    return spawnProcess(request)
  }

  // Only hand off a known local writer. Never terminate an active sibling or
  // a process owned by another instance to obtain a thread lock.
  function prepareResume(instanceId, id, key) {
    const group = byInstance.get(instanceId)
    if (!group) return
    for (const proc of group) {
      if (!proc.sessions.has(id) || (proc.key === key && !proc.draining)) continue
      if (proc.activeCount || proc.bgCount) return
      retireProcess(proc)
      return proc.stop
    }
  }

  function releaseInstance(instanceId) {
    const group = byInstance.get(instanceId)
    if (!group) return Promise.resolve([])
    return Promise.allSettled([...group].map(proc => { proc.draining = true; return closeProcess(proc) }))
  }

  function stats() {
    let handles = 0
    for (const proc of allProcesses) handles += proc.leases.size
    return { ...counters, processes: allProcesses.size, emptyProcesses: empty.size, parkedOnlyProcesses: parkedOnly.size, handles }
  }

  async function close() {
    closed = true
    for (const proc of [...allProcesses]) closeProcess(proc)
    await Promise.allSettled(stopping)
  }

  return { acquire, prepareResume, retireStale, trim, releaseInstance, stats, close }
}
