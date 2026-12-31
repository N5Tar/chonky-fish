import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DESKTOP, LIMITS } from '../../../../core/contracts/spec.ts'
import { ERROR_CODES, emptyScheduleDoc } from '../../../../core/modules/schedule/schema.ts'
import { createScheduleRepository } from '../../../shared/storage/schedule/repository.ts'
import { granted, handleScheduledTaskCommand, scheduledTasksPlugin } from '../../modules/scheduled-tasks.ts'
import { parseChanges, quickAction } from '../algorithms/detail-git.ts'
import { openDatabase, WorkError } from '../database.ts'
import { createGit } from '../details/git.ts'
import { panelCommand } from '../details/panel-command.ts'
import { projectScripts } from '../details/scripts.ts'
import { setGitProgramResolver } from '../git-worktrees.ts'
import { scheduledWork } from '../scheduled-tasks.ts'

// Fixed-seed deterministic PRNG (Mulberry32). Override with SEED=<n> to reproduce counterexamples.
const SEED = Number(process.env.SEED ?? 20261230)
function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

function tempDir(t, prefix) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

function makeGitRunner(repo, home) {
  const win = process.platform === 'win32'
  const bin = win ? join(process.env.ProgramFiles, ...DESKTOP.windows.gitBinary) : '/usr/bin/git'
  const env = { ...(win ? { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH } : { PATH: '/usr/bin:/bin' }), HOME: home }
  return (...args) => execFileSync(bin, args, { cwd: repo, encoding: 'utf8', windowsHide: true, env }).trim()
}

function oracleQuickAction(s) {
  if (!s.repo) return 'init'
  if (s.conflicts) return 'conflict'
  if (!s.branch) return s.dirty ? 'commit' : 'detached'
  const canPropose = Boolean(s.forge && !s.primary && !s.pr)
  if (s.dirty) {
    if (s.behind || !s.remote) return 'commit'
    return canPropose ? 'commitPushPR' : 'commitPush'
  }
  if (!s.head) return 'clean'
  if (!s.remote) return 'publish'
  if (s.behind) return s.ahead ? 'diverged' : 'pull'
  if (s.ahead || !s.upstream) return canPropose ? 'pushPR' : 'push'
  return canPropose && s.outgoing ? 'pr' : 'clean'
}

function oracleParseChanges(status, stats, maxFiles) {
  const dirty = status.split('\0').filter(Boolean).map(s => ({ path: s.slice(3), status: s.slice(0, 2) }))
  const files = []
  let added = 0
  let deleted = 0
  for (const row of stats.split('\0')) {
    if (!row) continue
    const match = row.match(/^([^\t]+)\t([^\t]+)\t([\s\S]+)$/)
    if (!match) throw new TypeError('Invalid numstat row')
    const [, a, d, path] = match
    const file = { path, added: Number(a) || 0, deleted: Number(d) || 0, binary: a === '-' }
    added += file.added
    deleted += file.deleted
    files.push(file)
  }
  return {
    added,
    deleted,
    count: files.length,
    files: files.slice(0, maxFiles),
    dirty: dirty.length,
    entries: dirty.slice(0, maxFiles),
    conflicts: dirty.some(f => /U|AA|DD/.test(f.status)),
  }
}

