// 默认用标注构造理想输出，只验证提取契约。--live <model> 才发出串行的真实请求。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { DESKTOP, EPISODES } from '../../../../core/contracts/spec.js'
import { workExtractionPrompt } from '../../../../core/modules/memory/episode-tools.js'
import { workExtractionSkill } from '../../../shared/resources/episodes.js'
import { extractEpisodes } from '../../modules/episode-memory.js'
import { generateCodexText } from '../../work/branch-name.js'
import { cleanGeneration } from '../../work/algorithms/text-generation.js'
import cases from './cases.mjs'

const live = process.argv[2] === '--live'
const model = process.argv[3]
assert.ok(process.argv.length === 2 || (live && model && process.argv.length === 4), 'Expected [--live <model>]')
const prompt = workExtractionPrompt(workExtractionSkill())
const responseRetries = DESKTOP.work.memories.responseRetries
const output = new URL('../../../../.ai/episodic-026/', import.meta.url)
const digest = createHash('sha256').update(JSON.stringify([model, cases, prompt, responseRetries,
  readFileSync(import.meta.filename, 'utf8')])).digest('hex').slice(0, 16)
const file = new URL(digest + '.jsonl', output)
const rows = []
if (live) {
  mkdirSync(output, { recursive: true })
  if (existsSync(file)) rows.push(...readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(s => JSON.parse(s)))
  console.log('Model', model, 'file', file.href, 'cached', rows.length)
}

function reference({ gold, lines, dates }) {
  return gold.map(([line, body, basis], i) => ({
    line, topic: '样本', action: '核对', body, date: dates?.[i] ?? null,
    ...(basis === 'result' ? { kind: basis } : basis ? { confirmationLine: basis, confirmation: lines[basis - 1] } : {}),
  }))
}

// Mark differences for review. Equivalent quotations and misleading context still need a reader.
function compare(expected, facts) {
  const extra = [...facts]
  const missing = []
  for (const event of expected) {
    const i = extra.findIndex(f => f.sourceId === event.line && f.sourceRole === (event.line % 2 ? 'user' : 'assistant')
      && f.body.includes(event.body)
      && f.kind === event.kind && f.confirmationLine === event.confirmationLine && f.date === event.date)
    if (i < 0) missing.push(event.body)
    else extra.splice(i, 1)
  }
  return { missing, extra: extra.map(f => f.body) }
}

assert.equal(new Set(cases.map(s => s.id)).size, cases.length)
for (const sample of cases) {
  const { id, lines, dates, gold } = sample
  assert.ok(lines.join('').length <= EPISODES.batchChars)
  if (dates) assert.equal(dates.length, gold.length)
  const expected = reference(sample)
  const messages = lines.map((text, i) => ({
    role: i % 2 ? 'assistant' : 'user', text, at: new Date(2026, 11, 27, 12).getTime(), sourceId: i + 1,
  }))
  let row = rows.find(r => r.id === id)
  if (!row) {
    const calls = []
    let raw
    const facts = await extractEpisodes(messages, { signal: new AbortController().signal, responseRetries },
      async (instructions, input) => {
        assert.ok(instructions.startsWith(prompt))
        assert.deepEqual(JSON.parse(input).messages.map(m => m.text), lines)
        if (!live) {
          raw = JSON.stringify({ events: expected })
          return raw
        }
        const request = instructions + '\n' + input
        const start = performance.now()
        const text = await generateCodexText({ model, prompt: request, memory: true, throwOnError: true, timeoutMs: EPISODES.extractionTimeoutMs })
        raw = cleanGeneration('memory', text, EPISODES.maxBytes)
        assert.ok(raw)
        calls.push({ ms: Math.round(performance.now() - start), inputChars: request.length, outputChars: raw.length })
        return raw
      })
    // Production stores the confirmation text. Only the test distinguishes identical replies by line.
    if (facts.some(f => f.confirmation)) {
      const { events } = JSON.parse(raw.trim().replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, ''))
      for (const fact of facts.filter(f => f.confirmation)) {
        fact.confirmationLine = events.find(e => e?.line === fact.sourceId && e.body === fact.body &&
          e.confirmation === fact.confirmation)?.confirmationLine
      }
    }
    row = { model, id, calls, facts }
    if (live) appendFileSync(file, JSON.stringify(row) + '\n')
    rows.push(row)
  }
  const diff = compare(expected, row.facts)
  if (!live) assert.deepEqual(diff, { missing: [], extra: [] }, id)
  else if (diff.missing.length || diff.extra.length) console.log('Review', id, diff)
}
const calls = rows.flatMap(r => r.calls)
console.log(live ? 'Live' : 'Fixture check', { conversations: rows.length, targets: cases.flatMap(c => c.gold).length,
  outputs: rows.flatMap(r => r.facts).length, calls: calls.length, ms: calls.reduce((n, c) => n + c.ms, 0) })
