import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { syntheticSignal } from '../../shared/audio/speaker/tests/synthetic-signal.mjs'
import { float32ToPcm16le } from '../speaker/algorithms/speaker-session.ts'

const worker = fileURLToPath(new URL('../speaker/speaker-worker.ts', import.meta.url))
function exchange(init, requests) {
  const messages = [{ op: 'init', ...init }, ...requests]
  const input = messages.map((body, index) => JSON.stringify({ id: index + 1, ...body })).join('\n') + '\n'
  const start = performance.now()
  const child = spawnSync(process.execPath, [worker], { input, encoding: 'utf8', timeout: 45000, maxBuffer: 4 * 1024 * 1024 })
  assert.equal(child.status, 0, 'speaker worker failed or timed out')
  const replies = child.stdout.trimEnd().split('\n').map(line => JSON.parse(line))
  assert.equal(replies.length, messages.length)
  replies.forEach((reply, i) => assert.equal(reply.id, i + 1))
  assert.equal(replies.shift().status, 'ready')
  console.log(init.mode, Math.round(performance.now() - start), 'ms including process startup and model loading')
  return replies
}

// Identical synthetic inputs check transport and model wiring only.
const pcm = Buffer.from(float32ToPcm16le(syntheticSignal(5)))
const enrolled = exchange({ mode: 'enroll' }, [1, 2, 3].map(position =>
  ({ op: 'enroll', position, pcm: pcm.toString('base64') })))
assert.deepEqual(enrolled.map(r => r.status), ['next', 'next', 'enrolled'])
for (const copies of [1, 7]) {
  const source = Buffer.concat(Array(copies).fill(pcm))
  const stream = Buffer.concat([source, Buffer.alloc(800 * 32)])
  const chunks = []
  for (let i = 0; i < stream.length; i += 3200) {
    chunks.push({ op: 'chunk', pcm: stream.subarray(i, i + 3200).toString('base64') })
  }
  const verified = exchange({ mode: 'verify', template: enrolled[2].template, endSilenceMs: 800 }, chunks)
  const final = verified.pop()
  assert.ok(verified.every(r => r.status === 'part' || (r.status === 'listening' && !('pcm' in r))))
  assert.equal(final.status, 'match')
  const parts = verified.filter(r => r.status === 'part')
  assert.equal(parts.length > 0, copies > 1)
  const output = Buffer.concat([...parts, final].map(r => Buffer.from(r.pcm, 'base64')))
  assert.ok(output.equals(source))
  console.log('speaker worker passed, %d PCM16 samples preserved', source.length / 2)
}