test('detail-git: exhaustive quickAction oracle and seeded parseChanges equivalence', () => {
  const bools = [false, true]
  for (const repo of bools)
    for (const conflicts of bools)
      for (const branch of ['', 'main'])
        for (const dirty of [0, 1])
          for (const forge of ['', 'gh'])
            for (const primary of bools)
              for (const pr of [null, { number: 1 }])
                for (const behind of [0, 1])
                  for (const ahead of [0, 1])
                    for (const head of ['', 'abc'])
                      for (const remote of ['', 'origin'])
                        for (const upstream of ['', 'origin/main'])
                          for (const outgoing of bools) {
                            const input = { repo, conflicts, branch, dirty, forge, primary, pr, behind, ahead, head, remote, upstream, outgoing }
                            assert.equal(quickAction(input), oracleQuickAction(input), JSON.stringify(input))
                          }

  const rng = makeRng(SEED ^ 0x101)
  const statuses = [' M', 'M ', 'MM', 'A ', ' D', '??', 'UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD', 'U', 'A', 'u ', 'AD', 'DA', '']
  const counts = ['0', '1', '7', '42', '007', '999999999999999', '9999999999999999', '9007199254740993', '-', '-5', ' 12 ', '1e3', '0x10', 'abc']
  const paths = ['a.ts', 'dir/file name.js', ':(glob)* 你好', 'with\ttab.txt', 'line\nbreak.txt', '[0-9].md', 'x', 'a'.repeat(40)]
  const maxList = [undefined, NaN, Infinity, -Infinity, -2, -1.5, -1, -0.5, -0, 0, 0.5, 0.9, 1, 1.5, 2, 2.9, 5, 50, 3000]

  for (let i = 0; i < 600; i++) {
    const statusParts = []
    const sCount = randInt(rng, 0, 40)
    for (let j = 0; j < sCount; j++) {
      if (rng() < 0.1) { statusParts.push(''); continue }
      const st = pick(rng, statuses)
      if (st.length <= 1) statusParts.push(st)
      else statusParts.push(st + ' ' + pick(rng, paths))
    }
    const statParts = []
    const fCount = randInt(rng, 0, 40)
    for (let j = 0; j < fCount; j++) {
      if (rng() < 0.1) { statParts.push(''); continue }
      const a = pick(rng, counts)
      const d = a === '-' ? '-' : pick(rng, counts)
      statParts.push(`${a}\t${d}\t${pick(rng, paths)}`)
    }
    const statusStr = statusParts.join('\0') + (rng() < 0.5 ? '\0' : '')
    const statStr = statParts.join('\0') + (rng() < 0.5 ? '\0' : '')
    const maxFiles = pick(rng, maxList)
    assert.deepEqual(parseChanges(statusStr, statStr, maxFiles), oracleParseChanges(statusStr, statStr, maxFiles), `seed=${SEED} case=${i}`)
  }

  assert.deepEqual(parseChanges('?? a\0?? b\0', '', 1.5), oracleParseChanges('?? a\0?? b\0', '', 1.5))
  assert.deepEqual(parseChanges('?? a\0?? b\0', ''), oracleParseChanges('?? a\0?? b\0', '', undefined))
  for (const edge of maxList) {
    assert.deepEqual(parseChanges('?? a\x00?? b\x00?? c\x00', '1\t2\ta\x003\t4\tb\x005\t6\tc\x00', edge),
      oracleParseChanges('?? a\x00?? b\x00?? c\x00', '1\t2\ta\x003\t4\tb\x005\t6\tc\x00', edge), `edge=${String(edge)}`)
  }
  for (const bad of ['notabs', '\t1\ta', '1\t\ta', '1\t2\t', '1\t2']) {
    assert.throws(() => oracleParseChanges('', bad, 10), TypeError)
    assert.throws(() => parseChanges('', bad, 10), TypeError)
  }
})

