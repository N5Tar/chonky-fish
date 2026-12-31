import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { branchMessage, branchModel, formatBranchName } from '../algorithms/branch-name.ts'
import { changePreview } from '../algorithms/change.ts'
import { localImagePath } from '../algorithms/image-path.ts'
import { matchesIssueSelection } from '../algorithms/issue-selection.ts'
import { imageType } from '../algorithms/media.ts'
import { scratchNames } from '../algorithms/scratch.ts'
import { availableBranch, checkoutName, temporaryBranch } from '../algorithms/worktree.ts'
import { attachmentSuggestions } from '../attachment-search.ts'
import { checkouts } from '../checkouts.ts'
import { openDatabase } from '../database.ts'
import {
  checkWorktree,
  createWorktree,
  managedWorktrees,
  removeUnavailableWorktree,
  removeWorktree,
  renameWorktreeBranch,
  restoreWorktree,
  rollbackCreatedWorktree,
  switchBranch,
} from '../git-worktrees.ts'
import { issueBridge } from '../issue-bridge.ts'
import { issueVisuals } from '../issue-visuals.ts'
import { workIssues } from '../issues.ts'
import {
  bindProject,
  checkDestinationPath,
  createProjectValidator,
  projectsOverlap,
  sameDirectory,
  validateProject,
} from '../project.ts'
import { scratchFolders } from '../scratch.ts'
import { buildWorkIssue } from '../tools/build-work-issue.mjs'
import { createVisualSession } from '../visuals.ts'
import { worktreeManager } from '../worktree-manager.ts'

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

function makeGit(cwd, home) {
  const win = process.platform === 'win32'
  const bin = win ? join(process.env.ProgramFiles, ...DESKTOP.windows.gitBinary) : '/usr/bin/git'
  const env = {
    ...(win ? { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH } : { PATH: '/usr/bin:/bin' }),
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
  }
  return (...args) => execFileSync(bin, ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8', windowsHide: true, env }).trim()
}

// --- Independent oracles ---

function oracleChangePreview(path, before, after, creating) {
  const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) || []
  const a = lines(before), b = lines(after)
  let start = 0, left = a.length, right = b.length
  while (start < left && start < right && a[start] === b[start]) start++
  while (left > start && right > start && a[left - 1] === b[right - 1]) { left--; right-- }
  const hunk = end => (start + (end > start ? 1 : 0)) + ',' + (end - start)
  const render = (sign, xs) => xs.map(line => sign + (line.endsWith('\n') ? line : line + '\n\\ No newline at end of file\n')).join('')
  return '--- ' + (creating ? '/dev/null' : 'a/' + path) + '\n+++ b/' + path +
    '\n@@ -' + hunk(left) + ' +' + hunk(right) + ' @@\n' +
    render('-', a.slice(start, left)) + render('+', b.slice(start, right))
}

function oracleImageType(bytes) {
  const header = Buffer.from(bytes).subarray(0, 12).toString('hex')
  if (header.startsWith('89504e470d0a1a0a')) return 'image/png'
  if (header.startsWith('ffd8ff')) return 'image/jpeg'
  if (header.startsWith('52494646') && header.endsWith('57454250')) return 'image/webp'
  if (header.startsWith('47494638')) return 'image/gif'
}

function oracleAvailableBranch(names, requested) {
  const branches = new Set(names.map(name => name.toLowerCase()))
  const blocked = new Set(branches)
  for (const name of branches) {
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) blocked.add(name.slice(0, i))
  }
  const parts = requested.split('/')
  const conflict = parts.some((_, i) => i > 0 && branches.has(parts.slice(0, i).join('/').toLowerCase()))
  const stem = conflict ? parts.join('-') : requested
  let name = stem
  for (let i = 1; blocked.has(name.toLowerCase()); i++) name = stem + '-' + i
  return name
}

function oracleCheckoutName(common, branch) {
  const digest = createHash('sha256').update(common + '\0' + branch).digest('hex').slice(0, 16)
  let prefix = 'fish'
  for (const c of '-' + branch.replace(/^(t3|fish)[/-]/, '').replaceAll('/', '-')) {
    if (Buffer.byteLength(prefix + c) > 23) break
    prefix += c
  }
  return prefix + '-' + digest
}

