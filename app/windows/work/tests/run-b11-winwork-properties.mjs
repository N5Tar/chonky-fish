// Permanent fixed-seed property-based tests for batch 11 winwork modules.
// Zero external dependencies, zero network, zero user credentials or host writes.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { desktopPlugins } from '../../../desktop/modules/index.ts'
import { activationRequirements, planPlugins } from '../../../desktop/plugin-host.ts'
import { encodeDraft } from '../../../desktop/work/algorithms/composer.ts'
import {
  windowsCodexPlugin,
  windowsWorkPlugins,
  workAttachments,
  workAutomation,
  workBackground,
  workBrowser,
  workDetails,
  workFiles,
  workHandoff,
  workHandoffReport,
  workIssues,
  workNotice,
  workWindow,
} from '../../../desktop/work/manifest.ts'
import { windowsPlugins } from '../../host/plugins.ts'
import { browserTool } from '../browser-tool.ts'
import { gitDetails, gitPreview, limitPreview, windowsGitTool } from '../git.ts'
import { preview } from '../preview.ts'
import { windowsWorkspace, withWindowsTools } from '../session.ts'

const SEED = 0xb1107a01
const PNG_VALID = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex').toString('base64')
const PNG_BAD_MAGIC = Buffer.from('4749463839610100010000000021f904', 'hex').toString('base64')
const VISUAL_CLI = fileURLToPath(new URL('../visual-cli.ts', import.meta.url))
const PRELOAD_GIT = fileURLToPath(new URL('../preload-git.ts', import.meta.url))
const HOST_ENTRY = fileURLToPath(new URL('../host.ts', import.meta.url))

function mulberry32(seed) {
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

function makeTempDir(t, prefix = 'cf-b11-winwork-') {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }))
  return dir
}

function runNode(args, { input = '', env = {}, timeout = 15000 } = {}) {
  return new Promise(resolve => {
    const child = execFile(process.execPath, args, {
      env: { ...process.env, ...env },
      timeout,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr })
    })
    child.stdin?.end(input)
  })
}

test('plugins: Windows catalog stays frozen, full-access free, dependency-complete and Mac-isolated', () => {
  assert.ok(Object.isFrozen(windowsPlugins))
  assert.ok(windowsPlugins.length > 0)
  assert.ok(desktopPlugins.every(p => p.platforms.join() === 'macos'))
  const ids = new Set(windowsPlugins.map(p => p.id))
  assert.equal(ids.size, windowsPlugins.length)
  assert.equal(ids.has('work.tasks'), false)
  assert.equal(ids.has('companion.events'), false)
  assert.equal(ids.has('companion.pi'), false)
  assert.equal(ids.has(DESKTOP.scheduledTasks.pluginId), true)
  for (const entry of windowsPlugins) {
    assert.ok(Object.isFrozen(entry), entry.id)
    assert.deepEqual(entry.platforms, ['windows'], entry.id)
    assert.equal(entry.permissions.includes('full-access'), false, entry.id)
    for (const req of activationRequirements(entry, desktopPlugins)) {
      assert.ok(ids.has(req), `${entry.id} missing dependency ${req}`)
    }
    for (const opt of entry.optional) {
      assert.ok(ids.has(opt), `${entry.id} retains unsupported optional ${opt}`)
    }
  }
  for (const workEntry of windowsWorkPlugins) {
    const registered = windowsPlugins.find(p => p.id === workEntry.id)
    assert.ok(registered, workEntry.id)
    for (const field of ['native', 'requires', 'permissions', 'defaultEnabled', 'defaultWith', 'follows', 'title']) {
      assert.deepEqual(registered[field], workEntry[field], `${workEntry.id}.${field}`)
    }
  }
  assert.doesNotThrow(() => planPlugins(windowsPlugins))
})