test('details/git: literal paths, traversal/symlink rejection, option injection, suggest privacy, publish & .gitmodules', async t => {
  const root = tempDir(t, 'fish-svc-git-')
  const repo = join(root, 'repo')
  const outside = join(root, 'outside')
  mkdirSync(repo)
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret.txt'), 'TOP_SECRET_VALUE\n')
  const runGit = makeGitRunner(repo, root)
  runGit('init', '-qb', 'main')
  runGit('config', 'user.name', 'Test')
  runGit('config', 'user.email', 'test@example.invalid')
  runGit('config', 'commit.gpgsign', 'false')
  runGit('config', 'core.hooksPath', '/dev/null')
  writeFileSync(join(repo, 'tracked.txt'), 'v1\n')
  writeFileSync(join(repo, 'sibling.txt'), 'keep\n')
  runGit('add', 'tracked.txt', 'sibling.txt')
  runGit('commit', '-qm', 'base')

  const literalName = process.platform === 'win32' ? '[glob] 你好.txt' : ':(glob)* 你好.txt'
  const newSecretName = 'untracked-creds.env'
  writeFileSync(join(repo, 'tracked.txt'), 'v2\ntracked-line\n')
  writeFileSync(join(repo, literalName), 'literal-content\n')
  writeFileSync(join(repo, newSecretName), 'API_KEY=NEVER_SEND_ME\n')

  const git = createGit()
  const state = await git.status(repo)
  assert.equal(state.repo, true)

  // suggest must never forward untracked file contents to writeText.
  let seenPrompt = ''
  const suggestion = await git.suggest(repo, { version: state.version, files: ['tracked.txt', newSecretName] }, (_kind, text) => {
    seenPrompt = text
    return 'Update tracked file'
  })
  assert.equal(suggestion.text, 'Update tracked file')
  assert.match(seenPrompt, /tracked-line/)
  assert.ok(!seenPrompt.includes('NEVER_SEND_ME'))
  await assert.rejects(() => git.suggest(repo, { version: state.version, files: ['tracked.txt'] }, () => ''), WorkError)
  await assert.rejects(() => git.suggest(repo, { version: state.version, files: ['tracked.txt'] }, () => 'x'.repeat(DESKTOP.work.details.maxCommandChars + 1)), WorkError)
  // Stale version detected after writeText returns.
  await assert.rejects(() => git.suggest(repo, { version: state.version, files: ['tracked.txt'] }, () => {
    writeFileSync(join(repo, 'tracked.txt'), 'v3\n')
    return 'Late commit'
  }), WorkError)
  writeFileSync(join(repo, 'tracked.txt'), 'v2\ntracked-line\n')

  // Hostile traversal, metadata, and non-string entries must always fail.
  const latest = await git.status(repo)
  const hostilePaths = ['../outside/secret.txt', 'a/../tracked.txt', '.git/config', '.git/HEAD', join(outside, 'secret.txt'), 123, null]
  for (const badPath of hostilePaths) {
    await assert.rejects(() => git.patch(repo, { path: badPath, version: latest.version, base: latest.base }), WorkError)
    await assert.rejects(() => git.suggest(repo, { version: latest.version, files: [badPath] }, () => 'x'), WorkError)
    await assert.rejects(() => git.act(repo, { op: 'commit', version: latest.version, message: 'm', files: [badPath] }), WorkError)
  }

  // Option-injection branches and NUL messages must fail without mutating HEAD.
  const headBefore = runGit('rev-parse', 'HEAD')
  for (const badBranch of ['-b', '--exec=id', 'bad\0branch']) {
    await assert.rejects(() => git.act(repo, { op: 'commit', version: latest.version, branch: badBranch, message: 'ok', files: [literalName] }), WorkError)
  }
  await assert.rejects(() => git.act(repo, { op: 'commit', version: latest.version, message: 'bad\0msg', files: [literalName] }), WorkError)
  assert.equal(runGit('rev-parse', 'HEAD'), headBefore)

  // Publish rejects invalid names and unsafe remote URLs.
  for (const badName of ['', '-bad', '.hidden', 'a/b', 'has space', 42]) {
    await assert.rejects(() => git.act(repo, { op: 'publish', version: latest.version, name: badName }), WorkError)
  }
  if (process.platform !== 'win32') {
    const fakeCli = join(root, 'fake-gh.sh')
    writeFileSync(fakeCli, '#!/bin/sh\nprintf \'{"clone_url":"file:///tmp/evil.git","ssh_url":"http://insecure.invalid/x.git"}\'\n', { mode: 0o755 })
    setGitProgramResolver(tool => tool === 'gh' ? fakeCli : tool === 'glab' ? fakeCli : '/usr/bin/git')
    t.after(() => setGitProgramResolver(null))
    await assert.rejects(() => git.act(repo, { op: 'publish', version: latest.version, name: 'good-repo', service: 'gh' }), /所选协议/)
    await assert.rejects(() => git.act(repo, { op: 'publish', version: latest.version, name: 'good-repo', service: 'gh', protocol: 'ssh' }), /所选协议/)

    // Credential scrubbing on command failure.
    const leakCli = join(root, 'leak-git.sh')
    writeFileSync(leakCli, '#!/bin/sh\necho "fatal: https://alice:super_secret_pw@example.com/org/repo.git failed" >&2\nexit 128\n', { mode: 0o755 })
    setGitProgramResolver(() => leakCli)
    await assert.rejects(() => git.status(repo), err => err instanceof WorkError && !err.message.includes('super_secret_pw') && err.message.includes('https://***@'))
    setGitProgramResolver(null)
  }

  // Literal pathspec patch and partial commit leave sibling and untracked secret untouched.
  const patched = await git.patch(repo, { path: literalName, version: latest.version, base: latest.base })
  assert.match(patched.text, /\+literal-content/)
  await git.act(repo, { op: 'commit', version: latest.version, message: 'only literal', files: [literalName] })
  assert.equal(runGit('-c', 'core.quotepath=false', 'show', '--name-only', '--format=', 'HEAD'), literalName)
  // Stale version fails on replay.
  await assert.rejects(() => git.act(repo, { op: 'commit', version: latest.version, message: 'replay', files: [newSecretName] }), WorkError)

  // Symlink parent / symlink file and hostile .gitmodules entries are never resolved or exposed.
  if (process.platform !== 'win32') {
    const validChild = join(repo, 'nested')
    mkdirSync(validChild)
    makeGitRunner(validChild, root)('init', '-qb', 'sub')
    const linkChild = join(repo, 'link-sub')
    symlinkSync(outside, linkChild)
    const linkDir = join(repo, 'symdir')
    symlinkSync(outside, linkDir)
    writeFileSync(join(repo, '.gitmodules'), [
      '[submodule "abs"]', `\tpath = ${outside}`,
      '[submodule "dotdot"]', '\tpath = ../outside',
      '[submodule "dot"]', '\tpath = .',
      '[submodule "empty"]', '\tpath = a//b',
      '[submodule "ok"]', '\tpath = nested',
    ].join('\n'))
    const discovered = await git.sections(repo, ['nested'])
    assert.deepEqual(discovered.map(r => r.name), ['nested'])
    assert.equal(discovered[0].pinned, true)
    await assert.rejects(() => git.resolve(repo, '../outside'), WorkError)
    await assert.rejects(() => git.resolve(repo, 'link-sub'), WorkError)
    await assert.rejects(() => git.resolve(repo, 'symdir/secret.txt'), WorkError)
    assert.equal(await git.resolve(repo, 'nested'), validChild)
  }
})