function oracleFormatBranchName(raw, limit) {
  const folds = {
    ŀ: 'l', ŉ: 'n', đ: 'd', ð: 'd', ß: 'ss', ł: 'l', ø: 'o', æ: 'ae', œ: 'oe',
    þ: 'th', ħ: 'h', ı: 'i', ĸ: 'q', ŋ: 'n', ŧ: 't',
  }
  const letters = new RegExp('[' + Object.keys(folds).join('') + ']', 'gui')
  const fragment = raw.replace(letters, ch => folds[ch.toLowerCase()])
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .trim().toLowerCase().replace(/['"`]/g, '').replace(/^[./\s_-]+|[./\s_-]+$/g, '')
    .replace(/[^a-z0-9/_-]+/g, '-').replace(/\/+/g, '/').replace(/-+/g, '-')
    .replace(/^[./_-]+|[./_-]+$/g, '').slice(0, limit).replace(/[./_-]+$/g, '')
  return 't3/' + (fragment || 'update')
}

function oracleLocalImagePath(value) {
  if (typeof value !== 'string' || /[\x00-\x1f\\]/.test(value)) return
  let path = value.trim()
  if (/^file:\/\//i.test(path)) {
    try {
      const url = new URL(path)
      if (url.host || url.search || url.hash || /%2f/i.test(url.pathname)) return
      path = decodeURIComponent(url.pathname)
    } catch { return }
  }
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)|[\x00-\x1f\\]/i.test(path) ||
      !/\.(?:avif|bmp|gif|ico|heic|heif|jfif|jpe?g|png|svg|tiff?|webp)$/i.test(path)) return
  return path
}

// --- Tests ---

test('b4-project: changePreview matches line-array oracle across 3000 generated diffs', () => {
  const rng = makeRng(SEED + 1)
  const atoms = ['', 'a', 'b', 'bb', 'α', '中', ' ', '\t', 'a\n', 'b\n', '\n', 'line\n', 'line', 'x\ny\n', 'x\ny']
  const gen = () => Array.from({ length: randInt(rng, 0, 8) }, () => pick(rng, atoms)).join('')
  const edges = [
    ['', ''], ['', '\n'], ['\n', ''], ['a', 'a'], ['a\n', 'a\n'], ['a', 'a\n'], ['a\n', 'a'],
    ['a\nb', 'a\nb'], ['a\nb\n', 'a\nb\nc\n'], ['a\n\nb', 'a\nb'], ['a\nc\nb', 'a\nc\nc\nb'],
    ['a\nxb\nc', 'a\nb\nc'], ['a\nb\nc', 'a\nxb\nc'], ['x\nb\n', 'y\nb\n'], ['ax\n', 'bx\n'],
    ['a\n\n', 'a\n'], ['a\n', 'a\n\n'], ['\n\n', '\n'], ['a\nb', 'a\ncb'],
  ]
  for (const [before, after] of edges) {
    for (const creating of [false, true]) {
      assert.equal(changePreview('src/f.ts', before, after, creating), oracleChangePreview('src/f.ts', before, after, creating))
    }
  }
  for (let i = 0; i < 3000; i++) {
    const before = gen(), after = gen(), creating = rng() < 0.3
    const path = `dir/${i}.txt`
    assert.equal(changePreview(path, before, after, creating), oracleChangePreview(path, before, after, creating),
      `seed=${SEED + 1} i=${i} before=${JSON.stringify(before)} after=${JSON.stringify(after)} creating=${creating}`)
  }
})

