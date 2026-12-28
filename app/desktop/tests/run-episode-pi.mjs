// Run against a real Pi CLI entry, with an isolated agent directory and local synthetic provider.
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { createPiHost } from '../pi-host.js'
import { turnMemory } from '../chat-memory.js'

const entry = resolve(process.argv[2])
const home = realpathSync(mkdtempSync(join(tmpdir(), 'fish-pi-')))
const sessionDir = join(home, 'sessions')
const requests = []
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const part of req) chunks.push(part)
  const data = JSON.parse(Buffer.concat(chunks))
  requests.push(data)
  const first = requests.length === 1 || requests.length === 3
  const delta = first ? { role: 'assistant', tool_calls: [{ id: 'lookup', index: 0, type: 'function',
    function: requests.length === 1 ? { name: 'work_memory_search', arguments: '{"query":"配色"}' }
      : { name: 'memory_write', arguments: JSON.stringify({ topic:'柠檬', action:'喜欢', place:'', date:'', person:'', body:'我喜欢柠檬' }) } }] }
    : { role: 'assistant', content: '已完成' }
  const chunk = { id: 'pi-test', model: 'test', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  writeFileSync(join(home, 'models.json'), JSON.stringify({ providers: {
    synthetic: { api: 'openai-completions', baseUrl, apiKey: 'fake-key',
      models: [{ id: 'test', name: 'test', contextWindow: 65536, maxTokens: 4000 }] },
  } }))
  const driver = createPiHost({
    command: process.execPath,
    argsPrefix: [entry, '--provider', 'synthetic', '--model', 'test', '--no-extensions', '--no-skills', '--no-context-files'],
    sessionDir,
    spawnImpl(command, args, options) {
      if (!args.includes('--no-tools')) args.push('--no-builtin-tools')
      const { SystemRoot, PATH, TEMP, TMP } = process.env
      const env = { SystemRoot, PATH, TEMP, TMP, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: home,
        PI_SKIP_VERSION_CHECK: '1', PI_OFFLINE: '1', CHONKYFISH_MEMORY_TOOLS: options.env?.CHONKYFISH_MEMORY_TOOLS || '[]' }
      const child = spawn(command, args, { ...options, windowsHide: true, env })
      child.stderr.on('data', part => process.stderr.write(part))
      return child
    },
  })
  const signal = AbortSignal.timeout(45000)
  const calls = []
  const memory = turnMemory({ signal, execute(name, args) { calls.push({ name, args }); return { ok: true, id: 'privateResult-123' } }, workSearch: query => [{ excerpt: 'privateExcerpt-' + query }] })
  const opts = { sessionId: 'episode-live-1', signal,
    memory: { ...memory, residentSummary: { text: '偏好甲', fingerprint: 'a' } } }
  const a = await driver.send('第一轮原文', opts)
  assert.deepEqual(requests[0]?.tools?.map(t => t.function.name), memory.definitions.map(t => t.function.name))
  assert.equal(a.text, '已完成')
  assert.match(JSON.stringify(requests[1].messages), /privateExcerpt-配色/)
  opts.memory.residentSummary = { text: '偏好乙', fingerprint: 'b' }
  await driver.send('记一下我喜欢柠檬', opts)
  assert.match(JSON.stringify(requests[0].messages[0]), /偏好甲/)
  assert.match(JSON.stringify(requests[2].messages[0]), /偏好甲/)
  assert.doesNotMatch(JSON.stringify(requests[2].messages[0]), /偏好乙/)
  assert.match(JSON.stringify(requests[2].messages.at(-1)), /fish_memory_update.*偏好乙.*记一下我喜欢柠檬/)
  assert.equal(calls[0]?.name, 'memory_write')
  assert.equal(calls[0]?.args.body, '我喜欢柠檬')
  assert.match(JSON.stringify(requests[3].messages), /privateResult-123/)
  assert.match(JSON.stringify(requests[2].messages), /第一轮原文/)
  assert.doesNotMatch(JSON.stringify(requests[2].messages), /privateExcerpt-/)
  await driver.send('新会话', { ...opts, sessionId: 'episode-live-2' })
  assert.doesNotMatch(JSON.stringify(requests[4].messages), /第一轮原文|偏好甲|fish_memory_update/)
  assert.match(JSON.stringify(requests[4].messages[0]), /偏好乙/)
  await driver.send('提取资料', { signal, extractionPrompt: '仅整理资料' })
  assert.equal(requests[5].tools?.length || 0, 0)
  const logs = readdirSync(sessionDir, { recursive: true }).filter(name => name.endsWith('.jsonl'))
  assert.equal(logs.length, 2)
  for (const name of logs) {
    assert.doesNotMatch(readFileSync(join(sessionDir, name), 'utf8'), /privateExcerpt-|privateResult-|提取资料/)
  }
} finally {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await rm(home, { recursive: true, force: true, maxRetries: 8 })
}
console.log('Pi CLI session reuse, reset, ephemeral work query, isolated extractor and cleanup passed')