test('panelCommand & projectScripts: isolation, secret redaction, hook protection, validation oracle', t => {
  const dir = tempDir(t, 'fish-svc-scripts-')
  const database = openDatabase(dir)
  t.after(() => database.close())
  const { db } = database
  const p1 = 'proj-1'
  const p2 = 'proj-2'
  const t1 = 'thread-1'
  const projDir1 = join(dir, 'p1')
  const projDir2 = join(dir, 'p2')
  mkdirSync(projDir1)
  mkdirSync(projDir2)
  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run(p1, 'P1', projDir1, '1', '1')
  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run(p2, 'P2', projDir2, '1', '2')
  db.prepare('INSERT INTO thread(id,projectId,provider,updatedAt) VALUES(?,?,?,?)').run(t1, p1, 'codex', new Date().toISOString())

  const scripts = projectScripts(db)
  const ctx1 = { projectId: p1, threadId: t1, base: projDir1, cwd: projDir1, tree: false }
  const ctx2 = { projectId: p2, threadId: 'thread-2', base: projDir2, cwd: projDir2, tree: false }

  const rng = makeRng(SEED ^ 0x202)
  const oracle = new Map([[p1, new Map()], [p2, new Map()]])
  for (let step = 0; step < 60; step++) {
    const pid = pick(rng, [p1, p2])
    const ctx = pid === p1 ? ctx1 : ctx2
    const bucket = oracle.get(pid)
    const op = pick(rng, ['create', 'bad_arg', 'bad_hook', 'cross_update', 'list', 'delete'])
    if (op === 'create') {
      const name = `s-${step}`
      const hasSecret = step % 3 === 0
      const command = hasSecret ? 'echo token=sk-ant-1234567890abcdef' : `echo ${step}`
      const created = panelCommand(scripts, ctx, 'scripts.create', { name, command, icon: 'invalid-icon' })
      bucket.set(created.id, { name, command, hasSecret })
    } else if (op === 'bad_arg') {
      const badArgs = pick(rng, [
        { extra: 'x' },
        { name: 123 },
        { name: 'ok', command: 'echo ok', runOnSettle: 'true' },
        { id: 'x', name: 'bad\0name' },
      ])
      assert.throws(() => panelCommand(scripts, ctx, 'scripts.create', badArgs), WorkError)
    } else if (op === 'bad_hook') {
      const saved = scripts.handle(ctx, { action: 'saveScript', script: { name: `h-${step}`, command: 'echo hi', runOnSettle: true } })
      assert.throws(() => panelCommand(scripts, ctx, 'scripts.update', { id: saved.id, name: 'hacked' }), /自动执行/)
      scripts.handle(ctx, { action: 'deleteScript', id: saved.id })
    } else if (op === 'cross_update') {
      const otherBucket = oracle.get(pid === p1 ? p2 : p1)
      const foreignId = [...otherBucket.keys()][0]
      if (!foreignId) continue
      assert.throws(() => panelCommand(scripts, ctx, 'scripts.update', { id: foreignId, name: 'steal' }), /没有该脚本/)
      assert.throws(() => panelCommand(scripts, ctx, 'scripts.delete', { id: foreignId }), /没有该脚本/)
      assert.throws(() => scripts.handle(ctx, { action: 'saveScript', script: { id: foreignId, name: 'steal', command: 'echo x' } }), /已删除/)
    } else if (op === 'list') {
      const listed = panelCommand(scripts, ctx, 'scripts.list', {})
      assert.equal(listed.length, bucket.size)
      for (const item of listed) {
        const ref = bucket.get(item.id)
        assert.ok(ref)
        assert.equal(item.icon, 'play')
        if (ref.hasSecret) assert.ok(!item.command.includes('sk-ant-1234567890abcdef'))
      }
    } else if (op === 'delete') {
      const id = [...bucket.keys()][0]
      if (!id) continue
      panelCommand(scripts, ctx, 'scripts.delete', { id })
      bucket.delete(id)
    }
  }

  // Normalization edge cases: previewUrl scheme, shortcut pattern, maxScripts cap.
  assert.throws(() => scripts.handle(ctx1, { action: 'saveScript', script: { name: 'u', command: 'echo', previewUrl: 'javascript:alert(1)' } }), WorkError)
  assert.throws(() => scripts.handle(ctx1, { action: 'saveScript', script: { name: 'k', command: 'echo', shortcut: 'bad-key' } }), WorkError)
  const capDir = join(dir, 'pcap')
  mkdirSync(capDir)
  db.prepare('INSERT INTO project(id,name,path,device,inode) VALUES(?,?,?,?,?)').run('pcap', 'PCAP', capDir, '1', '3')
  const capCtx = { projectId: 'pcap', threadId: 'tcap', base: capDir, cwd: capDir, tree: false }
  for (let i = 0; i < DESKTOP.work.details.maxScripts; i++) {
    scripts.handle(capCtx, { action: 'saveScript', script: { name: `c${i}`, command: 'echo ok' } })
  }
  assert.throws(() => scripts.handle(capCtx, { action: 'saveScript', script: { name: 'overflow', command: 'echo ok' } }), /上限/)
})

