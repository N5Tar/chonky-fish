import { createHash } from 'node:crypto'
import { crc32 as zlibCrc32, inflateRawSync } from 'node:zlib'
import { LIMITS } from '../../../../core/contracts/spec.ts'
import { migrationFail } from '../../../../core/modules/migration/policy.ts'

export interface ReadZipOptions {
  maxArchiveBytes?: number
  maxExpandedBytes?: number
  maxEntries?: number
  maxRatio?: number
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })
const DRIVE_PREFIX_RE = /^[A-Za-z]:/

export function crc32(buffer: Buffer | Uint8Array): number {
  return zlibCrc32(buffer) >>> 0
}

export const sha256 = (buffer: Buffer | Uint8Array): string => createHash('sha256').update(buffer).digest('hex')

const u16 = (b: Buffer, n: number): number => b.readUInt16LE(n)
const u32 = (b: Buffer, n: number): number => b.readUInt32LE(n)

// ZIP writer deliberately emits uncompressed entries. This keeps the implementation
// dependency-free and avoids decompression bombs on files produced by this plugin.
export function createZip(entries: readonly (readonly [string, Buffer | Uint8Array | string])[]): Buffer {
  const count = entries.length
  if (count > 0xffff) migrationFail('LIMIT_EXCEEDED')
  const prepared: Array<{ name: string; nameLen: number; data: Buffer; crc: number; offset: number }> = new Array(count)
  let offset = 0
  let centralSize = 0
  for (let i = 0; i < count; i++) {
    const entry = entries[i]
    if (!entry) migrationFail('INVALID_DATA')
    const [name, dataValue] = entry
    const nameLen = Buffer.byteLength(name, 'utf8')
    const data = Buffer.isBuffer(dataValue) ? dataValue : Buffer.from(dataValue)
    if (!name || nameLen > 1024 || data.length > 0xffffffff) migrationFail('LIMIT_EXCEEDED')
    prepared[i] = { name, nameLen, data, crc: crc32(data), offset }
    offset += 30 + nameLen + data.length
    centralSize += 46 + nameLen
  }
  if (offset + centralSize > 0xffffffff) migrationFail('LIMIT_EXCEEDED')
  const out = Buffer.allocUnsafe(offset + centralSize + 22)
  let centralPos = offset
  for (let i = 0; i < count; i++) {
    const item = prepared[i]
    if (!item) continue
    const { name, nameLen, data, crc, offset: localOffset } = item
    out.fill(0, localOffset, localOffset + 30)
    out.writeUInt32LE(0x04034b50, localOffset)
    out.writeUInt16LE(20, localOffset + 4)
    out.writeUInt16LE(0x800, localOffset + 6)
    out.writeUInt32LE(crc, localOffset + 14)
    out.writeUInt32LE(data.length, localOffset + 18)
    out.writeUInt32LE(data.length, localOffset + 22)
    out.writeUInt16LE(nameLen, localOffset + 26)
    out.write(name, localOffset + 30, nameLen, 'utf8')
    data.copy(out, localOffset + 30 + nameLen)

    out.fill(0, centralPos, centralPos + 46)
    out.writeUInt32LE(0x02014b50, centralPos)
    out.writeUInt16LE(20, centralPos + 4)
    out.writeUInt16LE(20, centralPos + 6)
    out.writeUInt16LE(0x800, centralPos + 8)
    out.writeUInt32LE(crc, centralPos + 16)
    out.writeUInt32LE(data.length, centralPos + 20)
    out.writeUInt32LE(data.length, centralPos + 24)
    out.writeUInt16LE(nameLen, centralPos + 28)
    out.writeUInt32LE(localOffset, centralPos + 42)
    out.write(name, centralPos + 46, nameLen, 'utf8')
    centralPos += 46 + nameLen
  }
  out.fill(0, centralPos, centralPos + 22)
  out.writeUInt32LE(0x06054b50, centralPos)
  out.writeUInt16LE(count, centralPos + 8)
  out.writeUInt16LE(count, centralPos + 10)
  out.writeUInt32LE(centralSize, centralPos + 12)
  out.writeUInt32LE(offset, centralPos + 16)
  return out
}

