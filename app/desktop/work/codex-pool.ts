import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { cliEnvironment } from './cli.ts'
import type {
  CliChildLike,
  CliHandle,
  CodexPool,
  CodexPoolOptions,
  CodexPoolStats,
  CodexScope,
  CodexScopeInput,
  LeaseRecord,
  LeaseState,
  PhysicalCliChild,
  PoolAcquireRequest,
  PoolLease,
  PoolProcess,
} from './executor-types.ts'
import type { CodexVirtualClientHandle } from './protocol/codex-types.ts'

const NEUTRAL_ENV: Readonly<Record<string, string | undefined>> = Object.freeze({})
const FAIL = Symbol('non-canonical')

function canonicalize(value: unknown, seen: Set<object>): unknown {
  if (value === null) return null
  if (typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : FAIL
  if (typeof value === 'bigint') return { $bigint: value.toString() }
  if (typeof value !== 'object' || seen.has(value)) return FAIL
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const items: unknown[] = new Array(value.length)
      for (let i = 0; i < value.length; i++) {
        const item: unknown = value[i]
        if (item === undefined) { items[i] = { $undef: 1 }; continue }
        const entry = canonicalize(item, seen)
        if (entry === FAIL) return FAIL
        items[i] = entry
      }
      return items
    }
    const proto: unknown = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return FAIL
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      const item = record[key]
      if (item === undefined) continue
      const entry = canonicalize(item, seen)
      if (entry === FAIL) return FAIL
      out[key] = entry
    }
    return out
  } finally { seen.delete(value) }
}

const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export const childDisconnected = (child: CliChildLike | null | undefined): boolean =>
  !child || !child.stdin?.writable || Boolean(child.stdin?.destroyed) ||
  Boolean(child.stdout?.readableEnded) ||
  Boolean(child.stdout && 'destroyed' in child.stdout && child.stdout.destroyed) ||
  child.exitCode != null || child.signalCode != null