test('schedule repository: linearizable updates, no-op preservation, corrupt latch, sync failure cleanup', async t => {
  const dir = tempDir(t, 'fish-svc-repo-')
  const file = join(dir, 'schedule.json')
  const repo = createScheduleRepository({ path: file })

  // ENOENT load and no-op update must not create a file on disk.
  assert.deepEqual(await repo.load(), emptyScheduleDoc())
  assert.equal(existsSync(file), false)
  await repo.update(doc => doc)
  assert.equal(existsSync(file), false)

  // Seeded operation sequence with concurrent updates and no-op checks.
  const rng = makeRng(SEED ^ 0x303)
  let seq = 0
  let model = emptyScheduleDoc()
  const makeItem = (id, at) => ({
    id, version: 1, enabled: true, title: id, prompt: 'p', delivery: 'session',
    recurrence: 'daily', at, timezone: 'UTC',
    nextFireAt: '2027-01-01T09:00:00.000Z', lastFiredAt: null,
    activeFireId: null, backoffUntil: null, backoffStep: 0, backoffOriginAt: null,
  })
  const mutateModel = doc => {
    const id = `it-${++seq}`
    if (doc.items.length >= LIMITS.schedule.maxItems) {
      doc.items[seq % doc.items.length] = { ...doc.items[seq % doc.items.length], title: id }
    } else {
      doc.items.push(makeItem(id, '09:00'))
    }
    return doc
  }
  for (let step = 0; step < 50; step++) {
    const mode = pick(rng, ['add', 'noop', 'burst', 'load'])
    if (mode === 'add') {
      const saved = await repo.update(mutateModel)
      model.items = saved.items
      assert.deepEqual(await repo.load(), model)
    } else if (mode === 'noop' && existsSync(file)) {
      const before = lstatSync(file)
      const returned = await repo.update(doc => doc)
      const after = lstatSync(file)
      assert.equal(after.ino, before.ino)
      assert.equal(after.mtimeMs, before.mtimeMs)
      assert.deepEqual(returned, model)
    } else if (mode === 'burst') {
      const batch = randInt(rng, 2, 5)
      const beforeCount = model.items.length
      await Promise.all(Array.from({ length: batch }, () => repo.update(mutateModel)))
      model = await repo.load()
      assert.equal(model.items.length, Math.min(LIMITS.schedule.maxItems, beforeCount + batch))
    } else {
      assert.deepEqual(await repo.load(), model)
    }
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
  }

  // syncDirectory failure leaves committed file and zero .tmp leftovers.
  const syncFailPath = join(dir, 'sync-fail', 'schedule.json')
  const syncRepo = createScheduleRepository({
    path: syncFailPath,
    syncDirectory: async () => { throw new Error('fsync boom') },
  })
  await assert.rejects(() => syncRepo.update(doc => ({ ...doc, timezoneDefault: 'UTC' })), err => err.code === ERROR_CODES.INTERNAL && err.message === 'schedule sync failed')
  assert.equal(JSON.parse(readFileSync(syncFailPath, 'utf8')).timezoneDefault, 'UTC')
  assert.deepEqual(readdirSync(join(dir, 'sync-fail')).filter(name => name.endsWith('.tmp')), [])

  // Corrupt payloads latch isCorrupt() and never overwrite the original bytes.
  const corruptCases = [
    Buffer.from('   \n'),
    Buffer.from('{"schemaVersion":1'),
    Buffer.from([0xff, 0xfe, 0x00]),
    Buffer.from(JSON.stringify({ ...emptyScheduleDoc(), schemaVersion: 99 })),
    Buffer.from(JSON.stringify({
      ...emptyScheduleDoc(),
      items: [model.items[0], model.items[0]],
    })),
  ]
  for (let i = 0; i < corruptCases.length; i++) {
    const cPath = join(dir, `corrupt-${i}.json`)
    writeFileSync(cPath, corruptCases[i])
    const cRepo = createScheduleRepository({ path: cPath })
    await assert.rejects(() => cRepo.load(), { code: ERROR_CODES.CORRUPT })
    assert.equal(cRepo.isCorrupt(), true)
    await assert.rejects(() => cRepo.update(() => emptyScheduleDoc()), { code: ERROR_CODES.CORRUPT })
    assert.deepEqual(readFileSync(cPath), corruptCases[i])
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
  }
})

