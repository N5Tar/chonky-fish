import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DESKTOP } from '../../../../../../core/contracts/spec.ts'
import { createDetailsCache, makeSessionKeys } from '../cache.ts'

const INTERVAL = DESKTOP.work.details.statusIntervalMs
const rng = seed => {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('details cache: out-of-order superseding, eviction safety, and sync unchanged-refs fast path', () => {
  let clock = 1000
  const limits = { maxGitCache: 2, maxScriptsCache: 2, maxThreadCache: 2, maxBranchCache: 2, now: () => clock }
  const c = createDetailsCache(limits)
  const p = { id: 'p1', path: '/p' }
  const a = { id: 'a', projectId: 'p1', workspaceId: '', status: 'idle', turnId: '1' }
  const b = { id: 'b', projectId: 'p1', workspaceId: '', status: 'idle', turnId: '2' }
  const ka = makeSessionKeys(p, a, '/p', false), kb = makeSessionKeys(p, b, '/p', false)
  const projects = [p], threads = [a, b]
  const view = { state: { details: true, panelRevision: 1, projects, threads }, thread: a }
  c.sync(view, ka)
  // Exact repro: A starts before B in same project+cwd; B finishes 'new' first, then A finishes 'old'.
  const ta = c.begin('info', ka, ka.sessionKey, true)
  const tb = c.begin('info', kb, kb.sessionKey, true)
  c.finish(tb, { cwd: '/p', git: { branch: 'new' }, scripts: [{ name: 'new' }], usage: { total: 2 }, repositories: [{ name: 'r', pinned: false }] })
  const ra = c.finish(ta, { cwd: '/p', git: { branch: 'old' }, scripts: [{ name: 'old' }], usage: { total: 1 }, repositories: [{ name: 'r', pinned: true }] })
  assert.deepEqual([ra.gitUpdated, ra.scriptsUpdated, ra.threadUpdated], [false, false, true])
  assert.equal(c.readInfo(kb).git.branch, 'new')
  assert.equal(c.readInfo(kb).scripts[0].name, 'new')
  assert.equal(c.readInfo(ka).git.branch, 'new')
  assert.equal(c.readInfo(ka).scripts[0].name, 'new')
  assert.equal(c.readInfo(ka).usage.total, 1)
  assert.equal(c.readInfo(ka).repositories[0].pinned, true)

  // shortcuts vs info ordering (both directions) and same-session info/runtime out-of-order.
  const s1 = c.begin('shortcuts', ka, ka.projectId, true)
  const i2 = c.begin('info', kb, kb.sessionKey, true)
  c.finish(i2, { cwd: '/p', git: { branch: 'i2' }, scripts: [{ name: 'i2' }] })
  assert.equal(c.finish(s1, { scripts: [{ name: 's1' }] }).scriptsUpdated, false)
  assert.equal(c.readInfo(kb).scripts[0].name, 'i2')
  const i3 = c.begin('info', ka, ka.sessionKey, true)
  const s4 = c.begin('shortcuts', kb, kb.projectId, true)
  c.finish(s4, { scripts: [{ name: 's4' }] })
  const ri3 = c.finish(i3, { cwd: '/p', git: { branch: 'i3' }, scripts: [{ name: 'i3' }], usage: { total: 3 } })
  assert.deepEqual([ri3.gitUpdated, ri3.scriptsUpdated, ri3.threadUpdated], [true, false, true])
  assert.equal(c.readInfo(ka).scripts[0].name, 's4')
  assert.equal(c.readInfo(ka).git.branch, 'i3')
  const ia1 = c.begin('info', ka, ka.sessionKey, true), ia2 = c.begin('info', ka, ka.sessionKey, true)
  c.finish(ia2, { cwd: '/p', git: { branch: 'fresh' }, scripts: [{ name: 'fresh' }], usage: { total: 20 } })
  assert.equal(c.finish(ia1, { cwd: '/p', git: { branch: 'stale' }, scripts: [{ name: 'stale' }], usage: { total: 10 } }).applied, false)
  assert.equal(c.readInfo(ka).usage.total, 20)
  const rt1 = c.begin('runtime', ka, ka.sessionKey, true), rt2 = c.begin('runtime', ka, ka.sessionKey, true)
  c.finish(rt1, { jobs: [{ id: 'j0' }], servers: [{ port: 3000 }] })
  const rtOld = c.begin('runtime', ka, ka.sessionKey, true), rtNew = c.begin('runtime', ka, ka.sessionKey, true)
  c.finish(rtNew, { jobs: [{ id: 'j2' }] }, { logOnly: true })
  assert.equal(c.finish(rtOld, { jobs: [{ id: 'j1' }], servers: [{ port: 3001 }] }).applied, false)
  assert.equal(c.finish(rt2, { jobs: [{ id: 'j-mid' }], servers: [{ port: 3002 }] }).applied, false)
  assert.equal(c.readRuntime(ka).jobs[0].id, 'j2')

  // Eviction safety: evicting B after B settled must not allow older in-flight A to resurrect stale git/scripts.
  const p2 = { id: 'p2', path: '/p2' }, p3 = { id: 'p3', path: '/p3' }
  const t2 = { id: 't2', projectId: 'p2', workspaceId: '' }, t3 = { id: 't3', projectId: 'p3', workspaceId: '' }
  const k2 = makeSessionKeys(p2, t2, '/p2', false), k3 = makeSessionKeys(p3, t3, '/p3', false)
  const evView = { state: { details: true, panelRevision: 1, projects: [p, p2, p3], threads: [a, b, t2, t3] }, thread: a }
  c.sync(evView, ka)
  const oldA = c.begin('info', ka, ka.sessionKey, true)
  const newB = c.begin('info', kb, kb.sessionKey, true)
  c.finish(newB, { cwd: '/p', git: { branch: 'latest' }, scripts: [{ name: 'latest' }] })
  for (const [tk, dir] of [[k2, '/p2'], [k3, '/p3']]) {
    c.sync({ ...evView, thread: tk === k2 ? t2 : t3 }, tk)
    c.finish(c.begin('info', tk, tk.sessionKey, true), { cwd: dir, git: { branch: dir }, scripts: [{ name: dir }] })
  }
  const rOldA = c.finish(oldA, { cwd: '/p', git: { branch: 'ancient' }, scripts: [{ name: 'ancient' }], usage: { total: 9 } })
  assert.deepEqual([rOldA.gitUpdated, rOldA.scriptsUpdated], [false, false])
  assert.equal(c.readInfo(ka)?.git, undefined)
  assert.equal(c.infoDelay(ka, INTERVAL), 0)

  // Unchanged projects/threads refs fast path keeps cache intact and still detects panelRevision + same-thread key change.
  const fast = createDetailsCache(limits)
  fast.sync(view, ka)
  fast.finish(fast.begin('info', ka, ka.sessionKey, true), { cwd: '/p', git: { branch: 'main' }, scripts: [{ name: 's' }], usage: { total: 5 } })
  fast.sync(view, ka)
  assert.equal(fast.readInfo(ka).usage.total, 5)
  assert.equal(fast.infoDelay(ka, INTERVAL), INTERVAL)
  fast.sync({ state: { ...view.state, panelRevision: 2 }, thread: a }, ka)
  assert.equal(fast.infoDelay(ka, INTERVAL), 0)
  const kaWt = makeSessionKeys(p, { ...a, workspaceId: 'wt' }, '/wt', false)
  fast.sync({ state: { ...view.state, panelRevision: 2 }, thread: { ...a, workspaceId: 'wt' } }, kaWt)
  assert.equal(fast.readInfo(ka)?.usage, undefined)
})

test('details cache: seeded generative property tests over isolation, invalidation, superseding, and bounds', () => {
  const limits = { maxGitCache: 4, maxScriptsCache: 4, maxThreadCache: 6, maxBranchCache: 4 }
  for (let seed = 1; seed <= 40; seed++) {
    const rand = rng(seed), pick = list => list[Math.floor(rand() * list.length)]
    let clock = 1000, details = true, disconnected = false, panelRevision = 1, seq = 0
    const cache = createDetailsCache({ ...limits, now: () => clock })
    const projects = ['p1', 'p2', 'p3', 'p4', 'p5'].map(id => ({ id, path: '/r' + id.slice(1), unavailable: false }))
    const threads = [
      ['t1', 'p1', '', ''], ['t2', 'p1', '', ''], ['t3', 'p1', 'w3', '/wt3'], ['t4', 'p2', '', ''],
      ['t5', 'p3', 'w5', '/wt5'], ['t6', 'p4', '', ''], ['t7', 'p5', '', ''], ['t8', 'p1', 'w8', '/wt8'],
    ].map(([id, projectId, workspaceId, worktreePath], i) => ({ id, projectId, workspaceId, worktreePath, status: 'idle', turnId: 'u' + i, terminalOnly: false }))
    let active = threads[0], branch = { p1: 'main', p2: 'main' }
    const pending = []
    const gitVer = new Map(), scriptsVer = new Map(), threadVer = new Map(), runtimeVer = new Map()
    const gitApp = new Map(), scriptsApp = new Map(), threadApp = new Map(), runtimeApp = new Map()
    const seenKey = new Map()
    const syncActive = v => {
      const k = keysOf(active), prev = seenKey.get(active.id)
      if (prev && prev !== k.sessionKey) { threadVer.set(prev, v); runtimeVer.set(prev, v) }
      seenKey.set(active.id, k.sessionKey)
      cache.sync(viewOf(), k)
    }
    const viewOf = () => ({
      state: { details, panelRevision, projects: projects.map(p => ({ ...p })), threads: threads.map(t => ({ ...t })) },
      disconnected, thread: active,
      git: branch[active.projectId] !== undefined ? { currentBranch: branch[active.projectId] } : undefined,
    })
    const keysOf = t => {
      const p = projects.find(x => x.id === t.projectId)
      return makeSessionKeys(p, t, t.terminalOnly ? p.path : (t.worktreePath || p.path), t.terminalOnly)
    }
    const check = step => {
      const st = cache.stats()
      assert.ok(st.git <= limits.maxGitCache && st.scripts <= limits.maxScriptsCache &&
        st.threads <= limits.maxThreadCache && st.branches <= limits.maxBranchCache, `seed=${seed} step=${step} bound`)
      const k = keysOf(active), info = cache.readInfo(k), rt = cache.readRuntime(k)
      if (!details || disconnected || k.terminalOnly) {
        assert.equal(info, null); assert.equal(rt.servers.length, 0); assert.equal(rt.jobs.length, 0); return
      }
      if (info?.usage) assert.equal(info.usage.owner, k.sessionKey)
      if (info?.repositories) assert.equal(info.repositories[0].owner, k.sessionKey)
      if (rt.servers.length) assert.equal(rt.servers[0].owner, k.sessionKey)
      if (rt.jobs.length) assert.equal(rt.jobs[0].owner, k.sessionKey)
      if (info?.git) assert.equal(info.git.gitKey, k.gitKey)
      if (info?.scripts?.length) {
        assert.equal(info.scripts[0].projectId, k.projectId)
        assert.equal(info.scripts[0].projectPath, k.projectPath)
      }
    }
    const bump = (map, key, v) => { if (key) map.set(key, v) }
    syncActive(0)
    for (let step = 0; step < 160; step++) {
      clock += Math.floor(rand() * 2500)
      const op = rand()
      if (op < 0.22) { active = pick(threads); syncActive(++seq) }
      else if (op < 0.42) {
        const k = keysOf(active)
        if (!details || disconnected || k.terminalOnly) { check(step); continue }
        const kind = pick(['info', 'runtime', 'shortcuts']), v = ++seq
        const tok = cache.begin(kind, k, kind === 'shortcuts' ? k.projectId : k.sessionKey, true)
        const payload = kind === 'shortcuts'
          ? { scripts: [{ id: 's', projectId: k.projectId, projectPath: k.projectPath, v }] }
          : kind === 'info'
            ? { cwd: rand() < 0.08 ? '/wrong/cwd' : k.cwd, tree: !!k.workspaceId, git: { gitKey: k.gitKey, v },
              scripts: [{ id: 's', projectId: k.projectId, projectPath: k.projectPath, v }],
              usage: { owner: k.sessionKey, v }, repositories: [{ name: 'sub', owner: k.sessionKey, pinned: true, v }] }
            : { servers: [{ port: 3000, owner: k.sessionKey, v }], jobs: [{ id: 'j', owner: k.sessionKey, v }] }
        pending.push({ tok, payload, k, v, kind })
      } else if (op < 0.68 && pending.length) {
        const item = pending.splice(Math.floor(rand() * pending.length), 1)[0]
        if (rand() < 0.15) cache.fail(item.tok)
        else {
          const res = cache.finish(item.tok, item.payload, { logOnly: item.kind === 'runtime' && rand() < 0.3 })
          const { k, v, kind, tok } = item
          if (kind === 'info' && item.payload.cwd !== k.cwd) assert.equal(res.gitUpdated, false)
          if (v < (gitVer.get(k.gitKey) ?? -1) || tok.id < (gitApp.get(k.gitKey) ?? -1)) assert.equal(res.gitUpdated, false, `seed=${seed} step=${step} stale git`)
          if (v < (scriptsVer.get(k.projectId) ?? -1) || tok.id < (scriptsApp.get(k.projectId) ?? -1)) assert.equal(res.scriptsUpdated, false, `seed=${seed} step=${step} stale scripts`)
          if (kind === 'info' && (v < (threadVer.get(k.sessionKey) ?? -1) || tok.id < (threadApp.get(k.sessionKey) ?? -1))) assert.equal(res.threadUpdated, false, `seed=${seed} step=${step} stale info`)
          if (kind === 'runtime' && (v < (runtimeVer.get(k.sessionKey) ?? -1) || tok.id < (runtimeApp.get(k.sessionKey) ?? -1))) assert.equal(res.threadUpdated, false, `seed=${seed} step=${step} stale runtime`)
          if (res.gitUpdated) gitApp.set(k.gitKey, tok.id)
          if (res.scriptsUpdated) scriptsApp.set(k.projectId, tok.id)
          if (res.threadUpdated) (kind === 'info' ? threadApp : runtimeApp).set(k.sessionKey, tok.id)
        }
      } else if (op < 0.78) {
        const k = keysOf(active), act = pick(['git', 'pin', 'saveScript', 'deleteScript', 'run', 'stopJob', 'imports']), v = ++seq
        cache.invalidateAction(k, act, false)
        if (act === 'git') bump(gitVer, k.gitKey, v)
        if (['saveScript', 'deleteScript', 'run'].includes(act)) scriptsVer.set(k.projectId, v)
        if (['git', 'pin'].includes(act)) threadVer.set(k.sessionKey, v)
        if (['run', 'stopJob'].includes(act)) runtimeVer.set(k.sessionKey, v)
        if (details && !disconnected && !k.terminalOnly) {
          if (['git', 'pin', 'saveScript', 'deleteScript', 'run'].includes(act)) assert.equal(cache.infoDelay(k, INTERVAL), 0)
          if (['run', 'stopJob'].includes(act)) assert.equal(cache.runtimeDelay(k, INTERVAL), 0)
        }
      } else if (op < 0.84) {
        panelRevision++; const v = ++seq
        for (const t of threads) { const tk = keysOf(t); bump(gitVer, tk.gitKey, v); scriptsVer.set(tk.projectId, v); threadVer.set(tk.sessionKey, v); runtimeVer.set(tk.sessionKey, v) }
        cache.sync(viewOf(), keysOf(active))
        const k = keysOf(active)
        if (details && !disconnected && !k.terminalOnly) {
          assert.equal(cache.infoDelay(k, INTERVAL), 0); assert.equal(cache.runtimeDelay(k, INTERVAL), 0); assert.equal(cache.needsShortcuts(k), true)
        }
      } else if (op < 0.89) {
        const t = pick(threads), oldK = keysOf(t)
        if (rand() < 0.4) t.terminalOnly = !t.terminalOnly
        else if (rand() < 0.7) { t.status = t.status === 'idle' ? 'running' : 'idle'; t.turnId = 'u' + (++seq) }
        else { t.workspaceId = t.workspaceId ? '' : 'wx' + (++seq); t.worktreePath = t.workspaceId ? '/wt-' + t.workspaceId : '' }
        const v = ++seq, newK = keysOf(t)
        if (t.id === active.id) {
          threadVer.set(oldK.sessionKey, v); runtimeVer.set(oldK.sessionKey, v)
          if (!t.terminalOnly && oldK.sessionKey === newK.sessionKey) {
            bump(gitVer, newK.gitKey, v); threadVer.set(newK.sessionKey, v); runtimeVer.set(newK.sessionKey, v)
          }
        }
        syncActive(v)
      } else if (op < 0.94) {
        if (rand() < 0.35 || rand() < 0.46) {
          if (rand() < 0.5) details = !details; else disconnected = !disconnected
          if (!details || disconnected) { const v = ++seq; for (const it of pending) it.v = -1; for (const g of gitVer.keys()) gitVer.set(g, v) }
        } else {
          const pid = active.projectId, had = branch[pid] !== undefined
          branch[pid] = branch[pid] === 'main' ? 'feat' : 'main'
          if (had) { const v = ++seq; for (const t of threads) if (t.projectId === pid) { const tk = keysOf(t); bump(gitVer, tk.gitKey, v); threadVer.set(tk.sessionKey, v) } }
        }
        cache.sync(viewOf(), keysOf(active))
      } else {
        const p = pick(projects), v = ++seq
        for (const t of threads) if (t.projectId === p.id) { const tk = keysOf(t); bump(gitVer, tk.gitKey, v); threadVer.set(tk.sessionKey, v); runtimeVer.set(tk.sessionKey, v) }
        scriptsVer.set(p.id, v)
        p.path = p.path === '/r' + p.id.slice(1) ? '/moved-' + p.id : '/r' + p.id.slice(1)
        cache.sync(viewOf(), keysOf(active))
      }
      check(step)
    }
  }
})