test('git & preview: fail closed on invalid tool names, unsafe paths and non-Windows hosts', async () => {
  const rng = mulberry32(SEED ^ 0x101)
  const saved = { ProgramFiles: process.env.ProgramFiles, SystemRoot: process.env.SystemRoot }
  try {
    for (const tool of ['cmd', 'powershell', '../git', 'git.exe', '', 'GH', 'GLAB', 'gh', 'glab', 'git']) {
      if (process.platform !== 'win32' || !['git', 'gh', 'glab'].includes(tool)) {
        await assert.rejects(() => windowsGitTool(tool))
      }
    }
    process.env.ProgramFiles = tmpdir()
    process.env.SystemRoot = tmpdir()
    await assert.rejects(() => windowsGitTool('git'))
    await assert.rejects(() => windowsGitTool('gh'))
    await assert.rejects(() => windowsGitTool('glab'))
  } finally {
    if (saved.ProgramFiles === undefined) delete process.env.ProgramFiles
    else process.env.ProgramFiles = saved.ProgramFiles
    if (saved.SystemRoot === undefined) delete process.env.SystemRoot
    else process.env.SystemRoot = saved.SystemRoot
  }

  const badNames = [
    '', ' ', '.env', 'id_rsa', 'node_modules/a.txt', 'vendor/x.js', '__pycache__/a.py',
    'secret.json', 'api_key.txt', 'cert.pem', 'store.pfx', 'CON', 'NUL.txt', 'COM1', 'LPT¹',
    'dir/..', 'dir/./a.txt', 'a.', 'a ', 'a~1.txt', 'a\0b.txt', 'a\u202eb.txt',
    'README.md', 'src/index.ts', 'image.png', 'a'.repeat(DESKTOP.work.maxPathChars + 5),
  ]
  const fakeProject = { path: 'C:\\safe\\repo', device: '1', inode: '2' }
  if (process.platform !== 'win32') {
    for (let i = 0; i < 80; i++) {
      const name = pick(rng, badNames)
      const read = rng() < 0.5
      await assert.rejects(() => preview(fakeProject, name, read))
      assert.match(await gitPreview(name), /未找到受信任/)
      const detail = await gitDetails(name, { action: pick(rng, ['info', 'patch', 'unknown']), path: name })
      assert.match(detail.gitError, /未找到受信任/)
    }
    await assert.rejects(() => preview(fakeProject, 123, false))
    await assert.rejects(() => preview(fakeProject, '', true))
  }
  const preload = await runNode(['--import=' + PRELOAD_GIT, '--input-type=module', '-e', 'console.log("PRELOAD_OK")'])
  assert.equal(preload.code, 0, preload.stderr)
  assert.match(preload.stdout, /PRELOAD_OK/)

  const hostRes = await runNode([HOST_ENTRY])
  assert.equal(hostRes.code, 1)
  assert.equal(hostRes.stderr, 'WORK_HOST_UNAVAILABLE\n')
  assert.doesNotMatch(hostRes.stderr, /\/Users|\/tmp|CHONKYFISH_/)
})

test('git limitPreview: preserves U+FFFD replacement and never exceeds maxPatchBytes or leaves split UTF-8', () => {
  const rng = mulberry32(SEED ^ 0x155)
  const maxBytes = DESKTOP.work.details.maxPatchBytes
  const tail = '\n… 预览已截断'
  const tailBytes = Buffer.byteLength(tail)
  const controlSample = 'a\x00b\x07c\x0bd\x0ce\x1ff\x7fg\u202eh\u2066i\t\n\r'
  assert.equal(
    limitPreview(controlSample),
    'a\uFFFDb\uFFFDc\uFFFDd\uFFFDe\uFFFDf\uFFFDg\uFFFDh\uFFFDi\t\n\r',
  )

  const units = ['a', 'é', '中', '鱼', '🐟', '\x00', '\u202e', '\n']
  for (const unit of ['é', '中', '🐟']) {
    const unitBytes = Buffer.byteLength(unit)
    for (let lead = 0; lead < unitBytes + 2; lead++) {
      const prefix = 'x'.repeat(lead)
      const count = Math.ceil((maxBytes + 64) / unitBytes)
      const input = prefix + unit.repeat(count)
      const out = limitPreview(input)
      assert.ok(out.endsWith(tail), `expected truncation tail for ${unit} lead=${lead}`)
      assert.ok(Buffer.byteLength(out) <= maxBytes, `exceeded maxPatchBytes for ${unit} lead=${lead}`)
      const body = out.slice(0, -tail.length)
      assert.equal(body.endsWith('\uFFFD'), false, `trailing U+FFFD left for ${unit} lead=${lead}`)
      assert.equal(Buffer.byteLength(body) + tailBytes <= maxBytes, true)
    }
  }

  // Exact-fit boundary stays untruncated; one extra ASCII or CJK char triggers safe truncation.
  const exact = 'a'.repeat(maxBytes)
  assert.equal(limitPreview(exact), exact)
  assert.equal(limitPreview(exact + '中').endsWith(tail), true)
  assert.ok(Buffer.byteLength(limitPreview(exact + '中')) <= maxBytes)

  // Randomized mixed ASCII / 2-byte / 3-byte / 4-byte / control / bidi payloads.
  for (let i = 0; i < 40; i++) {
    const lead = randInt(rng, 0, 8)
    const targetBytes = maxBytes - 4 + randInt(rng, 0, 32)
    let input = 'z'.repeat(lead)
    let size = lead
    while (size < targetBytes) {
      const ch = pick(rng, units)
      input += ch
      size += ch <= '\x7f' && /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(ch) ? 3
        : ch === '\u202e' ? 3 : Buffer.byteLength(ch)
    }
    const out = limitPreview(input)
    const sanitized = Buffer.from(input.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '\uFFFD'))
    assert.ok(Buffer.byteLength(out) <= maxBytes, `random case ${i} overflowed maxPatchBytes`)
    assert.equal(out.includes('\x00'), false)
    assert.equal(out.includes('\u202e'), false)
    if (out.endsWith(tail)) {
      const body = out.slice(0, -tail.length)
      const bodyBytes = Buffer.from(body)
      assert.equal(bodyBytes.equals(sanitized.subarray(0, bodyBytes.length)), true, `random case ${i} produced garbled UTF-8 prefix`)
      assert.ok(bodyBytes.length + tailBytes <= maxBytes)
      if (!sanitized.subarray(0, bodyBytes.length).subarray(-3).equals(Buffer.from('\uFFFD'))) {
        assert.equal(body.endsWith('\uFFFD'), false, `random case ${i} left trailing U+FFFD`)
      }
    } else {
      assert.equal(out, sanitized.toString())
    }
  }
})