test('b4-project: imageType matches hex-header oracle for all lengths 0..20 and offset views', () => {
  const rng = makeRng(SEED + 2)
  const sigs = [
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    [0xff, 0xd8, 0xff],
    [0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50],
    [0x52, 0x49, 0x46, 0x46, 0x57, 0x45, 0x42, 0x50],
    [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
    [0x52, 0x49, 0x46, 0x46, 0x57, 0x45, 0x42, 0x50, 0x00],
  ]
  for (const sig of sigs) {
    for (let len = 0; len <= sig.length + 2; len++) {
      const backing = new Uint8Array(len + 5)
      backing.fill(0xaa)
      for (let j = 0; j < len; j++) backing[j + 3] = sig[j] ?? (j & 0xff)
      const view = backing.subarray(3, 3 + len)
      assert.equal(imageType(view), oracleImageType(view), `sig=${sig} len=${len}`)
    }
  }
  for (let i = 0; i < 1000; i++) {
    const len = randInt(rng, 0, 20)
    const buf = new Uint8Array(len)
    for (let j = 0; j < len; j++) buf[j] = randInt(rng, 0, 255)
    assert.equal(imageType(buf), oracleImageType(buf))
  }
})

test('b4-project: worktree naming invariants (temporaryBranch, availableBranch, checkoutName)', () => {
  const rng = makeRng(SEED + 3)
  assert.equal(temporaryBranch(new Set(['t3']), 'deadbeef'), 't3-deadbeef')
  assert.equal(temporaryBranch(new Set(['T3', 'main']), 'deadbeef'), 't3/deadbeef')

  const segs = ['t3', 'T3', 'feat', 'Feat', 'a', 'A', 'fix', 'test', 'child', '中文', '1']
  for (let i = 0; i < 400; i++) {
    const count = randInt(rng, 0, 12)
    const existing = Array.from({ length: count }, () =>
      Array.from({ length: randInt(rng, 1, 3) }, () => pick(rng, segs)).join('/'))
    const requested = Array.from({ length: randInt(rng, 1, 3) }, () => pick(rng, segs)).join('/')
    const result = availableBranch(existing, requested)
    assert.equal(result, oracleAvailableBranch(existing, requested))
    const lowerSet = new Set(existing.map(n => n.toLowerCase()))
    const resLower = result.toLowerCase()
    assert.equal(lowerSet.has(resLower), false, `collides with existing: ${result}`)
    for (const ex of lowerSet) {
      assert.equal(ex.startsWith(resLower + '/'), false, `result is prefix of ${ex}: ${result}`)
      assert.equal(resLower.startsWith(ex + '/'), false, `existing ${ex} is prefix of ${result}`)
    }
  }

  const branchSamples = [
    't3/main', 'fish-abc', 't3/中文分支🐟测试', 'feature/a/b/c/d/e/f',
    't3/' + '\ud83d', 't3/' + 'a\ud800b', 't3/' + 'é'.repeat(30), '', 't3/', 'a'.repeat(50),
  ]
  for (const branch of branchSamples) {
    for (const common of ['/repo/.git', '/a/b/.git']) {
      const out = checkoutName(common, branch)
      assert.equal(out, oracleCheckoutName(common, branch))
      assert.match(out, /^fish-.*-[0-9a-f]{16}$/)
      const prefix = out.slice(0, out.length - 17)
      assert.ok(Buffer.byteLength(prefix) <= 23, `prefix byte length exceeded: ${Buffer.byteLength(prefix)}`)
    }
  }
})

test('b4-project: branch-name, scratchNames, and localImagePath property invariants', () => {
  const rng = makeRng(SEED + 4)
  const chars = [
    'a', 'Z', '0', '-', '_', '/', '.', ' ', "'", '"', '`',
    'ŀ', 'ŉ', 'đ', 'ð', 'ß', 'ł', 'ø', 'æ', 'œ', 'þ', 'ħ', 'ı', 'ĸ', 'ŋ', 'ŧ',
    'Ł', 'Ø', 'Æ', 'Œ', 'Ð', 'Ş', 'é', '\u0301', '中', '文', '🐟', '\ud83d',
  ]
  for (let i = 0; i < 600; i++) {
    const raw = Array.from({ length: randInt(rng, 0, 32) }, () => pick(rng, chars)).join('')
    const limit = randInt(rng, 1, 40)
    const out = formatBranchName(raw, limit)
    assert.equal(out, oracleFormatBranchName(raw, limit))
    assert.ok(out.startsWith('t3/'))
    const frag = out.slice(3)
    assert.ok(frag.length <= Math.max(limit, 6))
    assert.match(frag, /^[a-z0-9][a-z0-9/_-]*$/)
    assert.doesNotMatch(frag, /\/\/|--|[./_-]$/)

    const msg = branchMessage(raw, limit)
    if (raw.length <= limit) assert.equal(msg, raw)
    else {
      assert.ok(msg.endsWith('\n\n[truncated]'))
      const head = msg.slice(0, -'\n\n[truncated]'.length)
      assert.ok(!/[\ud800-\udbff]$/.test(head))
      assert.ok(head.length <= limit)
    }

    const [shortName, fullName] = scratchNames(raw, `Thread-${i}_XYZ`, new Date('2026-12-30T00:00:00.000Z'))
    assert.match(shortName, /^2026-12-30-(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?[a-z0-9]+$/)
    assert.match(fullName, /^2026-12-30-(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?[a-z0-9]+$/)
  }

  assert.equal(branchModel([{ id: 'x' }, { id: 'd', isDefault: true }, { id: 'openai.gpt-6-luna' }, { id: 'gpt-6-luna' }]), 'gpt-6-luna')
  assert.equal(branchModel([{ id: 'x' }, { id: 'd', isDefault: true }, { id: 'openai.gpt-6-luna' }]), 'openai.gpt-6-luna')
  assert.equal(branchModel([{ id: 'x' }, { id: 'd', isDefault: true }]), 'd')
  assert.equal(branchModel([{ id: 'x' }]), 'x')
  assert.equal(branchModel([]), 'gpt-6-luna')
  assert.equal(branchModel(undefined), 'gpt-6-luna')

  const imgCases = [
    null, 42, '', '   ', '/a/b.png', '/a/b%23#?.PNG', 'file:///a/b%20c.webp', 'file:///a/b%2fc.png',
    'file:///a/b%0ac.png', 'file://host/a.png', 'file:///a.png?q=1', 'file:///a.png#h',
    'https://x.test/a.png', '//host/share/a.png', 'C:\\a\\b.png', '/a/b\x00.png', '/a/b.txt',
    'file:///%E0%A4%A.png', '/a/b.avif', '/a/b.svg', '/a/b.tiff', '/a/b.jfif', '  /x.heic  ',
  ]
  for (const input of imgCases) {
    assert.equal(localImagePath(input), oracleLocalImagePath(input), String(input))
  }
})

test('b4-project: project.ts path traversal, symlinks, NFD/case folding, validator parity, and no path leaks', t => {
  const base = tempDir(t, 'b4-proj-')
  const docs = join(base, '访谈')
  const cafe = join(base, 'Café')
  const data = join(base, 'data')
  const dataSibling = join(base, 'data-copy')
  const nested = join(data, 'inner')
  mkdirSync(docs)
  mkdirSync(cafe)
  mkdirSync(nested, { recursive: true })
  mkdirSync(dataSibling)
  const file = join(base, 'file.txt')
  writeFileSync(file, 'x')
  const aliasBase = join(base, 'alias-base')
  symlinkSync(base, aliasBase)
  const aliasData = join(base, 'alias-data')
  symlinkSync(nested, aliasData)
  const aliasDocsInside = join(data, 'alias-docs')
  symlinkSync(docs, aliasDocsInside)
  const dangling = join(base, 'dangling')
  symlinkSync(join(base, 'missing-target'), dangling)

  const policy = { protectedRoots: [data, join(base, 'CAFE\u0301', 'private'), join(base, 'future', 'db')] }
  const validate = createProjectValidator(policy)

  const expectCode = (fn, expected) => {
    assert.throws(fn, err => {
      assert.match(err.code, /^WORK_PROJECT_(INVALID|PROTECTED|CHANGED)$/)
      if (expected) assert.equal(err.code, expected)
      assert.equal(err.message, err.code)
      assert.equal(err.cause, undefined)
      assert.equal(err.path, undefined)
      return true
    })
  }

  // Traversal, control chars, root, non-strings, files, lone surrogates
  for (const bad of [null, undefined, 1, {}, [], '', 'rel', '/', docs + '/..', docs + '/.', docs + '\0', docs + '\n',
    docs + '\u2028', docs + '\ud800', file, join(base, 'no-such')]) {
    expectCode(() => bindProject(bad, policy), 'WORK_PROJECT_INVALID')
    assert.equal(validate({ path: bad, name: 'x', device: '1', inode: '1' }), false)
  }

  // Protected overlap across direct, ancestor, descendant, symlink sides, NFD/case
  for (const p of [data, nested, base, aliasData, aliasDocsInside, join(aliasBase, 'data', 'inner'), cafe]) {
    expectCode(() => bindProject(p, policy), 'WORK_PROJECT_PROTECTED')
  }

  // Sibling with shared string prefix stays allowed
  const okSibling = bindProject(dataSibling, policy)
  const okDocs = bindProject(docs, policy)
  assert.equal(validate(okSibling), true)
  assert.equal(validate(okDocs), true)
  assert.equal(validateProject(okDocs, policy), true)
  assert.equal(projectsOverlap(okDocs, okSibling), false)
  assert.equal(projectsOverlap(okDocs, { path: join(aliasBase, '访谈') }), true)
  assert.equal(projectsOverlap({ path: data }, { path: dataSibling }), false)

  // sameDirectory equivalence relation
  const aliasDocs = join(aliasBase, '访谈')
  assert.equal(sameDirectory(docs, aliasDocs), true)
  assert.equal(sameDirectory(aliasDocs, docs), true)
  assert.equal(sameDirectory(docs, docs), true)
  assert.equal(sameDirectory(docs, dataSibling), false)
  assert.equal(sameDirectory(file, file), true)
  assert.equal(sameDirectory(file, join(aliasBase, 'file.txt')), false)
  assert.equal(sameDirectory('relative', 'relative'), true)
  assert.equal(sameDirectory('relative', docs), false)

  // createProjectValidator parity with validateProject on tampered bindings
  const tampered = [
    null, [], {}, { ...okDocs, name: 'wrong' }, { ...okDocs, device: '0' }, { ...okDocs, inode: '0' },
    { ...okDocs, inode: Number(okDocs.inode) }, { ...okDocs, path: data }, { ...okDocs, path: docs + '/..' },
    okDocs, okSibling,
  ]
  for (const candidate of tampered) {
    let expected = false
    try { expected = validateProject(candidate, policy) } catch { expected = false }
    assert.equal(validate(candidate), expected)
  }

  // checkDestinationPath rejects symlink parent, protected suffix, NFD/case, dangling symlink
  checkDestinationPath(join(docs, 'new-tree'), policy)
  expectCode(() => checkDestinationPath(join(aliasBase, '访谈', 'new-tree'), policy), 'WORK_PROJECT_PROTECTED')
  expectCode(() => checkDestinationPath(join(base, 'future', 'db', 'child'), policy), 'WORK_PROJECT_PROTECTED')
  expectCode(() => checkDestinationPath(join(base, 'CAFE\u0301', 'private', 'x'), policy), 'WORK_PROJECT_PROTECTED')
  // checkDestinationPath propagates raw ENOENT on dangling symlink ancestors (unlike bindProject).
  assert.throws(() => checkDestinationPath(join(dangling, 'child'), policy), err => err.code === 'ENOENT')

  // Directory swap / TOCTOU detected
  const swapped = join(base, 'swapped')
  mkdirSync(swapped)
  const swapBinding = bindProject(swapped, policy)
  renameSync(swapped, join(base, 'swapped-old'))
  mkdirSync(swapped)
  expectCode(() => validateProject(swapBinding, policy), 'WORK_PROJECT_CHANGED')
  assert.equal(validate(swapBinding), false)
})

test('b4-project: git-worktrees rollback compare-and-delete, symlink, managed discovery, and restore guards', async t => {
  const base = tempDir(t, 'b4-git-')
  const repo = join(base, 'repo')
  const root = join(base, 'trees')
  const git = makeGit(base, base)
  git('init', '-q', '-b', 'main', repo)
  const repoGit = makeGit(repo, base)
  writeFileSync(join(repo, 'f.txt'), 'v1')
  repoGit('add', 'f.txt')
  repoGit('commit', '-qm', 'c1')

  // Rollback must NOT delete a branch whose tip moved after creation
  const created = await createWorktree(repo, { baseRef: 'main', startFromOrigin: false }, root)
  const creationTip = created.creationTip
  assert.match(creationTip, /^[0-9a-f]{40}$/)
  assert.equal(Object.keys(created).includes('creationTip'), false, 'creationTip remains non-enumerable')
  writeFileSync(join(created.path, 'f.txt'), 'v2')
  repoGit('-C', created.path, 'commit', '-qam', 'c2')
  await rollbackCreatedWorktree(repo, created.path, created.branch, creationTip, false)
  assert.ok(repoGit('show-ref', '--verify', 'refs/heads/' + created.branch))
  await rollbackCreatedWorktree(repo, created.path, 'wrong-branch', creationTip, true)
  assert.ok(existsSync(created.path), 'rollback must not remove worktree when branch mismatches')

  // Rollback deletes clean reserved branch when tip matches creationTip and tree absent
  const tempBranch = 't3/rollback-test'
  repoGit('branch', tempBranch, creationTip)
  await rollbackCreatedWorktree(repo, join(root, 'repo', 'nonexistent'), tempBranch, creationTip, false)
  assert.equal(repoGit('branch', '--list', tempBranch), '')

  // Main worktree rollback is always refused
  await rollbackCreatedWorktree(repo, repo, 'main', creationTip, true)
  assert.ok(existsSync(join(repo, '.git')))

  // Parallel same-name renames resolve conflicts deterministically
  const w1 = await createWorktree(repo, { baseRef: 'main', startFromOrigin: false }, root)
  const w2 = await createWorktree(repo, { baseRef: 'main', startFromOrigin: false }, root)
  const renamed = await Promise.all([
    renameWorktreeBranch(repo, w1.path, w1.branch, 't3/race'),
    renameWorktreeBranch(repo, w2.path, w2.branch, 't3/race'),
  ])
  assert.deepEqual(renamed.map(r => r.branch).sort(), ['t3/race', 't3/race-1'])

  // Symlink replacement cannot be removed by removeWorktree, and removeUnavailableWorktree spares target
  const target = join(base, 'target-keep')
  mkdirSync(target)
  writeFileSync(join(target, 'keep.txt'), 'safe')
  renameSync(w1.path, join(base, 'moved-w1'))
  symlinkSync(target, w1.path, process.platform === 'win32' ? 'junction' : 'dir')
  const listed = await managedWorktrees(repo, root)
  assert.equal(listed.find(e => e.path === w1.path)?.unavailable, true)
  await assert.rejects(removeWorktree(repo, w1.path))
  await removeUnavailableWorktree(repo, w1.path, root)
  assert.equal(existsSync(w1.path), false)
  assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'safe')

  // Restore refuses existing empty dir & symlink; succeeds once cleared
  mkdirSync(w1.path)
  await assert.rejects(restoreWorktree(repo, w1.path, renamed[0].branch, root))
  rmSync(w1.path, { recursive: true })
  const restored = await restoreWorktree(repo, w1.path, renamed[0].branch, root)
  assert.equal((await checkWorktree(repo, restored.path)).branch, renamed[0].branch)

  // Dirty switch refusal preserves untracked/ignored/modified
  writeFileSync(join(w2.path, 'f.txt'), 'dirty')
  await assert.rejects(removeWorktree(repo, w2.path))
  repoGit('-C', w2.path, 'checkout', '--', 'f.txt')
  await assert.rejects(switchBranch(repo, w2.path, { branch: renamed[0].branch + '-missing' }))
  assert.equal((await switchBranch(repo, w2.path, { branch: renamed[0].branch })).path, w1.path)
})

test('b4-project: worktreeManager & checkouts.projectThreads match O(N^2) oracle and enforce single-use IDs', async t => {
  const rng = makeRng(SEED + 5)
  const base = tempDir(t, 'b4-mgr-')
  const storeDir = join(base, 'store')
  mkdirSync(storeDir)
  const { db, transaction, close } = openDatabase(storeDir)
  t.after(close)
  const policy = { protectedRoots: [storeDir] }
  const scratch = scratchFolders(storeDir, policy)
  const available = project => {
    try { return validateProject(project, policy) } catch { return false }
  }
  const workspaces = checkouts({ db, transaction, directory: storeDir, policy, scratch, available, push() {} })

  // Randomized prefix-collision / shared / nested / sibling paths vs O(N^2) oracle
  const pool = ['/r/a', '/r/a-2', '/r/a/sub', '/r/b', '/r/b/c', '/r/b-c', '/r/d']
  const projects = pool.slice(0, 3).map((p, i) => ({
    id: `p${i}`, name: `p${i}`, path: p, device: '1', inode: String(i + 1), scratch: 0,
  }))
  const insertThread = db.prepare("INSERT INTO thread(id,projectId,provider,title,updatedAt) VALUES(?,?,'codex','',?)")
  const insertCheckout = db.prepare('INSERT INTO checkout(threadId,id,mode,branch,isRemote,startFromOrigin,path,device,inode,cleaned) VALUES(?,?,?,?,0,0,?,?,?,?)')
  for (const p of projects) {
    db.prepare('INSERT INTO project(id,name,path,device,inode,scratch) VALUES(?,?,?,?,?,0)').run(p.id, p.name, p.path, p.device, p.inode)
  }
  const threads = []
  const checkoutRows = []
  for (let i = 0; i < 40; i++) {
    const tid = `t${i}`, pid = pick(rng, projects).id
    const path = rng() < 0.2 ? null : pick(rng, pool)
    const cleaned = rng() < 0.2 ? 1 : 0
    insertThread.run(tid, pid, '2026-12-30T00:00:00.000Z')
    insertCheckout.run(tid, `w${i}`, path ? 'local' : 'worktree', 'main', path, path ? '1' : null, path ? '1' : null, cleaned)
    threads.push({ id: tid, projectId: pid, status: 'idle' })
    checkoutRows.push({ threadId: tid, path, cleaned })
  }
  const projectFn = workspaces.projectThreads(projects, () => true)
  const allEntries = [...projects, ...checkoutRows.filter(r => r.path)]
  const inside = (child, parent) => child === parent || child.startsWith(parent + '/')
  for (let i = 0; i < threads.length; i++) {
    const actual = projectFn(threads[i])
    const row = checkoutRows[i]
    const oracleCanDelete = !!row.path && !row.cleaned &&
      !allEntries.some(other => other !== row && inside(other.path, row.path))
    assert.equal(actual.canDeleteWorktree, oracleCanDelete, `thread=${threads[i].id} path=${row.path}`)
  }

  // worktreeManager candidate IDs cannot be replayed or forged
  const mgr = worktreeManager({
    db, transaction, root: join(base, 'trees'), available: () => false,
    bind: p => ({ path: p, name: basename(p), device: '1', inode: '1' }),
    withProject: (_, fn) => fn(),
  })
  const listed = await mgr.list()
  assert.deepEqual(listed.worktrees, [])
  await assert.rejects(mgr.clean(['forged-id']))
  await mgr.close()
  await workspaces.close()
})

test('b4-project: issues pagination, selection oracle, issueVisuals isolation, and issueBridge guards', async t => {
  const rng = makeRng(SEED + 6)
  // Selection oracle checks
  assert.equal(matchesIssueSelection('[x](https://secret.invalid) and **x**', { text: 'x', start: 0, end: 1, prefix: '', suffix: '' }), false)
  assert.equal(matchesIssueSelection('[x](https://secret.invalid) and **x**', { text: 'x', start: 0, end: 1, prefix: '', suffix: ' and x' }), true)
  assert.equal(matchesIssueSelection('A &lt; B &amp; C', { text: 'A < B & C', start: 0, end: 9, prefix: '', suffix: '' }), true)
  assert.equal(matchesIssueSelection('', { text: '', start: 0, end: 0, prefix: '', suffix: '' }), true)
  assert.equal(matchesIssueSelection('abc', { text: '', start: 0, end: 0, prefix: '', suffix: '' }), false)

  const dir = tempDir(t, 'b4-issue-')
  const { db, close } = openDatabase(dir)
  t.after(close)
  let enabled = true
  const svc = workIssues(db, () => enabled)
  db.prepare("INSERT INTO project(id,name,path,device,inode) VALUES('p1','p','/tmp/p','1','1')").run()
  db.prepare("INSERT INTO thread(id,projectId,provider,title,updatedAt) VALUES('th1','p1','codex','','2026-12-30')").run()
  db.prepare("INSERT INTO turn(id,threadId,inputId,status,updatedAt) VALUES('tu1','th1','in1','completed','t')").run()
  db.prepare("INSERT INTO message(id,threadId,turnId,seq,role,title,text,status) VALUES('u0','th1','tu1',1,'user','','q','')").run()
  db.prepare("INSERT INTO message(id,threadId,turnId,seq,role,title,text,status) VALUES('v0','th1','tu1',2,'visual','','<html>v0</html>','')").run()
  db.prepare("INSERT INTO message(id,threadId,turnId,seq,role,title,text,status) VALUES('m1','th1','tu1',3,'assistant','','body','completed')").run()
  db.prepare("INSERT INTO message(id,threadId,turnId,seq,role,title,text,status,phase) VALUES('c1','th1','tu1',4,'assistant','','c','completed','commentary')").run()
  db.prepare("INSERT INTO message(id,threadId,turnId,seq,role,title,text,status) VALUES('v1','th1','tu1',5,'visual','','<html>v1</html>','')").run()
  db.prepare("INSERT INTO message(id,threadId,turnId,seq,role,title,text,status) VALUES('m2','th1','tu1',6,'assistant','','next','completed')").run()
  db.prepare("INSERT INTO message(id,threadId,turnId,seq,role,title,text,status) VALUES('v2','th1','tu1',7,'visual','','<html>v2</html>','')").run()
  assert.deepEqual(issueVisuals(db, 'm1'), { before: ['<html>v0</html>'], after: [] })
  assert.deepEqual(issueVisuals(db, 'm2'), { before: ['<html>v1</html>'], after: ['<html>v2</html>'] })
  assert.equal(issueVisuals(db, 'missing'), null)

  // Multi-note astral Unicode pagination matches full concatenated text with zero split surrogates
  const issueId = svc.handle({ threadId: 'th1', input: { action: 'create', title: '分页测试' } }).data.id
  const chunks = ['a', '中', '🐟', '🚀', 'x\n', 'é\u0301']
  const expectedNotes = []
  const pageSize = DESKTOP.work.issues.toolPageChars
  for (let i = 0; i < 4; i++) {
    const len = i === 1 ? pageSize + 50 : randInt(rng, 200, 600)
    const text = Array.from({ length: len }, () => pick(rng, chunks)).join('')
    expectedNotes.push(text)
    db.prepare("INSERT INTO issueNote(issueId,threadId,messageId,kind,text,createdAt) VALUES(?, 'th1', 'm1', 'answer', ?, 't')")
      .run(issueId, text)
  }
  const reconstructed = new Map()
  let cursor
  for (let guard = 0; guard < 50; guard++) {
    const page = svc.readIssue(issueId, cursor)
    for (const note of page.notes) {
      assert.equal(note.text.isWellFormed(), true, 'pagination must never split surrogate pairs')
      reconstructed.set(note.id, (reconstructed.get(note.id) ?? '') + note.text)
    }
    if (!page.next) break
    cursor = page.next
  }
  assert.deepEqual([...reconstructed.values()], expectedNotes)
  for (const badCursor of ['0:0', '-1:0', '1:-1', '999999:0', '1:abc', '']) {
    assert.throws(() => svc.readIssue(issueId, badCursor))
  }

  // Disabled plugin blocks reads and index
  enabled = false
  assert.equal(svc.index(), undefined)
  assert.throws(() => svc.readIssue(issueId))
  enabled = true

  // issueBridge rejects invalid inputs and unbound/aborted calls
  const tool = buildWorkIssue(dir)
  const bridge = await issueBridge(tool)
  t.after(() => bridge.close())
  let reads = 0
  const ac = new AbortController()
  bridge.bind({ signal: ac.signal, readIssue(id, cur) { reads++; return { id, title: 'test', notes: [{ id: 1, text: cur ?? 'page1' }] } } })
  const execFileAsync = promisify(execFile)
  const runIssue = async (...args) => (await execFileAsync(process.execPath, [tool, 'read', ...args], { env: bridge.environment, encoding: 'utf8' })).stdout
  assert.deepEqual(JSON.parse(await runIssue(String(issueId))), { id: issueId, title: 'test', notes: [{ id: 1, text: 'page1' }] })
  for (const bad of ['0', '-5', '1.5', 'abc']) {
    await assert.rejects(runIssue(bad))
  }
  await assert.rejects(runIssue(String(issueId), 'bad\ncursor'))
  assert.equal(reads, 1)
  ac.abort()
  await assert.rejects(runIssue(String(issueId)))
  assert.equal(reads, 1)
})

test('b4-project: attachmentSuggestions and visuals enforce symlink, control-char, hardlink, and budget isolation', async t => {
  const base = tempDir(t, 'b4-att-vis-')
  const proj = join(base, 'proj')
  const outside = join(base, 'outside')
  mkdirSync(join(proj, 'node_modules'), { recursive: true })
  mkdirSync(join(proj, 'sub'), { recursive: true })
  mkdirSync(outside)
  writeFileSync(join(outside, 'secret.txt'), 'nope')
  writeFileSync(join(proj, 'ok.png'), 'img')
  writeFileSync(join(proj, 'node_modules', 'skip.js'), 'skip')
  writeFileSync(join(proj, 'sub', 'readme.md'), 'hi')
  symlinkSync(outside, join(proj, 'linked-dir'))
  symlinkSync(join(outside, 'secret.txt'), join(proj, 'linked.txt'))
  const rows = await attachmentSuggestions(proj, { query: '', trigger: '@' }, new AbortController().signal)
  const labels = rows.map(r => r.label).sort()
  assert.deepEqual(labels, ['ok.png', 'sub', 'sub/readme.md'])
  assert.equal(rows.find(r => r.label === 'ok.png')?.kind, 'image')
  assert.equal(rows.find(r => r.label === 'sub')?.kind, 'folder')
  await assert.rejects(attachmentSuggestions(proj, { query: '', trigger: '!' }, new AbortController().signal))
  const aborted = await attachmentSuggestions(proj, { query: '', trigger: '@' }, AbortSignal.abort())
  assert.deepEqual(aborted, [])

  // Visuals isolation
  const tool = join(base, DESKTOP.files.workVisual)
  writeFileSync(tool, 'mock', { mode: 0o700 })
  const events = []
  const session = createVisualSession(tool, ev => events.push(ev), new AbortController().signal)
  const visDir = session.environment.CHONKYFISH_VISUAL_DIR
  const validId = randomUUID() + '.html'
  const badId = 'not-a-uuid.html'
  const hardId = randomUUID() + '.html'
  const nulId = randomUUID() + '.html'
  const symId = randomUUID() + '.html'
  const blankId = randomUUID() + '.html'
  writeFileSync(join(visDir, validId), '<!doctype html><html><body>ok</body></html>')
  writeFileSync(join(visDir, badId), '<html>bad</html>')
  writeFileSync(join(visDir, nulId), '<html>\x00</html>')
  writeFileSync(join(visDir, blankId), '   \n  ')
  writeFileSync(join(outside, 'ext.html'), '<html>ext</html>')
  linkSync(join(outside, 'ext.html'), join(visDir, hardId))
  symlinkSync(join(outside, 'ext.html'), join(visDir, symId))
  session.collect()
  assert.deepEqual(events, [{ type: 'visual', text: '<!doctype html><html><body>ok</body></html>' }])
  session.close()
  assert.equal(existsSync(visDir), false)
})
