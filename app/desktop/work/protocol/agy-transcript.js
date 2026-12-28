// Strictly read-only, bounded reader and incremental tailer for documented AGY parent transcripts.
// Never follows symlinks, never searches user directories, and only returns redacted metadata.
import { closeSync, lstatSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { isUuid, parseAgyTranscriptLine } from '../algorithms/agy-subagents.js'

const workLimits = DESKTOP.work
const subLimits = DESKTOP.work.agySubagents

export function agyTranscriptPath(parentSessionId, runtime) {
  if (!isUuid(parentSessionId)) return null
  const parent = parentSessionId.trim()
  const dataDir = runtime?.env?.ANTIGRAVITY_DATA_DIR ||
    process.env.ANTIGRAVITY_DATA_DIR ||
    join(homedir(), '.gemini', 'antigravity-cli')
  return join(dataDir, 'brain', parent, '.system_generated', 'logs', 'transcript.jsonl')
}

export function statAgyTranscript(transcriptPath) {
  return transcriptPath ? statRegularFile(transcriptPath) : null
}

function statRegularFile(filePath) {
  try {
    const stat = lstatSync(filePath)
    if (!stat.isFile() || stat.isSymbolicLink()) return null
    return stat
  } catch {
    return null
  }
}

export function createAgyTranscriptTailer(transcriptPath) {
  let offset = 0, skippingLongLine = false, lineIndex = 0, pendingListCalls = 0
  let fileId = ''
  const initial = transcriptPath && statRegularFile(transcriptPath)
  if (initial) {
    offset = initial.size
    fileId = `${initial.dev}:${initial.ino}`
  }

  function poll(maxBytes = subLimits.maxBytesPerPoll) {
    if (!transcriptPath) return { events: [], reset: false }
    const stat = statRegularFile(transcriptPath)
    if (!stat) return { events: [], reset: false }
    const nextFileId = `${stat.dev}:${stat.ino}`
    let reset = false
    if (fileId && (nextFileId !== fileId || stat.size < offset)) {
      offset = 0
      skippingLongLine = false
      lineIndex = 0
      pendingListCalls = 0
      reset = true
    } else if (!fileId) {
      reset = false
    }
    fileId = nextFileId
    if (stat.size <= offset) return { events: [], reset }

    const chunkSize = subLimits.transcriptChunkBytes
    const events = []
    let fd, consumed = 0
    try {
      fd = openSync(transcriptPath, 'r')
      const buf = Buffer.allocUnsafe(Math.min(stat.size - offset, chunkSize))
      while (offset < stat.size && consumed < maxBytes) {
        const bytesToRead = Math.min(stat.size - offset, buf.length)
        const bytesRead = readSync(fd, buf, 0, bytesToRead, offset)
        if (bytesRead <= 0) break
        consumed += bytesRead
        const chunk = buf.subarray(0, bytesRead)
        if (skippingLongLine) {
          const newline = chunk.indexOf(10)
          if (newline < 0) {
            offset += bytesRead
            continue
          }
          offset += newline + 1
          skippingLongLine = false
          lineIndex++
          continue
        }
        const lastNewline = chunk.lastIndexOf(10)
        if (lastNewline < 0) {
          if (bytesRead === chunkSize) {
            // A single JSONL line exceeded the chunk size; skip until its newline so tailing never stalls.
            offset += bytesRead
            skippingLongLine = true
            continue
          }
          break
        }
        offset += lastNewline + 1
        const text = chunk.subarray(0, lastNewline).toString('utf8')
        for (const line of text.split('\n')) {
          const currentIndex = lineIndex++
          if (!line.trim()) continue
          let entry
          try { entry = JSON.parse(line) } catch { continue }
          const parsed = parseAgyTranscriptLine(entry, currentIndex, workLimits, { pendingListCalls })
          if (!parsed) continue
          if (parsed.kind === 'boundary') pendingListCalls = 0
          else if (parsed.kind === 'planner') pendingListCalls = parsed.listCalls || 0
          else if (parsed.kind === 'list' && parsed.consumedListCall && pendingListCalls > 0) pendingListCalls--
          events.push(parsed)
        }
      }
    } catch { /* file may be mid-write or inaccessible */ }
    finally { if (fd != null) try { closeSync(fd) } catch {} }
    return { events, reset }
  }

  return { poll, stat: () => transcriptPath ? statRegularFile(transcriptPath) : null }
}

export function readAgyTranscriptEntries(transcriptPath, maxBytes = subLimits.maxRecoveryBytes) {
  if (!transcriptPath) return null
  const stat = statRegularFile(transcriptPath)
  if (!stat) return null
  if (stat.size > maxBytes) return { stat, entries: [], truncated: true }
  const chunkSize = subLimits.transcriptChunkBytes
  const entries = []
  let fd, offset = 0, skippingLongLine = false, lineIndex = 0, pendingListCalls = 0, truncated = false
  try {
    fd = openSync(transcriptPath, 'r')
    const buf = Buffer.allocUnsafe(Math.min(stat.size || 1, chunkSize))
    while (offset < stat.size) {
      const bytesToRead = Math.min(stat.size - offset, buf.length)
      const bytesRead = readSync(fd, buf, 0, bytesToRead, offset)
      if (bytesRead <= 0) break
      const chunk = buf.subarray(0, bytesRead)
      if (skippingLongLine) {
        const newline = chunk.indexOf(10)
        if (newline < 0) {
          offset += bytesRead
          continue
        }
        offset += newline + 1
        skippingLongLine = false
        lineIndex++
        continue
      }
      const lastNewline = chunk.lastIndexOf(10)
      if (lastNewline < 0) {
        if (bytesRead === chunkSize) {
          offset += bytesRead
          skippingLongLine = true
          continue
        }
        // Final line without trailing newline is ignored so partial writes are never trusted.
        truncated = true
        break
      }
      offset += lastNewline + 1
      const text = chunk.subarray(0, lastNewline).toString('utf8')
      for (const line of text.split('\n')) {
        const currentIndex = lineIndex++
        if (!line.trim()) continue
        let entry
        try { entry = JSON.parse(line) } catch { continue }
        const parsed = parseAgyTranscriptLine(entry, currentIndex, workLimits, { pendingListCalls })
        if (!parsed) continue
        if (parsed.kind === 'boundary') pendingListCalls = 0
        else if (parsed.kind === 'planner') pendingListCalls = parsed.listCalls || 0
        else if (parsed.kind === 'list' && parsed.consumedListCall && pendingListCalls > 0) pendingListCalls--
        entries.push(parsed)
      }
    }
  } catch {
    return null
  } finally {
    if (fd != null) try { closeSync(fd) } catch {}
  }
  return { stat, entries, truncated }
}