test('browserTool: generative sequence covers auth, upload, parallel validation, screenshots, cancel and recovery', async () => {
  const rng = mulberry32(SEED ^ 0x202)
  const plainToolA = browserTool({ async request() { return {} } }, { threadId: 't', turnId: 'u', signal: new AbortController().signal }, () => true)
  const plainToolB = browserTool({ async request() { return {} } }, { threadId: 't', turnId: 'u', signal: new AbortController().signal }, () => true)
  assert.equal(plainToolA.spec, plainToolB.spec, 'cached plain spec identity')
  assert.equal(plainToolA.spec.inputSchema.properties.steps, undefined)
  assert.equal(plainToolA.spec.inputSchema.properties.goal, undefined)
  assert.equal(plainToolA.spec.inputSchema.properties.operation.enum.includes('execute'), false)

  const quickStub = {
    instructions: ' JEV-READY',
    async run(cmd, dispatch, signal) { return dispatch(cmd, signal) },
  }
  const quickToolA = browserTool({ async request() { return {} } }, { threadId: 't', turnId: 'u', signal: new AbortController().signal, quickBrowser: quickStub }, () => true)
  const quickToolB = browserTool({ async request() { return {} } }, { threadId: 't', turnId: 'u', signal: new AbortController().signal, quickBrowser: quickStub }, () => true)
  assert.equal(quickToolA.spec, quickToolB.spec, 'cached quick spec identity')
  assert.notEqual(quickToolA.spec, plainToolA.spec)
  assert.ok(quickToolA.spec.inputSchema.properties.steps)
  assert.ok(quickToolA.spec.inputSchema.properties.goal)
  assert.ok(quickToolA.spec.inputSchema.properties.operation.enum.includes('execute'))

  // Every reachable object/array inside cached specs must be deeply frozen so no
  // caller can mutate schema definitions seen by other sessions.
  const verifyDeepFrozen = (value, seen = new Set()) => {
    if (value === null || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    assert.equal(Object.isFrozen(value), true)
    for (const child of Object.values(value)) verifyDeepFrozen(child, seen)
  }
  verifyDeepFrozen(plainToolA.spec)
  verifyDeepFrozen(quickToolA.spec)
  const opSnapshot = [...plainToolA.spec.inputSchema.properties.operation.enum]
  const taskKeysSnapshot = Object.keys(quickToolA.spec.inputSchema.properties.tasks.items.properties)
  assert.throws(() => { plainToolA.spec.name = 'tampered' }, TypeError)
  assert.throws(() => { plainToolA.spec.inputSchema.properties.operation.enum.push('eval') }, TypeError)
  assert.throws(() => { quickToolA.spec.inputSchema.properties.tasks.items.properties.extra = { type: 'string' } }, TypeError)
  assert.throws(() => { quickToolA.spec.inputSchema.properties.steps.items.properties.action.enum.push('shell') }, TypeError)
  assert.deepEqual(plainToolB.spec.inputSchema.properties.operation.enum, opSnapshot)
  assert.deepEqual(Object.keys(quickToolB.spec.inputSchema.properties.tasks.items.properties), taskKeysSnapshot)

  // Run 250 randomized browser tool steps across fresh/closed/revoked sessions.
  let sessions = 0
  for (let round = 0; round < 35; round++) {
    sessions++
    const outer = new AbortController()
    let allowed = rng() > 0.12
    const threadId = rng() > 0.08 ? 'thread-' + sessions : ''
    const turnId = rng() > 0.08 ? 'turn-' + sessions : ''
    const quick = rng() < 0.5 ? quickStub : undefined
    const events = []
    const requests = []
    let closed = false
    const broker = {
      async request(scope, command, signal) {
        requests.push({ scope, command, signal })
        const mode = rng()
        if (mode < 0.1) return { tabId: 'tab-1', url: 'https://example.invalid/', png: PNG_VALID }
        if (mode < 0.16) return { tabId: 'tab-1', png: PNG_BAD_MAGIC }
        if (mode < 0.21) return { tabId: 'tab-1', png: 12345 }
        if (mode < 0.26) return { tabId: 'tab-1', png: '\n' + PNG_VALID + '\n' }
        if (mode < 0.32) return { tabId: 'tab-1', blob: 'x'.repeat(DESKTOP.work.maxFrameBytes) }
        if (mode < 0.4) {
          return {
            tabId: 'tab-1',
            elapsedMs: 12,
            concurrency: { peak: 2, branches: 2, elapsedMs: 12 },
            results: [
              {
                id: 'a', status: 'completed', startMs: 0, endMs: 5,
                quickDecision: { inference: [{ backend: 'cpu', workerId: 'w1', batch: 1, sequence: 1, sequences: 2 }] },
              },
              {
                id: 'b', status: rng() < 0.5 ? 'completed' : 'failed', startMs: 1, endMs: 12,
                quickDecision: { inference: [{ backend: 'cpu', workerId: 'w1', batch: 1, sequence: 2, sequences: 2 }] },
              },
            ],
          }
        }
        return { tabId: 'tab-1', url: 'https://example.invalid/', ok: true }
      },
    }
    const tool = browserTool(broker, { threadId, turnId, signal: outer.signal, quickBrowser: quick, onEvent: e => events.push(e) }, () => allowed)

    const ops = randInt(rng, 4, 9)
    for (let step = 0; step < ops; step++) {
      const actionKind = pick(rng, [
        'status', 'snapshotImg', 'snapshotNoImg', 'uploadOk', 'uploadBad',
        'parallelOk', 'parallelExtra', 'parallelSparse', 'parallelPrimitive', 'inheritedTasks',
        'oversizedCmd', 'revoke', 'close', 'callerAbort', 'outerAbort',
      ])
      if (actionKind === 'revoke') { allowed = false; continue }
      if (actionKind === 'close') { closed = true; tool.close(); continue }
      if (actionKind === 'outerAbort') { closed = true; outer.abort(new Error('outer')); continue }

      const mustAuthFail = closed || !allowed || !threadId || !turnId
      const caller = new AbortController()
      if (actionKind === 'callerAbort') caller.abort(new Error('caller'))

      let cmd
      let expectValidateFail = false
      let expectUpload = false
      if (actionKind === 'status') cmd = { operation: 'status' }
      else if (actionKind === 'snapshotImg') cmd = { operation: 'snapshot', includeImage: true }
      else if (actionKind === 'snapshotNoImg') cmd = { operation: 'snapshot', includeImage: false }
      else if (actionKind === 'uploadOk') { cmd = { operation: 'act', action: 'upload', locator: 'aria-ref=abc-1' }; expectUpload = true }
      else if (actionKind === 'uploadBad') {
        cmd = pick(rng, [
          { operation: 'act', action: 'upload', locator: 'css=.file' },
          { operation: 'act', action: 'upload', locator: 'aria-ref=abc-1', paths: ['/etc/passwd'] },
          { operation: 'status', action: 'upload', locator: 'aria-ref=abc-1' },
        ])
        expectValidateFail = true
      } else if (actionKind === 'parallelOk') {
        cmd = { operation: 'parallel', tasks: [{ id: 'a', operation: 'open', url: 'https://example.invalid/' }] }
      } else if (actionKind === 'parallelExtra') {
        cmd = { operation: 'parallel', url: 'https://example.invalid/', tasks: [{ id: 'a', operation: 'open', url: 'https://example.invalid/' }] }
        expectValidateFail = true
      } else if (actionKind === 'parallelSparse') {
        const sparse = []
        sparse[1] = { id: 'a', operation: 'open', url: 'https://example.invalid/' }
        cmd = { operation: 'parallel', tasks: sparse }
        expectValidateFail = true
      } else if (actionKind === 'parallelPrimitive') {
        cmd = { operation: 'parallel', tasks: [pick(rng, [null, 42, '', []])] }
        expectValidateFail = true
      } else if (actionKind === 'inheritedTasks') {
        cmd = Object.assign(Object.create({ tasks: [] }), { operation: 'status' })
        expectValidateFail = true
      } else if (actionKind === 'oversizedCmd') {
        cmd = { operation: 'status', text: 'a'.repeat(DESKTOP.work.browserControl.maxBytes + 10) }
        expectValidateFail = true
      } else {
        cmd = { operation: 'status' }
      }

      const beforeReqs = requests.length
      try {
        const res = await tool.call(cmd, actionKind === 'callerAbort' ? caller.signal : undefined)
        assert.equal(mustAuthFail, false)
        assert.equal(actionKind === 'callerAbort', false)
        assert.equal(expectValidateFail, false)
        assert.equal(res.success, true)
        const parsed = JSON.parse(res.contentItems[0].text)
        assert.equal(Object.hasOwn(parsed, 'png'), false, 'png must always be stripped from text JSON')
        if (expectUpload) {
          assert.deepEqual(requests.at(-1).command.paths, [])
          assert.equal(requests.at(-1).command.timeoutMs, DESKTOP.work.browserControl.timeoutMs)
        }
        const totalBytes = Buffer.byteLength(JSON.stringify(res.contentItems))
        assert.ok(totalBytes <= DESKTOP.work.maxFrameBytes - DESKTOP.work.browserControl.maxBytes)
        if (res.contentItems.length === 2) {
          assert.equal(cmd.operation === 'snapshot' && cmd.includeImage === true, true)
          assert.equal(res.contentItems[1].type, 'inputImage')
          assert.match(res.contentItems[1].imageUrl, /^data:image\/png;base64,/)
        }
      } catch (error) {
        if (expectValidateFail || mustAuthFail || actionKind === 'callerAbort') {
          assert.equal(requests.length, beforeReqs, `rejected ${actionKind} must not hit broker`)
        } else {
          assert.match(error.message, /Invalid screenshot|Browser result too large|Browser busy|Invalid browser command|Expected independent/)
        }
      }
    }
    tool.close()
    for (const req of requests) assert.equal(req.signal.aborted, true, 'closing tool aborts broker signal')
  }

  // Explicitly verify non-canonical base64 PNG fallback byte check and event emission.
  const events = []
  const spacedPng = PNG_VALID.slice(0, 12) + ' ' + PNG_VALID.slice(12)
  const tool = browserTool({
    async request() {
      return {
        tabId: 't1', png: spacedPng, elapsedMs: 9,
        concurrency: { peak: 2, branches: 2, elapsedMs: 9 },
        results: [
          { id: 'x', status: 'completed', startMs: 0, endMs: 4, quickDecision: { inference: [{ backend: 'cpu', workerId: 'w', batch: 7, sequence: 1, sequences: 2 }] } },
          { id: 'y', status: 'failed', startMs: 1, endMs: 9, quickDecision: { inference: [{ backend: 'cpu', workerId: 'w', batch: 7, sequence: 2, sequences: 2 }] } },
        ],
      }
    },
  }, { threadId: 't', turnId: 'u', signal: new AbortController().signal, onEvent: e => events.push(e) }, () => true)
  const out = await tool.call({ operation: 'snapshot', includeImage: true })
  assert.equal(out.contentItems.length, 2)
  assert.equal(out.contentItems[1].imageUrl, 'data:image/png;base64,' + spacedPng)
  assert.equal(events.length, 1)
  assert.match(events[0].detail, /1 个多请求推理批次/)
  const batchTool = browserTool({
    async request(_scope, command) {
      if (command.url === 'https://example.invalid/fail') throw new Error('boom')
      return { tabId: 'tab-ok', url: command.url }
    },
  }, { threadId: 't', turnId: 'u', signal: new AbortController().signal, onEvent: e => events.push(e) }, () => true)
  const batchRes = await batchTool.call({
    operation: 'parallel',
    tasks: [
      { id: 'x', operation: 'open', url: 'https://example.invalid/ok' },
      { id: 'y', operation: 'open', url: 'https://example.invalid/fail' },
    ],
  })
  assert.equal(batchRes.success, true)
  const batchEvent = events.find(e => e.id.startsWith('browser-batch-'))
  assert.ok(batchEvent)
  assert.equal(batchEvent.status, 'failed')
  assert.equal(batchEvent.title, '浏览器 · 2 项任务')
  tool.close()
  batchTool.close()
})

test('browserTool: late reply after close/revoke is rejected and never emits success', async () => {
  const gate = Promise.withResolvers()
  let allowed = true
  const ctrl = new AbortController()
  const tool = browserTool({
    request(_scope, _cmd, signal) {
      signal.addEventListener('abort', () => gate.reject(new Error('aborted')), { once: true })
      return gate.promise
    },
  }, { threadId: 't', turnId: 'u', signal: ctrl.signal }, () => allowed)
  const pending = tool.call({ operation: 'snapshot' })
  allowed = false
  tool.close()
  await assert.rejects(pending)

  // Recovery: a new authorized tool works immediately afterwards.
  const fresh = browserTool({
    async request() { return { tabId: 'fresh-tab', ok: true } },
  }, { threadId: 't', turnId: 'u2', signal: new AbortController().signal }, () => true)
  const ok = await fresh.call({ operation: 'status' })
  assert.equal(ok.success, true)
  assert.equal(JSON.parse(ok.contentItems[0].text).tabId, 'fresh-tab')
  fresh.close()
})

test('session: generative permission, draft, inspect, parallel-read, cancel and recovery model', async t => {
  const rng = mulberry32(SEED ^ 0x303)
  const root = makeTempDir(t)
  const projectDir = join(root, 'proj')
  mkdirSync(join(projectDir, '.agents', 'skills', 'demo-skill'), { recursive: true })
  writeFileSync(join(projectDir, '.agents', 'skills', 'demo-skill', 'SKILL.md'), '# Demo')
  writeFileSync(join(projectDir, 'alpha.txt'), 'hello')

  const flags = new Map([
    [workWindow.id, true],
    [workDetails.id, true],
    [workFiles.id, true],
    [workAttachments.id, true],
    [workIssues.id, true],
    [workAutomation.id, true],
    [workBackground.id, true],
    [workNotice.id, true],
    [workHandoff.id, true],
    [workHandoffReport.id, true],
    [DESKTOP.scheduledTasks.pluginId, true],
  ])
  const enabled = plugin => flags.get(plugin?.id) === true
  const detailCommands = ['loadRefs', 'listWorktrees', 'cleanWorktrees', 'setWorkspace', 'switchBranch', 'threadDetails']
  let listener
  let projectUnavailable = false
  let projectScratch = false
  let closedCount = 0
  const calls = []
  const baseWorkspace = {
    handle(req) {
      calls.push(req)
      if (req.type === 'snapshot') {
        return {
          requestId: req.requestId,
          ok: true,
          state: {
            details: { ready: true },
            projects: [{ id: 'p1', path: projectDir, scratch: projectScratch, unavailable: projectUnavailable }],
            threads: [{ id: 't1', projectId: 'p1', worktreePath: '', worktreeUnavailable: false, worktreeCleaned: false }],
          },
        }
      }
      if (req.type === 'setNotice') return Promise.resolve({ requestId: req.requestId, ok: true, state: { details: { async: true } } })
      return { requestId: req.requestId, ok: true, state: { details: { sync: true } } }
    },
    handleScheduledWork: req => ({ type: 'scheduledWorkResult', requestId: req.requestId, ok: true }),
    handleCompanion: req => ({ type: 'companionHandoffResult', requestId: req.requestId, ok: true }),
    handleReportRead: req => ({ type: 'companionReportReadResult', requestId: req.requestId, ok: true }),
    subscribe(cb) { listener = cb },
    close() { closedCount++; return Promise.resolve() },
  }

  const ws = windowsWorkspace(baseWorkspace, enabled)
  const received = []
  ws.subscribe(frame => received.push(frame))

  // Non-record requests fail closed without throwing.
  for (const bad of [null, undefined, [], 42, 'snapshot', { type: 123, requestId: 'r0' }]) {
    assert.equal(ws.handle(bad).ok, false)
  }

  // 220 randomized operations checking exact authorization and projection oracles.
  for (let i = 0; i < 220; i++) {
    const op = pick(rng, [
      'toggleFlag', 'toggleProject', 'detailCmd', 'draftCmd', 'quickDecision',
      'stopBackground', 'setNotice', 'unknownCmd', 'deleteWorktree', 'scheduled',
      'companion', 'reportRead', 'emitEvent', 'suggestFiles', 'badSuggest', 'gitPreview',
    ])
    const requestId = 'req-' + i
    if (op === 'toggleFlag') {
      const id = pick(rng, [...flags.keys()])
      flags.set(id, !flags.get(id))
    } else if (op === 'toggleProject') {
      if (rng() < 0.5) projectUnavailable = !projectUnavailable
      else projectScratch = !projectScratch
    } else if (op === 'detailCmd') {
      const type = pick(rng, detailCommands)
      const before = calls.length
      const res = await ws.handle({ requestId, type })
      const ok = flags.get(workWindow.id) && flags.get(workDetails.id)
      assert.equal(res.ok, ok, `${type} auth mismatch`)
      assert.equal(calls.length, before + (ok ? 1 : 0))
      if (ok) assert.equal(res.state.supportsWorktrees, true)
    } else if (op === 'draftCmd') {
      const variant = pick(rng, ['plain', 'nonString', 'badEnvelope', 'files', 'issue', 'tooManyFiles', 'longTitle'])
      let draft
      let draftAllowed = true
      if (variant === 'plain') draft = 'hello'
      else if (variant === 'nonString') { draft = 99; draftAllowed = false }
      else if (variant === 'badEnvelope') { draft = 'x\x1efish-files:not-json'; draftAllowed = false }
      else if (variant === 'files') {
        draft = encodeDraft('hi', [{ path: 'C:\\proj\\a.txt', kind: 'file', mention: '@a.txt' }])
        // On non-Windows hosts drivePath() always returns false.
        draftAllowed = process.platform === 'win32' && flags.get(workAttachments.id)
      } else if (variant === 'issue') {
        draft = encodeDraft('hi', [], null, null, { id: 1, title: 'short' })
        draftAllowed = flags.get(workIssues.id)
      } else if (variant === 'tooManyFiles') {
        draft = encodeDraft('hi', Array.from({ length: DESKTOP.work.composer.maxFiles + 1 }, (_, n) => ({ path: `C:\\p\\${n}.txt`, kind: 'file', mention: '@x' })))
        draftAllowed = false
      } else {
        draft = encodeDraft('hi', [], null, null, { id: 1, title: 'a'.repeat(DESKTOP.work.maxTitleChars + 1) })
        draftAllowed = false
      }
      const res = ws.handle({ requestId, type: 'saveDraft', draft })
      assert.equal(res.ok, Boolean(flags.get(workWindow.id) && draftAllowed), `draft ${variant}`)
    } else if (op === 'quickDecision') {
      const res = ws.handle({ requestId, type: 'quickDecision' })
      assert.equal(res.ok, flags.get(workWindow.id) && flags.get(workAutomation.id))
    } else if (op === 'stopBackground') {
      const res = ws.handle({ requestId, type: 'stopBackground' })
      assert.equal(res.ok, flags.get(workWindow.id) && flags.get(workBackground.id))
    } else if (op === 'setNotice') {
      const res = await ws.handle({ requestId, type: 'setNotice' })
      const ok = flags.get(workWindow.id) && flags.get(workNotice.id)
      assert.equal(res.ok, ok)
      if (ok) {
        assert.equal(res.state.supportsWorktrees, flags.get(workDetails.id))
        assert.equal(Object.hasOwn(res.state, 'details'), flags.get(workDetails.id))
      }
    } else if (op === 'unknownCmd') {
      const type = pick(rng, ['tasks', 'setThreadMemoryMode', 'evalShell', '__proto__'])
      assert.equal(ws.handle({ requestId, type }).ok, false)
    } else if (op === 'deleteWorktree') {
      const res = ws.handle({ requestId, type: 'renameThread', deleteWorktree: true })
      assert.equal(res.ok, flags.get(workWindow.id) && flags.get(workDetails.id))
    } else if (op === 'scheduled') {
      const res = ws.handleScheduledWork({ requestId })
      assert.equal(res.ok, flags.get(workWindow.id) && flags.get(DESKTOP.scheduledTasks.pluginId))
      if (!res.ok) assert.equal(res.code, 'DISABLED')
    } else if (op === 'companion') {
      const res = ws.handleCompanion({ requestId })
      assert.equal(res.ok, flags.get(workWindow.id) && flags.get(workHandoff.id))
      if (!res.ok) assert.equal(res.error.code, 'HANDOFF_DISABLED')
    } else if (op === 'reportRead') {
      const res = ws.handleReportRead({ requestId })
      assert.equal(res.ok, flags.get(workWindow.id) && flags.get(workHandoff.id) && flags.get(workHandoffReport.id))
      if (!res.ok) assert.equal(res.error.code, 'REPORT_DISABLED')
    } else if (op === 'emitEvent') {
      const before = received.length
      const isReport = rng() < 0.5
      listener(isReport ? { type: 'companionReportEvent' } : { type: 'update', state: { details: { live: true } } })
      if (!flags.get(workWindow.id)) {
        assert.equal(received.length, before + 1)
        assert.deepEqual(received.at(-1), { type: 'disconnected' })
      } else if (isReport && (!flags.get(workHandoff.id) || !flags.get(workHandoffReport.id))) {
        assert.equal(received.length, before)
      } else {
        assert.equal(received.length, before + 1)
        if (!isReport) {
          assert.equal(received.at(-1).state.supportsWorktrees, flags.get(workDetails.id))
          assert.equal(Object.hasOwn(received.at(-1).state, 'details'), flags.get(workDetails.id))
        }
      }
    } else if (op === 'suggestFiles') {
      const res = await ws.handle({ requestId, type: 'suggestFiles', projectId: 'p1', query: 'alpha', trigger: '@' })
      const ok = flags.get(workWindow.id) && flags.get(workAttachments.id) && !projectUnavailable && !projectScratch
      assert.equal(res.ok, ok)
      if (ok) assert.ok(res.data.some(item => item.label === 'alpha.txt'))
    } else if (op === 'badSuggest') {
      const res = await ws.handle({ requestId, type: 'suggestFiles', projectId: 'p1', query: 'alpha', trigger: '!' })
      assert.equal(res.ok, false)
    } else if (op === 'gitPreview') {
      const res = await ws.handle({ requestId, type: 'gitPreview', projectId: 'p1' })
      const ok = flags.get(workWindow.id) && flags.get(workDetails.id) && !projectUnavailable && !projectScratch
      assert.equal(res.ok, ok)
      if (ok && process.platform !== 'win32') assert.match(res.text, /未找到受信任/)
      const extra = await ws.handle({ requestId: requestId + '-x', type: 'gitPreview', projectId: 'p1', path: 'extra' })
      assert.equal(extra.ok, false)
    }
  }

  // Parallel read cap and recovery after completion.
  for (const id of flags.keys()) flags.set(id, true)
  projectUnavailable = false
  projectScratch = false
  const burst = await Promise.all(
    Array.from({ length: DESKTOP.work.maxParallelReads + 2 }, (_, idx) =>
      ws.handle({ requestId: 'burst-' + idx, type: 'gitPreview', projectId: 'p1' }),
    ),
  )
  assert.equal(burst.filter(r => r.ok).length, DESKTOP.work.maxParallelReads)
  assert.equal(burst.filter(r => !r.ok).length, 2)
  const recovered = await ws.handle({ requestId: 'after-burst', type: 'gitPreview', projectId: 'p1' })
  assert.equal(recovered.ok, true, 'reads counter must recover after burst')

  // Closing disables inspect/bridge endpoints and cancels cleanly.
  await ws.close()
  assert.equal(closedCount, 1)
  assert.equal((await ws.handle({ requestId: 'c1', type: 'suggestFiles', projectId: 'p1', query: '', trigger: '@' })).ok, false)
  assert.equal(ws.handleScheduledWork({ requestId: 'c2' }).code, 'DISABLED')
  assert.equal(ws.handleCompanion({ requestId: 'c3' }).error.code, 'HANDOFF_DISABLED')
  assert.equal(ws.handleReportRead({ requestId: 'c4' }).error.code, 'REPORT_DISABLED')
})

test('session: withWindowsTools enforces Codex/grant/approval gates and closes tool on failure', async () => {
  const rng = mulberry32(SEED ^ 0x404)
  for (let i = 0; i < 60; i++) {
    const provider = pick(rng, ['codex', 'agy', 'dsh'])
    const hasAuto = rng() < 0.7
    const hasBrowser = rng() < 0.7
    const hasCodex = rng() < 0.7
    const canApprove = rng() < 0.7
    const hasBroker = rng() < 0.8
    const shouldThrow = rng() < 0.35
    let capturedTool
    const baseRunner = {
      async run(options) {
        capturedTool = options.browserTool
        if (shouldThrow) throw new Error('runner boom')
        return 'ok'
      },
    }
    const enabled = plugin =>
      (plugin === workAutomation && hasAuto) ||
      (plugin === workBrowser && hasBrowser) ||
      (plugin === windowsCodexPlugin && hasCodex)
    const broker = hasBroker ? { async request() { return {} } } : null
    const wrapped = withWindowsTools(baseRunner, enabled, broker)
    const expectTool = hasBroker && provider === 'codex' && hasAuto && hasBrowser && hasCodex && canApprove
    const opts = { provider, threadId: 't', turnId: 'u', signal: new AbortController().signal, canApprove: () => canApprove }
    if (shouldThrow) {
      await assert.rejects(() => wrapped.run(opts), /runner boom/)
    } else {
      assert.equal(await wrapped.run(opts), 'ok')
    }
    assert.equal(Boolean(capturedTool), expectTool)
    if (capturedTool) {
      await assert.rejects(() => capturedTool.call({ operation: 'status' }), 'tool must be closed after run exits')
    }
  }
})

test('visual-cli: renders valid HTML uniquely and rejects invalid inputs, symlinks and oversized payloads', async t => {
  const dir = makeTempDir(t, 'cf-b11-visual-')
  const outDir = join(dir, 'out')
  const linkDir = join(dir, 'link')
  mkdirSync(outDir)
  symlinkSync(outDir, linkDir)
  const filePath = join(dir, 'input.html')
  writeFileSync(filePath, '<div>from file</div>')

  const okStdin = await runNode([VISUAL_CLI, 'render', '-'], {
    input: '<p>hello visual</p>',
    env: { CHONKYFISH_VISUAL_DIR: outDir },
  })
  assert.equal(okStdin.code, 0, okStdin.stderr)
  assert.deepEqual(JSON.parse(okStdin.stdout), { published: true })

  const okFile = await runNode([VISUAL_CLI, 'render', filePath], {
    env: { CHONKYFISH_VISUAL_DIR: outDir },
  })
  assert.equal(okFile.code, 0, okFile.stderr)
  assert.deepEqual(JSON.parse(okFile.stdout), { published: true })

  const created = readdirSync(outDir).filter(f => f.endsWith('.html'))
  assert.equal(created.length, 2)
  const contents = created.map(f => readFileSync(join(outDir, f), 'utf8')).sort()
  assert.deepEqual(contents, ['<div>from file</div>', '<p>hello visual</p>'])

  const badCases = [
    { args: ['invalid', '-'], env: { CHONKYFISH_VISUAL_DIR: outDir }, input: '<p>ok</p>' },
    { args: ['render', '-', 'extra'], env: { CHONKYFISH_VISUAL_DIR: outDir }, input: '<p>ok</p>' },
    { args: ['render'], env: { CHONKYFISH_VISUAL_DIR: outDir }, input: '<p>ok</p>' },
    { args: ['render', '-'], env: { CHONKYFISH_VISUAL_DIR: 'relative/dir' }, input: '<p>ok</p>' },
    { args: ['render', '-'], env: { CHONKYFISH_VISUAL_DIR: linkDir }, input: '<p>ok</p>' },
    { args: ['render', '-'], env: { CHONKYFISH_VISUAL_DIR: filePath }, input: '<p>ok</p>' },
    { args: ['render', '-'], env: { CHONKYFISH_VISUAL_DIR: outDir }, input: '   \n\t  ' },
    { args: ['render', '-'], env: { CHONKYFISH_VISUAL_DIR: outDir }, input: '<p>bad\0null</p>' },
    { args: ['render', '-'], env: { CHONKYFISH_VISUAL_DIR: outDir }, input: Buffer.from([0xff, 0xfe, 0xfd]) },
    { args: ['render', '-'], env: { CHONKYFISH_VISUAL_DIR: outDir }, input: 'a'.repeat(DESKTOP.work.visualMaxBytes + 1) },
    { args: ['preview', '-'], env: { CHONKYFISH_VISUAL_DIR: outDir }, input: '<p>no app</p>' },
  ]
  for (const item of badCases) {
    const res = await runNode([VISUAL_CLI, ...item.args], { env: item.env, input: item.input })
    assert.equal(res.code, 1, `expected failure for ${JSON.stringify(item.args)}`)
    assert.match(res.stderr, /FishVisual preview or render failed/)
    assert.doesNotMatch(res.stderr, /\/tmp|\/Users/)
  }
  assert.equal(readdirSync(outDir).length, 2, 'failed calls must never write files')
})
