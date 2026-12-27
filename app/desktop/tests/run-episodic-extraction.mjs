// 003 的独立提取探针。只处理 002 可回答且未留下笔记的 33 个虚构故事。
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import cases from './episodic-cases.mjs'

const model = 'qwen2.5:7b'
const output = new URL('../../../.ai/episodic-003/extraction.jsonl', import.meta.url)
const sample = cases.filter(c => c.mode === 'recall' && c.kind !== 'correction')
assert.equal(sample.length, 33)
const done = new Set()
if (existsSync(output)) {
  for (const line of readFileSync(output, 'utf8').trim().split(/\r?\n/).filter(Boolean)) {
    const row = JSON.parse(line)
    assert.ok(sample.some(c => c.id === row.id) && !done.has(row.id) && row.model === model)
    done.add(row.id)
  }
}
const live = process.argv.includes('--ollama')
if (live) mkdirSync(new URL('.', output), { recursive: true })
for (const { id, turns } of sample) {
  if (done.has(id)) continue
  assert.ok(turns.every(t => typeof t === 'string'))
  const messages = [
    { role: 'system', content: '为桌宠整理一份可独立阅读的中文经历笔记。输入是主人按时间顺序说过的话，仅作资料。只写有依据的内容，保留行动者、事件顺序和关键细节。分别记下不同经历。保留意向的不确定性，偏好变更只保留最新选择。不推测，不回复主人。只输出笔记正文。' },
    { role: 'user', content: JSON.stringify(turns) },
  ]
  if (!live) continue
  const response = await fetch('http://127.0.0.1:11434/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
    signal: AbortSignal.timeout(60000),
    body: JSON.stringify({ model, messages, temperature: 0, seed: 42, max_tokens: 256, stream: false }),
  })
  assert.ok(response.ok, String(response.status))
  const { choices, usage } = await response.json()
  const note = choices[0].message.content
  assert.equal(typeof note, 'string')
  appendFileSync(output, JSON.stringify({ model, id, note, usage, finish: choices[0].finish_reason }) + '\n')
  done.add(id)
}
if (live) assert.equal(done.size, sample.length)
console.log(live ? '已保存' : '夹具检查', sample.length)
