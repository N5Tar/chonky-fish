import { readFile } from 'node:fs/promises'
import { createSpeakerInference } from '../../shared/voice/speaker-inference.ts'
import type { SpeakerInference } from '../../shared/voice/speaker-inference.ts'
import { SPEAKER_MODEL } from '../../shared/audio/speaker/model.ts'
import { pcm16leToFloat32 } from './algorithms/speaker-session.ts'
import { SpeakerSession } from './speaker-session.ts'

const MAX_JSON_LINE_BYTES = 700_000
const MAX_TEMPLATE_BYTES = 16_384
let session: SpeakerSession | null = null
let lastId = 0

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isEndSilenceMs(value: unknown): value is 800 | 1200 | 1800 {
  return value === 800 || value === 1200 || value === 1800
}

async function closeSession(): Promise<void> {
  const closing = session
  session = null
  if (closing) await closing.close()
}

function response(id: number, value: object): void {
  process.stdout.write(`${JSON.stringify({ id, ...value })}\n`)
}

function decodePcm(value: unknown, maximumBytes: number): Float32Array {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(maximumBytes * 4 / 3) + 4) {
    throw new Error('pcm')
  }
  const bytes = Buffer.from(value, 'base64')
  try {
    if (bytes.length === 0 || bytes.length > maximumBytes || bytes.toString('base64') !== value) throw new Error('pcm')
    const samples = pcm16leToFloat32(bytes)
    if (!samples) throw new Error('pcm')
    return samples
  } finally { bytes.fill(0) }
}

async function handle(value: unknown): Promise<void> {
  if (!isRecord(value)) return
  const item = value
  const id = item.id
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return
  if (id <= lastId) { response(id, { status: 'error' }); return }
  lastId = id
  try {
    if (item.op === 'init') {
      const mode = item.mode
      if (session || (mode !== 'enroll' && mode !== 'verify')) throw new Error('init')
      let template: string | undefined
      let endSilenceMs: 800 | 1200 | 1800 | undefined
      if (mode === 'verify') {
        const requestedTemplate = item.template
        const requestedEndSilenceMs = item.endSilenceMs
        if (typeof requestedTemplate !== 'string' || Buffer.byteLength(requestedTemplate) > MAX_TEMPLATE_BYTES
          || !isEndSilenceMs(requestedEndSilenceMs)) throw new Error('init')
        template = requestedTemplate
        endSilenceMs = requestedEndSilenceMs
      }
      const modelBytes = await readFile(new URL(`../../shared/audio/speaker/${SPEAKER_MODEL.fileName}`, import.meta.url))
      let inference: SpeakerInference
      try {
        inference = await createSpeakerInference(new Uint8Array(modelBytes.buffer, modelBytes.byteOffset, modelBytes.byteLength))
      } finally { modelBytes.fill(0) }
      session = new SpeakerSession(inference)
      if (mode === 'enroll') response(id, session.initialize({ mode }))
      else {
        if (template === undefined || endSilenceMs === undefined) throw new Error('init')
        response(id, session.initialize({ mode, template, endSilenceMs }))
      }
      return
    }
    if (!session) throw new Error('session')
    if (item.op === 'enroll') {
      const position = item.position
      if (typeof position !== 'number') throw new Error('enroll')
      const pcm = decodePcm(item.pcm, 16_000 * 8 * 2)
      response(id, await session.enroll(position, pcm))
      return
    }
    if (item.op === 'chunk') {
      const pcm = decodePcm(item.pcm, 16_000 / 2 * 2)
      response(id, await session.chunk(pcm))
      return
    }
    throw new Error('operation')
  } catch {
    response(id, { status: 'error' })
    await closeSession().catch(() => {})
  }
}

function oversizedRequestId(prefix: string): number | null {
  const match = /"id"\s*:\s*(\d{1,16})/.exec(prefix)
  if (!match) return null
  const id = Number(match[1])
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

let pending = Buffer.alloc(0)
let oversized = false
let oversizedPrefix = ''
for await (const raw of process.stdin) {
  const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  let start = 0
  while (start < chunk.length) {
    const newline = chunk.indexOf(10, start)
    const end = newline < 0 ? chunk.length : newline
    const part = chunk.subarray(start, end)
    if (oversized) {
      if (oversizedPrefix.length < 1_024) oversizedPrefix += part.subarray(0, 1_024 - oversizedPrefix.length).toString('utf8')
    } else if (pending.length + part.length > MAX_JSON_LINE_BYTES) {
      oversized = true
      oversizedPrefix = Buffer.concat([pending, part]).subarray(0, 1_024).toString('utf8')
      pending = Buffer.alloc(0)
    } else {
      pending = pending.length ? Buffer.concat([pending, part]) : Buffer.from(part)
    }
    if (newline >= 0) {
      if (oversized) {
        const id = oversizedRequestId(oversizedPrefix)
        if (id !== null) {
          if (id > lastId) lastId = id
          response(id, { status: 'error' })
        }
      } else {
        let value: unknown
        try { value = JSON.parse(pending.toString('utf8')) } catch { value = null }
        await handle(value)
      }
      pending.fill(0)
      pending = Buffer.alloc(0)
      oversized = false
      oversizedPrefix = ''
    }
    start = newline < 0 ? chunk.length : newline + 1
  }
}
await closeSession().catch(() => {})