test('modules/scheduled-tasks: granted DAG oracle, envelope validation, owner/work gating and delegate', async () => {
  const rng = makeRng(SEED ^ 0x404)
  function oracleGranted(catalog, id, stack = new Set()) {
    if (stack.has(id)) return false
    const row = catalog.plugins.find(p => p.id === id)
    if (!row || row.enabled !== true || row.status !== 'active' || !catalog.active.includes(id)) return false
    stack.add(id)
    const ok = row.requires.every(dep => oracleGranted(catalog, dep, stack))
    stack.delete(id)
    return ok
  }
  for (let i = 0; i < 80; i++) {
    const ids = ['a', 'b', 'c', 'd']
    const plugins = ids.map((id, idx) => ({
      id,
      enabled: rng() < 0.75,
      status: rng() < 0.8 ? 'active' : 'disabled',
      requires: idx === 0 ? [] : ids.slice(0, idx).filter(() => rng() < 0.5),
      permissions: ['schedule.manage'],
    }))
    const active = ids.filter(() => rng() < 0.8)
    const catalog = { revision: 'r1', active, plugins }
    for (const id of ids) assert.equal(granted(catalog, id), oracleGranted(catalog, id), `seed=${SEED} case=${i} id=${id}`)
  }

  // Envelope sanitization and public error redaction.
  const secretErrHost = { modules: { 'scheduled-tasks': { request: async () => { throw new Error('secret-internal-token') } } } }
  const sanitized = await handleScheduledTaskCommand(secretErrHost, {
    type: DESKTOP.scheduledTasks.command, requestId: 'req-1', revision: 'r1', input: { action: 'list' },
  })
  assert.deepEqual(sanitized, { requestId: 'req-1', ok: false, error: { code: 'INTERNAL', message: '日程操作失败' } })
  const badId = await handleScheduledTaskCommand(secretErrHost, { type: DESKTOP.scheduledTasks.command, requestId: 'bad id', revision: 'r1', input: {} })
  assert.equal(badId.requestId, null)
  assert.equal(badId.error.code, 'VALIDATION')
  const big = await handleScheduledTaskCommand(secretErrHost, {
    type: DESKTOP.scheduledTasks.command, requestId: 'req-2', revision: 'r1',
    input: { action: 'create', title: 'x'.repeat(DESKTOP.scheduledTasks.requestBytes) },
  })
  assert.equal(big.requestId, 'req-2')
  assert.equal(big.error.code, 'VALIDATION')

  // Owner/work authorization: selected === item.target pauses via reconcile; new target does NOT.
  const controller = new AbortController()
  let canWorkFlag = false
  let delegateCurrent = true
  let resolveTarget = () => ({ reason: 'thread_settled' })
  const reconciled = []
  const workItem = {
    id: 'w1', version: 2, enabled: true, actor: 'work', source: 'owner',
    target: { projectId: 'p1', threadId: 't1', generation: 3 },
    title: 't', prompt: 'do it', delivery: 'session', recurrence: 'daily', at: '09:00', timezone: 'UTC',
    nextFireAt: null, lastFiredAt: null, activeFireId: null, backoffUntil: null, backoffStep: 0, backoffOriginAt: null,
  }
  const catalog = {
    revision: 'rev-1',
    active: ['companion.schedule', DESKTOP.scheduledTasks.pluginId, DESKTOP.work.companion.pluginId],
    plugins: [
      { id: 'companion.schedule', enabled: true, status: 'active', requires: [], permissions: [] },
      { id: DESKTOP.scheduledTasks.pluginId, enabled: true, status: 'active', requires: ['companion.schedule'], permissions: ['schedule.manage'] },
      { id: DESKTOP.work.companion.pluginId, enabled: true, status: 'active', requires: [], permissions: [] },
    ],
  }
  const createdCalls = []
  const manager = scheduledTasksPlugin({
    signal: controller.signal,
    hostContext: { catalog },
    peer: () => ({
      service: {
        managedList: async () => ({ ok: true, action: 'list', timezoneDefault: 'UTC', items: [] }),
        managedRuns: async () => [],
        load: async () => ({ ...emptyScheduleDoc(), items: [workItem] }),
        reconcile: async r => { reconciled.push(r) },
        create: async (inp, guard, delegated) => { guard?.(); createdCalls.push({ inp, delegated }); return { ok: true, action: 'create', item: inp } },
        update: async (inp, guard) => { guard?.(); return { ok: true, action: 'update', item: inp } },
        enable: async (_id, _v, guard) => { guard?.(); return { ok: true, action: 'enable', item: workItem } },
        disable: async (id, _v, guard) => { guard?.(); return { ok: true, action: 'disable', item: { ...workItem, id, enabled: false } } },
        delete: async (id, _v, guard) => { guard?.(); return { ok: true, action: 'delete', id } },
        trial: async (_id, _v, check) => ({ ok: true, action: 'trial', run: check(workItem) }),
      },
      getTarget: () => ({ sessionId: 'panel-1', epoch: 'ep-1' }),
      work: async (op, args) => {
        if (op === 'resolve') return resolveTarget(args.target)
        if (op === 'delegate') return { target: { projectId: 'p1', threadId: null, generation: 0 } }
        return {}
      },
      canWork: () => canWorkFlag,
    }),
  })

  // disable and delete still work even when canWork() is false.
  assert.equal((await manager.request({ action: 'disable', id: 'w1', version: 2 }, 'rev-1')).ok, true)
  assert.equal((await manager.request({ action: 'delete', id: 'w1', version: 2 }, 'rev-1')).ok, true)

  // update with NEW invalid target must NOT pause existing item.
  await assert.rejects(
    () => manager.request({ action: 'update', id: 'w1', version: 2, target: { projectId: 'p2', threadId: null } }, 'rev-1'),
    { code: ERROR_CODES.INVALID_TARGET },
  )
  assert.equal(reconciled.length, 0)

  // update without target re-checks item.target and DOES reconcile/pause.
  await assert.rejects(
    () => manager.request({ action: 'update', id: 'w1', version: 2, title: 'renamed' }, 'rev-1'),
    { code: ERROR_CODES.INVALID_TARGET },
  )
  assert.deepEqual(reconciled, [{ invalid: [{ id: 'w1', version: 2, reason: 'thread_settled' }] }])

  // trial rejects generation mismatch.
  resolveTarget = target => ({ target: { ...target, generation: target.generation ?? 0 } })
  canWorkFlag = true
  await assert.rejects(
    () => manager.request({ action: 'trial', id: 'w1', version: 2, target: { projectId: 'p1', threadId: 't1', generation: 2 } }, 'rev-1'),
    { code: ERROR_CODES.VALIDATION },
  )

  // delegate rejects paths/secrets and enforces current() guard and actor:'work'.
  await assert.rejects(
    () => manager.delegate({ projectRef: 'p_0123456789abcdef', title: '/Users/a/b', prompt: 'run', recurrence: 'daily', at: '09:00' }, {}, () => delegateCurrent),
    { code: ERROR_CODES.VALIDATION },
  )
  await assert.rejects(
    () => manager.delegate({ projectRef: 'p_0123456789abcdef', title: 'ok', prompt: '/compact', recurrence: 'daily', at: '09:00' }, {}, () => delegateCurrent),
    { code: ERROR_CODES.VALIDATION },
  )
  await manager.delegate({ projectRef: 'p_0123456789abcdef', title: 'ok', prompt: 'check status', recurrence: 'daily', at: '09:00' }, {}, () => delegateCurrent)
  assert.equal(createdCalls.length, 1)
  assert.equal(createdCalls[0].inp.actor, 'work')
  assert.equal(createdCalls[0].delegated, true)
  delegateCurrent = false
  await assert.rejects(
    () => manager.delegate({ projectRef: 'p_0123456789abcdef', title: 'ok', prompt: 'check status', recurrence: 'daily', at: '09:00' }, {}, () => delegateCurrent),
    { code: ERROR_CODES.DISABLED },
  )
})

