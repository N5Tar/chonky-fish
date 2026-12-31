// Strictly read-only, bounded reader and incremental tailer for documented AGY parent transcripts.
// Never follows symlinks, never searches user directories, and only returns redacted metadata.
import { closeSync, lstatSync, openSync, readSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { isUuid, parseAgyTranscriptLine, type TranscriptEntry } from '../algorithms/agy-subagents.ts'
import type { RuntimeInfo } from './rpc-types.ts'

const workLimits = DESKTOP.work
const subLimits = DESKTOP.work.agySubagents

interface ReaderState {
  offset: number
  skippingLongLine: boolean
  lineIndex: number
  pendingListCalls: number
}

export interface TranscriptPollResult {
  readonly events: TranscriptEntry[]
  readonly reset: boolean
}

export interface TranscriptReadResult {
  readonly stat: Stats
  readonly entries: TranscriptEntry[]
  readonly truncated: boolean
}

export function agyTranscriptPath(parentSessionId: unknown, runtime?: Pick<RuntimeInfo, 'env'>): string | null {
  if (!isUuid(parentSessionId)) return null
  const parent = parentSessionId.trim()
  const dataDir = runtime?.env?.ANTIGRAVITY_DATA_DIR ||
    process.env.ANTIGRAVITY_DATA_DIR ||
    join(homedir(), '.gemini', 'antigravity-cli')
  return join(dataDir, 'brain', parent, '.system_generated', 'logs', 'transcript.jsonl')
}

export function statAgyTranscript(transcriptPath: string | null | undefined): Stats | null {
  return transcriptPath ? statRegularFile(transcriptPath) : null
}

function statRegularFile(filePath: string): Stats | null {
  try {
    const stat = lstatSync(filePath)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    return stat
  } catch {
    return null
  }
}

const createReaderState = (offset = 0): ReaderState => ({ offset, skippingLongLine: false, lineIndex: 0, pendingListCalls: 0 })

function readAgyTranscriptChunks(
  filePath: string,
  size: number,
  state: ReaderState,
  entries: TranscriptEntry[],
  maxBytes = Infinity,
): boolean {
  const chunkSize = subLimits.transcriptChunkBytes
  let fd: number | undefined
  let consumed = 0
  let truncated = false
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.allocUnsafe(Math.min(size - state.offset, chunkSize))
    while (state.offset < size && consumed < maxBytes) {
      const bytesToRead = Math.min(size - state.offset, buf.length)
      const bytesRead = readSync(fd, buf, 0, bytesToRead, state.offset)
      if (bytesRead <= 0) break
      consumed += bytesRead
      const chunk = buf.subarray(0, bytesRead)
      if (state.skippingLongLine) {
        const newline = chunk.indexOf(10)
        if (newline < 0) {
          state.offset += bytesRead
          continue
        }
        state.offset += newline + 1
        state.skippingLongLine = false
        state.lineIndex++
        continue
      }
      const lastNewline = chunk.lastIndexOf(10)
      if (lastNewline < 0) {
        if (bytesRead === chunkSize) {
          // A single JSONL line exceeded the chunk size; skip until its newline so reading never stalls.
          state.offset += bytesRead
          state.skippingLongLine = true
          continue
        }
        // Final line without trailing newline is ignored so partial writes are never trusted.
        truncated = true
        break
      }
      state.offset += lastNewline + 1
      const text = chunk.subarray(0, lastNewline).toString('utf8')
      for (const line of text.split('\n')) {
        const currentIndex = state.lineIndex++
        if (!line.trim()) continue
        let entry: unknown
        try { entry = JSON.parse(line) } catch { continue }
        const parsed = parseAgyTranscriptLine(entry, currentIndex, workLimits, { pendingListCalls: state.pendingListCalls })
        if (!parsed) continue
        if (parsed.kind === 'boundary') state.pendingListCalls = 0
        else if (parsed.kind === 'planner') state.pendingListCalls = parsed.listCalls || 0
        else if (parsed.kind === 'list' && parsed.consumedListCall && state.pendingListCalls > 0) state.pendingListCalls--
        entries.push(parsed)
      }
    }
  } finally {
    if (fd != null) try { closeSync(fd) } catch {}
  }
  return truncated
}

export function createAgyTranscriptTailer(transcriptPath: string | null | undefined) {
  const initial = transcriptPath ? statRegularFile(transcriptPath) : null
  let state = createReaderState(initial ? initial.size : 0)
  let fileId = initial ? `${initial.dev}:${initial.ino}` : ''

  function poll(maxBytes = subLimits.maxBytesPerPoll): TranscriptPollResult {
    if (!transcriptPath) return { events: [], reset: false }
    const stat = statRegularFile(transcriptPath)
    if (!stat) return { events: [], reset: false }
    const nextFileId = `${stat.dev}:${stat.ino}`
    let reset = false
    if (fileId && (nextFileId !== fileId || stat.size < state.offset)) {
      state = createReaderState()
      reset = true
    }
    fileId = nextFileId
    if (stat.size <= state.offset) return { events: [], reset }
    const events: TranscriptEntry[] = []
    try { readAgyTranscriptChunks(transcriptPath, stat.size, state, events, maxBytes) }
    catch { /* file may be mid-write or inaccessible */ }
    return { events, reset }
  }

  return { poll, stat: (): Stats | null => transcriptPath ? statRegularFile(transcriptPath) : null }
}

export function readAgyTranscriptEntries(
  transcriptPath: string | null | undefined,
  maxBytes = subLimits.maxRecoveryBytes,
): TranscriptReadResult | null {
  if (!transcriptPath) return null
  const stat = statRegularFile(transcriptPath)
  if (!stat) return null
  if (stat.size > maxBytes) return { stat, entries: [], truncated: true }
  const entries: TranscriptEntry[] = []
  if (!stat.size) return { stat, entries, truncated: false }
  try {
    const truncated = readAgyTranscriptChunks(transcriptPath, stat.size, createReaderState(), entries)
    return { stat, entries, truncated }
  } catch {
    return null
  }
}
