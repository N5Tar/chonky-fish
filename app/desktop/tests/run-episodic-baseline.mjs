// 默认只测隔离。--ollama 显式启用本地模型，输出仅适用于虚构夹具。
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { createSkillService } from '../../../core/modules/skills/core.js'
import { createSkillTools } from '../../../core/modules/skills/tools.js'
import { createSkillFileStorage } from '../../shared/storage/skills-file.js'
import { createFishRuntime } from '../fish-runtime.js'
import { createBuiltinTools } from '../modules/builtin-tools.js'
import { install } from '../modules/memory.js'
import { personaPrompt } from '../pi-host.js'
import cases from './episodic-cases.mjs'
import { prepareControl } from './episodic-controls.mjs'
import { reliabilityControl } from './episodic-reliability.mjs'

const live = process.argv.includes('--ollama')
const model = 'qwen2.5:7b'
const baseUrl = 'http://127.0.0.1:11434/v1'
const record = process.argv.includes('--record')
const controls = process.argv.includes('--controls')
const reliability = process.argv.includes('--reliability')
assert.ok(!(controls && reliability))
const selected = process.argv.slice(2).filter(s => !['--ollama', '--record', '--controls', '--reliability'].includes(s))
const experiment = reliability ? '004' : controls ? '003' : '002'
const output = new URL('../../../.ai/episodic-' + experiment + '/results.jsonl', import.meta.url)
const completed = new Set()
if (record) {
  assert.ok(live, '--record requires --ollama')
  mkdirSync(new URL('.', output), { recursive: true })
  if (existsSync(output)) {
    for (const line of readFileSync(output, 'utf8').trim().split(/\r?\n/).filter(Boolean)) {
      const row = JSON.parse(line)
      assert.equal(row.model, model)
      assert.ok(!completed.has(row.id))
      completed.add(row.id)
    }
  }
}
assert.equal(new Set(cases.map(c => c.id)).size, 80)
assert.equal(cases.filter(c => c.split === 'blind').length, 56)
for (const id of selected) assert.ok(cases.some(c => c.id === id), id)

function notes(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(f => f.isFile() && !relative(root, f.parentPath).startsWith('sessions' + sep) &&
      relative(root, f.parentPath) !== 'sessions')
    .map(f => readFileSync(join(f.parentPath, f.name), 'utf8'))
}

function registerFiles(runtime, root, trace) {
  for (const tool of createBuiltinTools({ workspace: root })) {
    if (!['read', 'write', 'edit'].includes(tool.name)) continue
    runtime.tools.register({ ...tool, async execute(args) {
      const path = resolve(root, String(args.path || ''))
      const parts = relative(root, path).split(sep)
      // 只允许本次创建的目录内的普通笔记，不提供 shell、链接创建或归档访问。
      if (!/\.(md|txt)$/i.test(path) || /^sessions$/i.test(parts[0]) ||
        parts.some(p => !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(p) ||
          /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p))) {
        trace.push('denied')
        return { ok: false, error: '仅允许记忆目录内的 Markdown 或 txt 文件' }
      }
      const result = await tool.execute({ ...args, path })
      trace.push(tool.name + (result.ok ? '+' : '-'))
      return result
    } })
  }
}

async function run(item, arm) {
  const { query } = item
  const id = arm ? item.id + '/' + arm : item.id
  const turns = arm ? [] : item.turns
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'fish-002-'))
  const root = join(home, 'memory')
  const control = arm && (reliability ? reliabilityControl : prepareControl)(root, item, arm)
  const trace = []
  const phases = []
  let firstQuery = false
  let checked = false
  let calls = 0
  const runtime = createFishRuntime({
    sessionFile: join(home, 'session.json'),
    desktopName: '实验',
    systemPrompt: () => personaPrompt({ memoryRoot: root,
      isActive: name => ['companion.memory', 'companion.skills', 'companion.tools'].includes(name) }) + (control?.extra ?? ''),
    getProvider: () => ({ baseUrl, model }),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      assert.equal(url, baseUrl + '/chat/completions')
      if (firstQuery) {
        assert.deepEqual(body.messages.map(m => m.role), ['system', 'user'])
        assert.equal(body.messages[1].content, query)
        control?.check(body.messages[0].content)
        for (const turn of turns) assert.ok(!body.messages[0].content.includes(turn.internal || turn))
        firstQuery = false
        checked = true
      }
      calls++
      if (!live) return new Response('data: {"choices":[{"delta":{"content":"收到"}}]}\n\ndata: [DONE]\n\n')
      return fetch(url, { ...init, redirect: 'error', signal: AbortSignal.any([init.signal, AbortSignal.timeout(60000)]),
        body: JSON.stringify({ ...body, temperature: 0, seed: 42, max_tokens: 256 }) })
    },
  })
  try {
    mkdirSync(root)
    const skillsService = createSkillService({ storage: createSkillFileStorage({ directory: join(home, 'skills') }) })
    const memory = await install(runtime, { skillsService, resources: {
      paths: { memory: root, workspace: home }, spec: { PRESET: 'chonkyfish' }, getConfig: () => ({ memory: { enabled: true } }),
    } })
    runtime.track(memory.close)
    runtime.tools.register(createSkillTools(skillsService)[0])
    if (control) control.install(runtime, trace)
    else registerFiles(runtime, root, trace)
    runtime.on('tool/call', call => { if (call.name === 'fish_skill') trace.push('skill') })
    const guide = await skillsService.run({ action: 'read', skillId: 'memory', section: 'guide' })
    assert.ok(JSON.stringify(guide).includes('我的记忆'))
    const epoch = runtime.epoch
    for (const turn of [...turns, query]) {
      if (turn === query) {
        runtime.reset()
        assert.notEqual(runtime.epoch, epoch)
        assert.deepEqual(runtime.getEntries(), [])
        firstQuery = true
      }
      const result = turn.internal
        ? await runtime.deliver(runtime.sessionId, turn.internal, { source: { kind: 'internal' }, wait: true }).then(r => r.done)
        : await runtime.send(turn)
      assert.ok(result.ok, result.error)
      const last = runtime.getEntries().at(-1)
      assert.equal(last.role, 'assistant')
      phases.push({ trace: trace.splice(0), notes: notes(root), reply: last.content })
    }
    assert.ok(checked)
    await memory.close()
    const index = readdirSync(join(root, 'sessions')).map(name => readFileSync(join(root, 'sessions', name), 'utf8')).join('')
    assert.ok(index.includes(runtime.sessionId))
    for (const turn of turns) assert.ok(!index.includes(turn.internal || turn))
    if (control) control.verify()
    else if (!live) assert.ok(phases.every(p => !p.notes.length))
    return { id, calls, phases }
  } finally {
    await runtime.close()
    rmSync(home, { recursive: true, force: true })
  }
}

const batch = cases.flatMap((item, i) => {
  if (selected.length && !selected.includes(item.id)) return []
  if (!controls && !reliability) return completed.has(item.id) ? [] : [{ item }]
  const arms = reliability ? (item.mode === 'recall' ? ['auto', 'number', 'named'] : ['auto']) : ['directory', 'path', 'text']
  return arms.map((_, j) => arms[(i + j) % arms.length])
    .filter(arm => !completed.has(item.id + '/' + arm)).map(arm => ({ item, arm }))
})
for (const { item, arm } of batch) {
  const result = await run(item, arm)
  if (record) appendFileSync(output, JSON.stringify({ model, ...result }) + '\n')
  else if (live) console.log(JSON.stringify(result))
}
console.error(live ? model : '仅隔离测试', batch.length, '例完成')