function safePath(name: string): boolean {
  if (
    name.length === 0 ||
    name.startsWith('/') ||
    name.includes('\\') ||
    name.includes('\0') ||
    DRIVE_PREFIX_RE.test(name)
  ) {
    return false
  }
  return name.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

export function readZip(
  buffer: Buffer,
  {
    maxArchiveBytes = LIMITS.migrationArchiveBytes,
    maxExpandedBytes = LIMITS.migrationExpandedBytes,
    maxEntries = 10000,
    maxRatio = 200,
  }: ReadZipOptions = {},
): Map<string, Buffer> {
  if (!Buffer.isBuffer(buffer) || buffer.length > maxArchiveBytes || buffer.length < 22) {
    migrationFail('LIMIT_EXCEEDED')
  }
  // Because commentLength must be 0 and eocd + 22 + commentLength === buffer.length,
  // EOCD can only sit at buffer.length - 22.
  const eocd = buffer.length - 22
  if (u32(buffer, eocd) !== 0x06054b50 || u16(buffer, eocd + 4) !== 0 || u16(buffer, eocd + 6) !== 0) {
    migrationFail('INVALID_ARCHIVE')
  }
  const count = u16(buffer, eocd + 10)
  const centralSize = u32(buffer, eocd + 12)
  const centralOffset = u32(buffer, eocd + 16)
  const commentLength = u16(buffer, eocd + 20)
  if (count > maxEntries) migrationFail('LIMIT_EXCEEDED')
  if (commentLength !== 0 || count !== u16(buffer, eocd + 8) || centralOffset + centralSize !== eocd) {
    migrationFail('INVALID_ARCHIVE')
  }

  const out = new Map<string, Buffer>()
  const folded = new Set<string>()
  const localOffsets = new Set<number>()
  const ranges: Array<[number, number]> = []
  let sorted = true
  let prevEnd = 0
  let pos = centralOffset
  let expanded = 0

  for (let i = 0; i < count; i++) {
    if (pos + 46 > eocd || u32(buffer, pos) !== 0x02014b50) migrationFail('INVALID_ARCHIVE')
    const flags = u16(buffer, pos + 8)
    const method = u16(buffer, pos + 10)
    const crc = u32(buffer, pos + 16)
    const compressed = u32(buffer, pos + 20)
    const size = u32(buffer, pos + 24)
    const nameLen = u16(buffer, pos + 28)
    const extraLen = u16(buffer, pos + 30)
    const commentLen = u16(buffer, pos + 32)
    const external = u32(buffer, pos + 38)
    const localOffset = u32(buffer, pos + 42)
    const nextPos = pos + 46 + nameLen + extraLen + commentLen
    if (nextPos > eocd || (flags & 1) !== 0 || (flags & 8) !== 0 || (method !== 0 && method !== 8) || localOffsets.has(localOffset)) {
      migrationFail('INVALID_ARCHIVE')
    }
    localOffsets.add(localOffset)
    let name: string
    try {
      name = UTF8_DECODER.decode(buffer.subarray(pos + 46, pos + 46 + nameLen))
    } catch {
      migrationFail('INVALID_ARCHIVE')
    }
    const lowered = name.toLowerCase()
    if (!safePath(name) || out.has(name) || folded.has(lowered)) migrationFail('UNSAFE_PATH')
    // Reject Unix symlinks and non-regular special files.
    const host = u16(buffer, pos + 4)
    const mode = external >>> 16
    const type = mode & 0xf000
    if (host === 3 && type !== 0 && type !== 0x8000) migrationFail('UNSAFE_PATH')
    if (size > maxExpandedBytes || (compressed === 0 && size > 0) || (compressed !== 0 && size / compressed > maxRatio)) {
      migrationFail('LIMIT_EXCEEDED')
    }
    expanded += size
    if (expanded > maxExpandedBytes) migrationFail('LIMIT_EXCEEDED')
    pos = nextPos
    if (localOffset + 30 > centralOffset || u32(buffer, localOffset) !== 0x04034b50) migrationFail('INVALID_ARCHIVE')
    const localFlags = u16(buffer, localOffset + 6)
    const localMethod = u16(buffer, localOffset + 8)
    const localName = u16(buffer, localOffset + 26)
    const localExtra = u16(buffer, localOffset + 28)
    const start = localOffset + 30 + localName + localExtra
    const end = start + compressed
    if (localFlags !== flags || localMethod !== method || end > centralOffset) migrationFail('INVALID_ARCHIVE')
    let localNameText: string
    try {
      localNameText = UTF8_DECODER.decode(buffer.subarray(localOffset + 30, localOffset + 30 + localName))
    } catch {
      migrationFail('INVALID_ARCHIVE')
    }
    if (localNameText !== name) migrationFail('INVALID_ARCHIVE')
    if (localOffset < prevEnd) sorted = false
    else prevEnd = end
    ranges.push([localOffset, end])
    const payload = buffer.subarray(start, end)
    let data: Buffer
    try {
      data = method === 0 ? Buffer.from(payload) : inflateRawSync(payload, { maxOutputLength: maxExpandedBytes })
    } catch {
      migrationFail('INVALID_ARCHIVE')
    }
    if (data.length !== size || crc32(data) !== crc) migrationFail('INVALID_ARCHIVE')
    out.set(name, data)
    folded.add(lowered)
  }
  if (pos !== eocd) migrationFail('INVALID_ARCHIVE')
  if (!sorted) {
    ranges.sort((a, b) => a[0] - b[0])
    for (let i = 1; i < ranges.length; i++) {
      const prev = ranges[i - 1]
      const curr = ranges[i]
      if (prev && curr && curr[0] < prev[1]) migrationFail('INVALID_ARCHIVE')
    }
  }
  return out
}

export function parseJson(buffer: Buffer | Uint8Array): unknown {
  try {
    return JSON.parse(UTF8_DECODER.decode(buffer))
  } catch {
    migrationFail('INVALID_DATA')
  }
}