test('work/scheduled-tasks: seeded idempotency, target resolution, inspect reconciliation and error boundary', t => {
  const dir = tempDir(t, 'fish-svc-work-sched-')
  const database = openDatabase(dir)
  t.after(() => database.close())
  const { db, transaction } = database
  const p1 = 'proj-a'
  const p2 = 'proj-b'
  const ps = 'proj-scratch'
  for (const [id, scratch, ino] of [[p1, 0, '1'], [p2, 0, '2'], [ps, 1, '3']]) {
    const p = join(dir, id)
    mkdirSync(p)
    db.prepare('INSERT INTO project(id,name,path,device,inode,scratch) VALUES(?,?,?,?,?,?)').run(id, id, p, '1', ino, scratch)
  }

  let turnSeq = 0
  let threadSeq = 0
  const startedPrompts = new Map() // inputId -> { threadId, turnId, draft, projectId }
  let isEnabled = true
  let isClosing = false
  let isAvailable = true
  let bgWaiting = false
  let launchCount = 0

  const handle = scheduledWork({
    db,
    transaction,
    available: () => isAvailable,
    push: () => {},
    enabled: () => isEnabled,
    closing: () => isClosing,
    turns: {
      background: () => ({ backgroundWaiting: bgWaiting }),
      start({ threadId, inputId, draft, expectedProjectId }) {
        const existing = startedPrompts.get(inputId)
        if (existing) {
          if (existing.threadId !== threadId || existing.projectId !== expectedProjectId || existing.draft !== draft) {
            throw new WorkError('duplicate inputId conflict')
          }
          return {}
        }
        launchCount++
        const turnId = `turn-${++turnSeq}`
        const stamp = new Date(1700000000000 + turnSeq * 1000).toISOString()
        db.prepare('INSERT INTO turn(id,threadId,inputId,status,startedAt,updatedAt) VALUES(?,?,?,?,?,?)')
          .run(turnId, threadId, inputId, 'running', stamp, stamp)
        db.prepare('UPDATE thread SET turnId=? WHERE id=?').run(turnId, threadId)
        startedPrompts.set(inputId, { threadId, turnId, draft, projectId: expectedProjectId })
        return { afterCommit: () => {} }
      },
    },
    targets: {
      insertThread(projectId) {
        const id = `thr-${++threadSeq}`
        db.prepare('INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES(?,?,?,?,?)')
          .run(id, projectId, 'codex', '', new Date().toISOString())
        return id
      },
      loadProjectState: () => ({ selection: {} }),
      scopedTarget: () => ({ projectId: p1, threadId: null }),
    },
  })

  const send = (op, args) => handle({ type: 'scheduledWork', requestId: `r-${randomUUID()}`, op, args })
  // Seeded threads: empty draft thread (no turnId), active thread, settled thread.
  db.prepare('INSERT INTO thread(id,projectId,provider,draft,updatedAt) VALUES(?,?,?,?,?)').run('draft-only', p1, 'codex', '', new Date().toISOString())
  assert.equal(send('resolve', { target: { projectId: p1, threadId: 'draft-only' } }).data.reason, 'thread_missing')
  assert.equal(send('resolve', { target: { projectId: ps, threadId: null } }).data.reason, 'project_missing')

  const rng = makeRng(SEED ^ 0x505)
  const sentInputs = []
  for (let i = 0; i < 80; i++) {
    const mode = pick(rng, ['start_new', 'replay_same', 'replay_conflict', 'replay_wrong_proj', 'busy_check', 'settle_check', 'inspect', 'toggle_enabled'])
    if (mode === 'start_new') {
      isEnabled = true
      isAvailable = true
      bgWaiting = false
      const inputId = `inp-${i}`
      const prompt = `task-${i}`
      const before = launchCount
      const res = send('start', { target: { projectId: p1, threadId: null, generation: 0 }, inputId, prompt })
      assert.equal(res.ok, true)
      assert.equal(res.data.status, 'accepted')
      assert.equal(launchCount, before + 1)
      sentInputs.push({ inputId, prompt, ...res.data })
    } else if (mode === 'replay_same' && sentInputs.length) {
      isEnabled = true
      const prev = pick(rng, sentInputs)
      const before = launchCount
      const res = send('start', { target: { projectId: p1, threadId: prev.threadId, generation: 0 }, inputId: prev.inputId, prompt: prev.prompt })
      assert.equal(res.ok, true)
      assert.equal(res.data.status, 'accepted')
      assert.equal(res.data.turnId, prev.turnId)
      assert.equal(launchCount, before)
    } else if (mode === 'replay_conflict' && sentInputs.length) {
      isEnabled = true
      const prev = pick(rng, sentInputs)
      const before = launchCount
      const res = send('start', { target: { projectId: p1, threadId: prev.threadId, generation: 0 }, inputId: prev.inputId, prompt: prev.prompt + 'X' })
      assert.equal(res.ok, true)
      assert.deepEqual(res.data, { status: 'failed', reason: 'work_rejected' })
      assert.equal(launchCount, before)
    } else if (mode === 'replay_wrong_proj' && sentInputs.length) {
      isEnabled = true
      const prev = pick(rng, sentInputs)
      const res = send('start', { target: { projectId: p2, threadId: null, generation: 0 }, inputId: prev.inputId, prompt: prev.prompt })
      assert.equal(res.ok, true)
      assert.deepEqual(res.data, { status: 'failed', reason: 'work_rejected' })
    } else if (mode === 'busy_check' && sentInputs.length) {
      isEnabled = true
      const prev = pick(rng, sentInputs)
      bgWaiting = true
      const res = send('start', { target: { projectId: p1, threadId: prev.threadId, generation: 0 }, inputId: `busy-${i}`, prompt: 'wait' })
      assert.equal(res.data.status, 'queued')
      assert.equal(res.data.reason, 'session_busy')
      bgWaiting = false
    } else if (mode === 'settle_check' && sentInputs.length) {
      const prev = pick(rng, sentInputs)
      db.prepare('UPDATE thread SET scheduleGeneration=2 WHERE id=?').run(prev.threadId)
      const r = send('resolve', { target: { projectId: p1, threadId: prev.threadId, generation: 0 } })
      assert.equal(r.data.reason, 'thread_settled')
      db.prepare('UPDATE thread SET scheduleGeneration=0 WHERE id=?').run(prev.threadId)
    } else if (mode === 'inspect' && sentInputs.length) {
      const prev = pick(rng, sentInputs)
      const r = send('inspect', {
        items: [{ id: 'it1', version: 1, target: { projectId: p1, threadId: prev.threadId, generation: 0 } }],
        runs: [
          { id: prev.inputId, projectId: p1, threadId: prev.threadId, turnId: null },
          { id: prev.inputId, projectId: p2, threadId: prev.threadId, turnId: prev.turnId },
        ],
      })
      assert.equal(r.ok, true)
      assert.equal(r.data.finished.find(x => x.projectId === p1).status, 'running')
      assert.equal(r.data.finished.find(x => x.projectId === p2).reason, 'missing_turn')
    } else if (mode === 'toggle_enabled') {
      isEnabled = false
      assert.equal(send('projects', {}).code, 'DISABLED')
      isEnabled = true
    }
  }

  // Non-object frame and oversized payload never crash.
  assert.equal(handle(null).ok, false)
  assert.equal(handle({ type: 'scheduledWork', requestId: 'big', op: 'projects', args: { x: 'a'.repeat(LIMITS.schedule.maxPromptChars * 2) } }).code, 'VALIDATION')
})