function detachListeners(proc: PoolProcess): void {
  const child = proc.cli?.child
  if (!child || !proc.onPhysicalClose) return
  const listener = proc.onPhysicalClose
  if (typeof child.off === 'function') {
    child.off('exit', listener)
    child.off('error', listener)
  } else {
    child.removeListener?.('exit', listener)
    child.removeListener?.('error', listener)
  }
  const stdin = child.stdin
  if (stdin) {
    if (typeof stdin.off === 'function') stdin.off('error', listener)
    else stdin.removeListener?.('error', listener)
  }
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
}: CodexScopeInput): CodexScope | null {
  const normalizedInstanceId = instanceId ?? provider
  const generation = runtime?.generation ?? ''
  const seen = new Set<object>()
  const canonicalRuntime = runtime === undefined ? null : canonicalize(runtime, seen)
  const canonicalMcp = canonicalize(mcpServers, seen)
  const canonicalEnv = canonicalize(processEnv, seen)
  if (canonicalRuntime === FAIL || canonicalMcp === FAIL || canonicalEnv === FAIL) return null
  // Reuse already-canonicalized runtime.env instead of traversing it a second time.
  const runtimeEnv = canonicalRuntime && typeof canonicalRuntime === 'object' && 'env' in canonicalRuntime
    ? (canonicalRuntime as { env?: unknown }).env ?? null
    : null
  const accountPayload = {
    codexHome: processEnv?.CODEX_HOME ?? '',
    env: runtimeEnv,
    home: processEnv?.HOME ?? '',
    xdgConfigHome: processEnv?.XDG_CONFIG_HOME ?? null,
  }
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
}: CodexPoolOptions): CodexPool {
  const byKey = new Map<string, PoolProcess>()
  const byInstance = new Map<string, Set<PoolProcess>>()
  const allProcesses = new Set<PoolProcess>()
  const empty = new Set<PoolProcess>()
  const parkedOnly = new Set<PoolProcess>()
  const stopping = new Set<Promise<unknown>>()
  const counters = { launches: 0, launchFailures: 0, reuses: 0, evictions: 0, invalidations: 0, closes: 0 }
  let closed = false

  function trackStop(promise: Promise<unknown>): Promise<unknown> {
    stopping.add(promise)
    const done = (): void => { stopping.delete(promise) }
    promise.then(done, done)
    return promise
  }

  function syncBucket(proc: PoolProcess): void {
    empty.delete(proc)
    parkedOnly.delete(proc)
    if (proc.closed || proc.dead || proc.draining) return
    if (proc.leases.size === 0) empty.add(proc)
    else if (proc.activeCount === 0 && proc.bgCount === 0) parkedOnly.add(proc)
  }

  function remove(proc: PoolProcess): void {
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
  function closeProcess(proc: PoolProcess): Promise<unknown> {
    if (proc.stop) return proc.stop
    proc.closed = proc.dead = proc.draining = true
    remove(proc)
    detachListeners(proc)
    if (proc.registered) counters.closes++
    proc.controller.abort()
    let stop: unknown
    if (proc.mux) {
      try { stop = proc.mux.close() }
      catch { try { stop = proc.cli?.close() } catch { /* ignore close error */ } }
    } else if (proc.cli) {
      try { stop = proc.cli.close() } catch { /* ignore close error */ }
    }
    proc.stop = trackStop(Promise.resolve(stop).catch(() => {}))
    return proc.stop
  }

  function invalidate(proc: PoolProcess, notify = true): Promise<unknown> {
    if (proc.closed) return proc.stop ?? Promise.resolve()
    proc.dead = proc.draining = true
    remove(proc)
    if (proc.registered) counters.invalidations++
    if (notify) proc.onDisconnect?.(proc, 'disconnect')
    return closeProcess(proc)
  }

  // Keep draining processes in allProcesses/byInstance until closeProcess runs,
  // so host close() and releaseInstance() can always terminate them.
  function retireProcess(proc: PoolProcess): void {
    if (proc.closed || proc.draining) return
    proc.draining = true
    if (byKey.get(proc.key) === proc) byKey.delete(proc.key)
    empty.delete(proc)
    parkedOnly.delete(proc)
    proc.onDisconnect?.(proc, 'stale')
    if (proc.leases.size === 0) closeProcess(proc)
  }

  function retireStale(instanceId: string, generation: string | number, accountKey: string): void {
    const group = byInstance.get(instanceId)
    if (!group) return
    for (const proc of [...group]) {
      if (proc.generation !== generation || proc.accountKey !== accountKey) retireProcess(proc)
    }
  }

  function trim(): void {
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

  function attachLease(proc: PoolProcess, virtual: CodexVirtualClientHandle, reused: boolean): PoolLease {
    const state: LeaseRecord = { state: 'active', hasBackground: false, closed: false, stop: undefined }
    proc.leases.add(state)
    proc.activeCount++
    syncBucket(proc)

    function setState(nextState: LeaseState, nextBg = state.hasBackground): void {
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

    function closeLease(): Promise<unknown> | undefined {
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
      } else if (!closed) trim()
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
        if (proc.sessions.size > DESKTOP.work.maxEntries) {
          const oldest = proc.sessions.values().next().value
          if (oldest !== undefined) proc.sessions.delete(oldest)
        }
      },
      isSolo: () => proc.leases.size === 1 && proc.leases.has(state),
      invalidate: () => invalidate(proc, true),
    }
  }

  const validVirtual = (virtual: CodexVirtualClientHandle | null | undefined): virtual is CodexVirtualClientHandle =>
    Boolean(virtual?.child?.stdin && virtual.child.stdout && typeof virtual.close === 'function' && !childDisconnected(virtual.child))

  function spawnProcess({ key, instanceId, generation, accountKey, provider, cwd, runtime, onDisconnect }: PoolAcquireRequest): PoolLease {
    if (!isAbsolute(cwd)) throw new Error('执行器工作目录无效。')
    const controller = new AbortController()
    let cli: CliHandle<PhysicalCliChild>
    try { cli = launch(provider, cwd, controller.signal, NEUTRAL_ENV, runtime) }
    catch (error) { counters.launchFailures++; controller.abort(); throw error }
    if (!cli?.child?.pid || childDisconnected(cli.child)) {
      counters.launchFailures++
      controller.abort()
      if (cli?.close) try { trackStop(Promise.resolve(cli.close()).catch(() => {})) } catch { /* ignore cleanup error */ }
      throw new Error('无法启动本机执行器。')
    }
    const proc: PoolProcess = {
      key, instanceId, generation, accountKey, cli, controller,
      mux: null, leases: new Set(), sessions: new Set(), activeCount: 0, bgCount: 0,
      dead: false, draining: false, closed: false, registered: false, stop: null,
      onDisconnect, onPhysicalClose: null,
    }
    const onPhysicalClose = (): void => { invalidate(proc, true) }
    proc.onPhysicalClose = onPhysicalClose
    cli.child.once?.('exit', onPhysicalClose)
    cli.child.once?.('error', onPhysicalClose)
    cli.child.stdin?.once('error', onPhysicalClose)
    let virtual: CodexVirtualClientHandle
    try {
      proc.mux = createMultiplexer(cli, {
        onClose: onPhysicalClose,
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
    let group = byInstance.get(instanceId)
    if (!group) byInstance.set(instanceId, group = new Set())
    group.add(proc)
    allProcesses.add(proc)
    return attachLease(proc, virtual, false)
  }

  function acquire(request: PoolAcquireRequest): PoolLease {
    if (closed) throw new Error('Codex 进程池已关闭。')
    const { key, instanceId, generation, accountKey } = request
    retireStale(instanceId, generation, accountKey)
    const existing = byKey.get(key)
    if (existing) {
      if (existing.closed || existing.dead || existing.draining || childDisconnected(existing.cli.child)) {
        invalidate(existing, true)
      } else {
        try {
          const virtual = existing.mux!.open()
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
  function prepareResume(instanceId: string, id: string, key: string | null): Promise<unknown> | undefined {
    const group = byInstance.get(instanceId)
    if (!group) return
    for (const proc of group) {
      if (!proc.sessions.has(id) || (proc.key === key && !proc.draining)) continue
      if (proc.activeCount || proc.bgCount) return
      retireProcess(proc)
      return proc.stop ?? undefined
    }
  }

  function releaseInstance(instanceId: string): Promise<PromiseSettledResult<unknown>[]> {
    const group = byInstance.get(instanceId)
    if (!group) return Promise.resolve([])
    return Promise.allSettled([...group].map(proc => { proc.draining = true; return closeProcess(proc) }))
  }

  function stats(): CodexPoolStats {
    let handles = 0
    for (const proc of allProcesses) handles += proc.leases.size
    return { ...counters, processes: allProcesses.size, emptyProcesses: empty.size, parkedOnlyProcesses: parkedOnly.size, handles }
  }

  async function close(): Promise<void> {
    closed = true
    for (const proc of [...allProcesses]) closeProcess(proc)
    await Promise.allSettled(stopping)
  }

  return { acquire, prepareResume, retireStale, trim, releaseInstance, stats, close }
}
