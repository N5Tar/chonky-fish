/**
 * Batch 9 foundation permanent property-based tests (fixed seed, zero .ai dependency).
 *
 * Historical bug / commit mapping (from history.txt & existing suites):
 * - 414bfb9 (retire DSH plugin / consolidate desktop): single platform entry, no legacy keys
 * - 5ea4c67 / f3c4cdb / 8aee957 / a8f0949 (four-zone memory & private storage):
 *   strict 32-hex owner IDs, POSIX 0o077/symlink/nlink/size/concurrent-change checks, DB sidecars
 * - d887d51 (voice settings): future voice schema preserved verbatim, unsupported downgrade rejected
 * - f618d92 / 7e2ca55 (Windows desktop home, paths, ACL & TTS):
 *   POSIX/Win32 path containment & Unicode case-folding equivalence, root precedence,
 *   private identity vs snapshot semantics, non-win32 fail-closed guards, WAV validation
 * - c15e490 / ba3bcef / 66923c8 (perception collector):
 *   wire projection, arbitrary UTF-8 chunk framing, 16 KiB boundary, monotonic seq, stale recovery,
 *   observer throw / sync stop / dispose safety, async onSample rejection
 * - 0c029ef (safe migration):
 *   maintenance snapshot isolation (clone-safe), MIGRATION_BUSY gating, read waiter release, drain
 * - 255ca0b (core/app separation):
 *   independent resource sanitization & serialized CAS config updates
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, win32 as pathWin32 } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'

import {
  DEFAULT_CONFIG, DESKTOP, EPISODES, HOME_DIR, PERSONAL_PROFILE_OVERVIEW_FILE, VERSIONS,
} from '../../../../core/contracts/spec.ts'
import { defaultDesktopHomeRoot, dshCliHomeRoots, resolveDesktopHomeRoot } from '../desktop-home.ts'
import {
  PLATFORM_NAMES, createPlatform, createPosixPlatform, createWin32Platform,
  describePlatform, perceptionTarget, platformNameFor, voiceTtsTarget,
} from '../index.ts'
import { MAX_SAMPLE_BYTES, createCollector, validateSample } from '../perception/collector.ts'
import {
  inspectPrivateDatabase, inspectPrivateDirectory, inspectPrivateFile,
  inspectPrivateFileStat, readPrivateFile, verifyPrivatePaths,
} from '../private-fs.ts'
import { createWindowsTts, inspectWave } from '../voice/windows-tts.ts'
import { requireWindowsDesktopHome } from '../windows-desktop-home.ts'
import {
  requireWindowsPrivateDatabase, requireWindowsPrivateDirectory, requireWindowsPrivateFile,
  requireWindowsPrivatePaths, sameWindowsPrivateIdentity, sameWindowsPrivateSnapshot,
  verifyWindowsExecutable, windowsCodex, windowsExecutable,
} from '../windows-work-security.ts'
import {
  companionExtractionSkill, episodePaths, residentBase, residentPaths, workExtractionSkill,
} from '../../resources/episodes.ts'
import { createResources } from '../../resources/index.ts'
import { readProfileOverview } from '../../resources/profile-overview.ts'

// Deterministic Mulberry32 PRNG — never uses Math.random().
function makeRng(seed) {
  let state = seed >>> 0
  return {
    next() {
      state = (state + 0x6d2b79f5) >>> 0
      let t = state
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
    },
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1))
    },
    pick(list) {
      return list[this.int(0, list.length - 1)]
    },
    bool(prob = 0.5) {
      return this.next() < prob
    },
  }
}

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function oraclePosixStrip(value) {
  const stripped = value.replace(/\/+$/, '')
  return stripped || (value.startsWith('/') ? '/' : '')
}
function oraclePosixIsWithin(root, target) {
  const base = oraclePosixStrip(root)
  const full = oraclePosixStrip(target)
  if (!base || !full) return false
  return full.length > base.length && full.startsWith(base === '/' ? '/' : base + '/')
}
function oraclePosixIsSame(left, right) {
  const base = oraclePosixStrip(left)
  return Boolean(base) && base === oraclePosixStrip(right)
}

function oracleWinFold(value) {
  return value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}
function oracleWinIsWithin(root, target) {
  const base = oracleWinFold(root)
  const full = oracleWinFold(target)
  if (!base || !full) return false
  return full.length > base.length && full.startsWith(base + '\\')
}
function oracleWinIsSame(left, right) {
  const base = oracleWinFold(left)
  return Boolean(base) && base === oracleWinFold(right)
}

function buildWav({ codec = 1, channels = 1, sampleRate = 16000, bits = 16, frames = 16, extraChunk = null, dataBytes = null }) {
  const actualDataBytes = dataBytes ?? frames * channels * (bits / 8)
  const extraSize = extraChunk ? 8 + extraChunk.length + (extraChunk.length & 1) : 0
  const dataPad = actualDataBytes & 1
  const total = 12 + 24 + extraSize + 8 + actualDataBytes + dataPad
  const buf = Buffer.alloc(total)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(total - 8, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(codec, 20)
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * channels * (bits / 8), 28)
  buf.writeUInt16LE(channels * (bits / 8), 32)
  buf.writeUInt16LE(bits, 34)
  let off = 36
  if (extraChunk) {
    buf.write('LIST', off, 'ascii')
    buf.writeUInt32LE(extraChunk.length, off + 4)
    extraChunk.copy(buf, off + 8)
    off += 8 + extraChunk.length + (extraChunk.length & 1)
  }
  buf.write('data', off, 'ascii')
  buf.writeUInt32LE(actualDataBytes, off + 4)
  return buf
}

function oracleClampInt(value, min, max, fallback) {
  const num = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(num)))
}

function makeFakeChild({ ignoreTerm = false } = {}) {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.signals = []
  child.closed = false
  child.kill = (signal) => {
    child.signals.push(signal)
    if (!(signal === 'SIGTERM' && ignoreTerm)) {
      setImmediate(() => {
        if (!child.closed) {
          child.closed = true
          child.emit('close', 0, signal)
        }
      })
    }
    return true
  }
  return child
}

test('B9-F1: posix & win32 path predicates match independent reference oracle (ASCII & Unicode)', () => {
  const rng = makeRng(0xB9F01D01)
  const posix = createPosixPlatform()
  const win32 = createWin32Platform()
  const posixSegs = ['', 'a', 'A', 'fish', 'fishy', 'Fish', 'sub', '..', '日记', '资料 1', 'İ', 'i\u0307', 'ß', 'Σ']
  const winDrives = ['', 'C:', 'c:', 'D:', 'd:', 'C:\\', 'c:/', '\\\\server\\share']
  const winSegs = ['', 'fish', 'FISH', 'fishy', 'Work', 'work', 'Sub Dir', '日记', 'İ', 'i\u0307', 'ß', 'Σ']

  const explicitWinPairs = [
    ['C:\\', 'C:\\a'],
    ['C:\\', 'C:\\'],
    ['C:\\fish', 'C:\\fishy\\x'],
    ['C:/work/fish/', 'c:\\WORK\\FISH\\Note.md'],
    ['i\u0307', 'İ'],
    ['i\u0307\\a', 'İ\\b'],
    ['İ\\a', 'i\u0307\\a'],
    ['C:\\İ\\sub', 'C:\\i\u0307\\sub\\file'],
    ['C:\\i\u0307\\sub', 'C:\\İ\\sub\\file'],
    ['C:\\İ', 'C:\\i\u0307'],
    ['C:\\a', 'C:\\İ'],
    ['\\', '\\a'],
    ['', 'C:\\a'],
    ['C:\\a', ''],
  ]
  for (const [a, b] of explicitWinPairs) {
    assert.equal(win32.isWithin(a, b), oracleWinIsWithin(a, b), `win32.isWithin(${JSON.stringify(a)}, ${JSON.stringify(b)})`)
    assert.equal(win32.isSamePath(a, b), oracleWinIsSame(a, b), `win32.isSamePath(${JSON.stringify(a)}, ${JSON.stringify(b)})`)
  }

  for (let i = 0; i < 600; i++) {
    const buildPosix = () => {
      const lead = rng.bool(0.85) ? '/'.repeat(rng.int(1, 3)) : ''
      const count = rng.int(0, 4)
      const parts = Array.from({ length: count }, () => rng.pick(posixSegs))
      const trail = '/'.repeat(rng.int(0, 3))
      return lead + parts.join('/') + trail
    }
    const p1 = buildPosix()
    const p2 = rng.bool(0.5) ? p1 + (rng.bool() ? '/x' : 'y') + '/'.repeat(rng.int(0, 2)) : buildPosix()
    assert.equal(posix.isWithin(p1, p2), oraclePosixIsWithin(p1, p2), `posix.isWithin ${i}: ${p1} vs ${p2}`)
    assert.equal(posix.isSamePath(p1, p2), oraclePosixIsSame(p1, p2), `posix.isSamePath ${i}: ${p1} vs ${p2}`)
    assert.equal(posix.isSamePath(p1, p1), oraclePosixIsSame(p1, p1), `posix reflexive ${i}: ${p1}`)
    assert.equal(posix.isWithin(p1, p1), false, `posix irreflexive ${i}: ${p1}`)

    const buildWin = () => {
      const drive = rng.pick(winDrives)
      const count = rng.int(0, 4)
      const sep = () => (rng.bool() ? '\\' : '/')
      const parts = Array.from({ length: count }, () => rng.pick(winSegs))
      const trail = count > 0 ? sep().repeat(rng.int(0, 3)) : ''
      return drive + parts.join(sep()) + trail
    }
    const w1 = buildWin()
    const w2 = rng.bool(0.5)
      ? w1 + (rng.bool() ? '\\file.txt' : 'y\\file.txt')
      : rng.bool(0.3) ? w1.toUpperCase().replace(/\//g, '\\') : buildWin()
    assert.equal(win32.isWithin(w1, w2), oracleWinIsWithin(w1, w2), `win32.isWithin ${i}: ${w1} vs ${w2}`)
    assert.equal(win32.isSamePath(w1, w2), oracleWinIsSame(w1, w2), `win32.isSamePath ${i}: ${w1} vs ${w2}`)
    assert.equal(win32.isWithin(w1, w1), false, `win32 irreflexive ${i}: ${w1}`)
  }
})

test('B9-F2: platform dispatch, desktop-home precedence, and CLI isolation invariants', () => {
  const rng = makeRng(0xB9F01D02)
  assert.deepEqual(PLATFORM_NAMES, ['posix', 'win32'])
  assert.equal(platformNameFor('win32'), 'win32')
  for (const os of ['darwin', 'linux', 'freebsd', 'openbsd', 'sunos', 'aix', 'android', '']) {
    assert.equal(platformNameFor(os), 'posix')
    assert.equal(createPlatform(platformNameFor(os)).name, 'posix')
  }
  assert.equal(createPlatform('win32').name, 'win32')
  for (const bad of ['plan9', 'windows', 'WIN32', 'macos', '']) {
    assert.throws(() => createPlatform(bad), TypeError)
  }
  assert.deepEqual(describePlatform(createPosixPlatform()), { name: 'posix', directorySync: true, caseInsensitivePaths: false })
  assert.deepEqual(describePlatform(createWin32Platform()), { name: 'win32', directorySync: false, caseInsensitivePaths: true })

  for (const os of ['darwin', 'linux', 'win32']) {
    for (const arch of ['arm64', 'x64', 'ia32', 's390x']) {
      const target = perceptionTarget(os, arch)
      const expectSupported = os === 'darwin' && (arch === 'arm64' || arch === 'x64')
      assert.equal(target.supported, expectSupported)
      assert.equal(target.reason === null, expectSupported)
    }
  }

  for (let i = 0; i < 120; i++) {
    const explicit = rng.pick([undefined, '', '   ', ' /tmp/explicit-' + i + ' ', 42, null])
    const envOverride = rng.pick([undefined, '', '\t\n', ' /tmp/env-' + i + ' '])
    const home = rng.pick([undefined, '', '/tmp/home-' + i])
    const dsh = rng.pick([undefined, '', '  ', '/tmp/dsh-' + i])
    const host = rng.pick(['darwin', 'linux', 'win32'])
    const localAppData = rng.pick([undefined, '', '  ', 'relative\\dir', 'C:\\Users\\Fish\\AppData\\Local'])
    const env = { HOME: home, DSH_HOME: dsh, CHONKYFISH_DESKTOP_HOME: envOverride, LOCALAPPDATA: localAppData }

    const validExplicit = typeof explicit === 'string' && explicit.trim().length > 0
    const validOverride = typeof envOverride === 'string' && envOverride.trim().length > 0
    if (validExplicit) {
      assert.equal(resolveDesktopHomeRoot({ homeRoot: explicit, env, host }), explicit.trim())
    } else if (validOverride) {
      assert.equal(resolveDesktopHomeRoot({ homeRoot: explicit, env, host }), envOverride.trim())
    } else if (host === 'win32') {
      const validLocal = typeof localAppData === 'string' && localAppData.trim().length > 0 && pathWin32.isAbsolute(localAppData.trim())
      if (validLocal) {
        const expected = pathWin32.join(localAppData.trim(), DESKTOP.windows.dataDir)
        assert.equal(defaultDesktopHomeRoot({ env, host }), expected)
        assert.equal(resolveDesktopHomeRoot({ homeRoot: explicit, env, host }), expected)
      } else {
        assert.throws(() => defaultDesktopHomeRoot({ env, host }), /Windows/)
        assert.throws(() => resolveDesktopHomeRoot({ homeRoot: explicit, env, host }), /Windows/)
      }
    } else {
      const got = defaultDesktopHomeRoot({ env, host })
      assert.ok(got.endsWith('/' + DESKTOP.productDir) || got.endsWith('\\' + DESKTOP.productDir))
      if (home) assert.equal(got, join(home, DESKTOP.productDir))
      assert.equal(resolveDesktopHomeRoot({ homeRoot: explicit, env, host }), got)
    }

    const cliRoots = dshCliHomeRoots(env)
    assert.equal(new Set(cliRoots).size, cliRoots.length)
    assert.ok(cliRoots.length >= 1 && cliRoots.length <= 2)
    if (typeof dsh === 'string' && dsh.trim()) assert.equal(cliRoots.includes(join('/tmp/dsh-' + i)), true)
  }
})

test('B9-F3: posix syncDirectory error contract always closes handle', async () => {
  const events = []
  for (const code of ['ENOTSUP', 'ENOSYS']) {
    events.length = 0
    const posix = createPosixPlatform({
      openFile: async () => ({
        async sync() { events.push('sync'); throw Object.assign(new Error(code), { code }) },
        async close() { events.push('close') },
      }),
    })
    await posix.syncDirectory('/synthetic')
    assert.deepEqual(events, ['sync', 'close'])
  }
  for (const code of ['EIO', 'EPERM', 'EACCES', 'EBADF', 'EINVAL', undefined]) {
    events.length = 0
    const posix = createPosixPlatform({
      openFile: async () => ({
        async sync() { events.push('sync'); throw Object.assign(new Error('fail'), code ? { code } : {}) },
        async close() { events.push('close') },
      }),
    })
    await assert.rejects(posix.syncDirectory('/synthetic'), err => code ? err.code === code : err instanceof Error)
    assert.deepEqual(events, ['sync', 'close'])
  }
})

test('B9-F4: private-fs enforces owner-only mode, no symlinks, nlink=1, DB sidecars, and exact read sizing', { skip: process.platform === 'win32' }, () => {
  const root = realpathSync(makeTempDir('cf-b9-priv-'))
  try {
    assert.equal(verifyPrivatePaths([root]), undefined)
    const dir = join(root, 'priv')
    inspectPrivateDirectory(dir, { create: true })
    assert.equal(statSync(dir).mode & 0o077, 0)

    // Group/world accessible directory rejected
    const openDir = join(root, 'open')
    mkdirSync(openDir, { mode: 0o755 })
    chmodSync(openDir, 0o755)
    assert.throws(() => inspectPrivateDirectory(openDir))

    // Symlink directory and file rejected
    const symDir = join(root, 'symdir')
    symlinkSync(dir, symDir)
    assert.throws(() => inspectPrivateDirectory(symDir))

    const file = join(dir, 'secret.json')
    writeFileSync(file, 'hello-utf8-🐟', { mode: 0o600 })
    chmodSync(file, 0o600)
    assert.equal(readPrivateFile(file, 2 * 1024 * 1024), 'hello-utf8-🐟')
    assert.equal(readPrivateFile(file, Buffer.byteLength('hello-utf8-🐟')), 'hello-utf8-🐟')
    assert.throws(() => readPrivateFile(file, Buffer.byteLength('hello-utf8-🐟') - 1), err => err.code === 'PRIVATE_FILE_TOO_LARGE')

    // Empty file boundary
    const empty = join(dir, 'empty')
    writeFileSync(empty, '', { mode: 0o600 })
    chmodSync(empty, 0o600)
    assert.equal(readPrivateFile(empty, 0), '')
    assert.equal(readPrivateFile(empty, 1024), '')

    const symFile = join(dir, 'symfile')
    symlinkSync(file, symFile)
    assert.throws(() => inspectPrivateFile(symFile))
    assert.throws(() => inspectPrivateFileStat(symFile))
    assert.throws(() => readPrivateFile(symFile, 1024))

    // Hard link rejected
    const hardlink = join(dir, 'hardlink')
    linkSync(file, hardlink)
    assert.throws(() => inspectPrivateFile(file))
    assert.throws(() => inspectPrivateFile(hardlink))
    rmSync(hardlink)
    assert.equal(readPrivateFile(file, 1024), 'hello-utf8-🐟')

    // Loose file permissions rejected
    chmodSync(file, 0o644)
    assert.throws(() => inspectPrivateFile(file))
    chmodSync(file, 0o600)

    // Database + sidecars check & replacement detection
    const dbFile = join(dir, 'store.sqlite')
    writeFileSync(dbFile, 'db', { mode: 0o600 })
    chmodSync(dbFile, 0o600)
    const walFile = dbFile + '-wal'
    writeFileSync(walFile, 'wal', { mode: 0o600 })
    chmodSync(walFile, 0o644)
    assert.throws(() => inspectPrivateDatabase(dbFile))
    chmodSync(walFile, 0o600)
    const verify = inspectPrivateDatabase(dbFile)
    verify()
    rmSync(dbFile)
    writeFileSync(dbFile, 'db2', { mode: 0o600 })
    chmodSync(dbFile, 0o600)
    assert.throws(() => verify())
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('B9-F5: Windows security & home guards fail closed on non-win32 without leaking paths or spawning', { skip: process.platform === 'win32' }, () => {
  assert.throws(() => requireWindowsDesktopHome({ CHONKYFISH_DESKTOP_HOME: 'C:\\secret\\path' }), err => !err.message.includes('secret'))
  assert.throws(() => requireWindowsPrivateDirectory('C:\\secret\\dir'))
  assert.throws(() => requireWindowsPrivatePaths(['C:\\secret\\a']))
  assert.throws(() => requireWindowsPrivateDatabase('C:\\secret\\a.db', []))
  assert.throws(() => requireWindowsPrivateFile('C:\\secret\\a'))
  assert.throws(() => verifyWindowsExecutable('codex', 'C:\\secret\\codex.exe'), err => !err.message.includes('secret'))
  assert.throws(() => windowsCodex('codex'))
  assert.throws(() => windowsExecutable('invalid'))

  // Identity vs snapshot semantics
  const base = { dev: 1, ino: 42, file: true, directory: false, nlink: 1, size: 100, mtimeMs: 10, ctimeMs: 20 }
  assert.equal(sameWindowsPrivateIdentity(base, { ...base, size: 999, mtimeMs: 999, ctimeMs: 999 }), true)
  assert.equal(sameWindowsPrivateSnapshot(base, { ...base, size: 999 }), false)
  assert.equal(sameWindowsPrivateSnapshot(base, { ...base, mtimeMs: 11 }), false)
  assert.equal(sameWindowsPrivateSnapshot(base, { ...base, ctimeMs: 21 }), false)
  assert.equal(sameWindowsPrivateIdentity(base, null), false)
  assert.equal(sameWindowsPrivateSnapshot(base, undefined), false)
  // Missing snapshot timestamps/size must not trivially match undefined === undefined
  const incomplete = { dev: 1, ino: 42, file: true, directory: false, nlink: 1 }
  assert.equal(sameWindowsPrivateSnapshot(incomplete, incomplete), false)
})

test('B9-F6: voiceTtsTarget stub & inspectWave fuzz against valid/corrupt WAV frames', async () => {
  const rng = makeRng(0xB9F01D06)
  const stub = voiceTtsTarget('darwin', 'arm64')
  assert.equal(stub.inspect().supported, false)
  assert.deepEqual(await stub.listVoices(), [])
  await assert.rejects(stub.synthesize({ text: 'hi' }), err => err.code === 'TTS_UNSUPPORTED')
  stub.close()

  const badTts = createWindowsTts({ executable: 'nonexistent-synthetic-helper' })
  await assert.rejects(badTts.synthesize({ text: '   ' }), err => err.code === 'TTS_INVALID_TEXT')
  await assert.rejects(badTts.synthesize({ text: 'x'.repeat(12001) }), err => err.code === 'TTS_INVALID_TEXT')
  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(badTts.synthesize({ text: 'ok', signal: aborted.signal }), err => err.code === 'TTS_CANCELLED')
  badTts.close()
  await assert.rejects(badTts.listVoices(), err => err.code === 'TTS_UNAVAILABLE')

  assert.throws(() => createWindowsTts({ executable: '' }), TypeError)

  for (let i = 0; i < 150; i++) {
    const channels = rng.pick([1, 2])
    const sampleRate = rng.pick([8000, 16000, 22050, 24000, 44100, 48000])
    const frames = rng.int(1, 2000)
    const extraChunk = rng.bool() ? Buffer.alloc(rng.int(1, 17), 0x20) : null
    const wav = buildWav({ channels, sampleRate, frames, extraChunk })
    const info = inspectWave(wav)
    assert.deepEqual(info, {
      codec: 'pcm_s16le',
      channels,
      sampleRate,
      frames,
      durationMs: Math.ceil(frames * 1000 / sampleRate),
      bytes: wav.length,
    })
  }

  for (const invalid of [
    null,
    'not-a-buffer',
    Buffer.alloc(10),
    buildWav({ codec: 3 }),
    buildWav({ channels: 3 }),
    buildWav({ sampleRate: 7999 }),
    buildWav({ sampleRate: 48001 }),
    buildWav({ bits: 8 }),
    buildWav({ dataBytes: 0 }),
    buildWav({ channels: 2, dataBytes: 3 }),
    buildWav({ sampleRate: 8000, frames: 8000 * 300 + 1 }),
  ]) {
    assert.throws(() => inspectWave(invalid))
  }
  const truncated = buildWav({ frames: 100 })
  truncated.writeUInt32LE(0xFFFFFFFF, truncated.length - 100 * 2 - 4)
  assert.throws(() => inspectWave(truncated), err => err.code === 'TTS_INVALID_WAV')
})

test('B9-F7: collector wire validation & arbitrary chunk-split state-machine properties', async () => {
  const rng = makeRng(0xB9F01D07)
  // Wire projection drops unknown native fields and fills missing accurately
  const raw = {
    schemaVersion: 1, seq: 0, observedAtMs: 100, monotonicMs: 10.5,
    extraSecret: 'must-be-dropped',
    foregroundApp: { platform: 'macos', id: 'com.example.app', name: '示例应用', pid: 999 },
    idleSeconds: null,
    sessionState: 'unknown',
    continuityBreak: false,
    missing: ['lockState'],
  }
  const projected = validateSample(raw)
  assert.equal('extraSecret' in projected, false)
  assert.equal('pid' in projected.foregroundApp, false)
  assert.deepEqual([...projected.missing].sort(), ['idleSeconds', 'lockState'])

  // Fuzz chunk boundaries including multi-byte UTF-8 and exact 16 KiB boundary
  const lines = []
  for (let seq = 0; seq < 25; seq++) {
    lines.push(JSON.stringify({
      schemaVersion: 1, seq, observedAtMs: 1000 + seq * 100, monotonicMs: seq * 100,
      foregroundApp: { platform: rng.pick(['macos', 'windows']), id: 'app.' + seq, name: '大肥鱼-' + seq },
      idleSeconds: rng.bool(0.3) ? null : seq,
      sessionState: rng.pick(['unknown', 'locked', 'unlocked']),
      continuityBreak: false,
    }) + '\n')
  }
  const payload = Buffer.from(lines.join(''), 'utf8')
  const children = []
  const received = []
  const collector = createCollector({
    binaryPath: '/synthetic/collector',
    firstSampleTimeoutMs: 5000,
    staleTimeoutMs: 5000,
    killTimeoutMs: 50,
    spawnImpl() {
      const c = makeFakeChild()
      children.push(c)
      return c
    },
    onSample: (s) => received.push(s),
    onState: () => { if (rng.bool(0.1)) throw new Error('observer fault') },
    now: () => 424242,
  })
  const started = collector.start()
  let pos = 0
  while (pos < payload.length) {
    const step = rng.int(1, 23)
    children[0].stdout.write(payload.subarray(pos, pos + step))
    pos += step
  }
  const { runId } = await started
  assert.equal(received.length, 25)
  for (let i = 0; i < 25; i++) {
    assert.equal(received[i].seq, i)
    assert.equal(received[i].runId, runId)
    assert.equal(received[i].receivedAtMs, 424242)
  }
  await collector.dispose()

  // Exact MAX_SAMPLE_BYTES (16384) succeeds; 16385 fails closed
  const baseLine = JSON.stringify({
    schemaVersion: 1, seq: 0, observedAtMs: 1, monotonicMs: 0,
    foregroundApp: { platform: 'macos', id: 'a', name: 'b' }, idleSeconds: 0, sessionState: 'unlocked',
  })
  const padExact = ' '.repeat(MAX_SAMPLE_BYTES - Buffer.byteLength(baseLine))
  const exactBuf = Buffer.from(baseLine + padExact + '\n', 'utf8')
  assert.equal(exactBuf.length, MAX_SAMPLE_BYTES + 1)
  {
    const cList = []
    const okSamples = []
    const c = createCollector({
      binaryPath: '/synthetic/collector',
      firstSampleTimeoutMs: 2000, staleTimeoutMs: 2000, killTimeoutMs: 50,
      spawnImpl() { const ch = makeFakeChild(); cList.push(ch); return ch },
      onSample: s => okSamples.push(s),
    })
    const ready = c.start()
    cList[0].stdout.write(exactBuf.subarray(0, 8000))
    cList[0].stdout.write(exactBuf.subarray(8000))
    await ready
    assert.equal(okSamples.length, 1)
    await c.dispose()
  }
  {
    const cList = []
    const c = createCollector({
      binaryPath: '/synthetic/collector',
      firstSampleTimeoutMs: 2000, staleTimeoutMs: 2000, killTimeoutMs: 50,
      spawnImpl() { const ch = makeFakeChild(); cList.push(ch); return ch },
    })
    const ready = c.start()
    cList[0].stdout.write(Buffer.concat([Buffer.from(baseLine + padExact + ' '), Buffer.from('\n')]))
    await assert.rejects(ready, /invalid sample|16 KiB/)
    assert.equal(c.getStatus().state, 'error')
    await c.dispose()
  }

  // Async/thenable onSample fails closed without unhandled rejection
  {
    const cList = []
    const c = createCollector({
      binaryPath: '/synthetic/collector',
      firstSampleTimeoutMs: 2000, staleTimeoutMs: 2000, killTimeoutMs: 50,
      spawnImpl() { const ch = makeFakeChild(); cList.push(ch); return ch },
      onSample: () => Promise.reject(new Error('async boom')),
    })
    const ready = c.start()
    cList[0].stdout.write(baseLine + '\n')
    await assert.rejects(ready)
    assert.equal(c.getStatus().state, 'error')
    await c.dispose()
  }
})

test('B9-F8: resources sanitization, CAS serialization, maintenance isolation, episodes & profile overview', async () => {
  const rng = makeRng(0xB9F01D08)
  const root = makeTempDir('cf-b9-res-')
  try {
    const res = createResources({ env: {}, homeRoot: root })
    await res.ensureLayout()

    // Fuzz updateConfig against independent clamp oracle
    for (let i = 0; i < 40; i++) {
      const rawChars = rng.pick([500, 1000, 50000, 200000, 999999, '42000', '   ', 'bad', null, Number.NaN, 12345.9])
      const rawTtl = rng.pick([0, 930000, 1800000, 3600000, 9999999, '1000000', null])
      const rawEnabled = rng.pick([true, false, 'yes', 1, null])
      const prev = res.getConfig()
      const next = await res.updateConfig({
        diary: { enabled: rawEnabled, maxContentChars: rawChars, enabledPresets: ['ignored'] },
        perception: { rawTtlMs: rawTtl },
        unknownField: { nested: i },
      })
      assert.equal(next.version, VERSIONS.config)
      assert.equal('unknownField' in next, false)
      assert.equal('enabledPresets' in next.diary, false)
      assert.equal(next.diary.enabled, typeof rawEnabled === 'boolean' ? rawEnabled : DEFAULT_CONFIG.diary.enabled)
      assert.equal(next.diary.maxContentChars, oracleClampInt(rawChars, 1000, 200000, DEFAULT_CONFIG.diary.maxContentChars))
      assert.equal(next.perception.rawTtlMs, oracleClampInt(rawTtl, 930000, 3600000, DEFAULT_CONFIG.perception.rawTtlMs))
      assert.deepEqual(next.skills, prev.skills)
    }

    // Mutating returned maintenance snapshot must not corrupt stored snapshot
    res.setMigrationMaintenance(true)
    const snap1 = res.getConfig()
    snap1.proactive.enabled = !snap1.proactive.enabled
    const snap2 = res.getConfig()
    assert.notEqual(snap1.proactive.enabled, snap2.proactive.enabled)
    assert.throws(() => res.withMigrationWrite(() => {}), err => err.code === 'MIGRATION_BUSY')
    res.setMigrationMaintenance(false)

    // Synchronous throw inside withMigrationWrite still drains waiters
    await assert.rejects(() => Promise.resolve().then(() => res.withMigrationWrite(() => { throw new Error('boom') })), /boom/)
    await res.waitForMigrationWrites()

    // Future voice schema preserved verbatim and cannot be downgraded
    const futureVoice = { version: 9, policy: { nested: [1, 2, 3] } }
    await res.updateConfig({ voice: futureVoice })
    const afterOtherEdit = await res.updateConfig({ proactive: { enabled: false } })
    assert.deepEqual(afterOtherEdit.voice, futureVoice)
    await assert.rejects(res.updateConfig({ voice: { version: 1 } }), err => err.code === 'VOICE_CONFIG_UNSUPPORTED' && err.outcome === 'not_applied')
    assert.deepEqual(res.getConfig().voice, futureVoice)

    // Episode & resident path validation
    const owner = '0123456789abcdef0123456789abcdef'
    const ep = episodePaths({ paths: { home: res.home }, work: false }, owner)
    const wp = episodePaths({ paths: { home: res.home }, work: true }, owner)
    assert.ok(Object.isFrozen(ep) && Object.isFrozen(wp))
    assert.notEqual(ep.root, wp.root)
    assert.equal(ep.base, join(res.home, EPISODES.root))
    assert.equal(wp.base, join(res.home, EPISODES.workRoot))
    assert.notEqual(residentBase({ paths: { home: res.home }, work: false }), residentBase({ paths: { home: res.home }, work: true }))
    assert.ok(Object.isFrozen(residentPaths({ paths: { home: res.home } }, owner)))
    for (const badOwner of ['', '../' + 'a'.repeat(29), 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33)]) {
      assert.throws(() => episodePaths({ paths: { home: res.home } }, badOwner))
      assert.throws(() => residentPaths({ paths: { home: res.home } }, badOwner))
    }
    assert.ok(workExtractionSkill().length > 20)
    assert.ok(companionExtractionSkill().length > 20)
    assert.equal(workExtractionSkill(), workExtractionSkill())
    assert.equal(companionExtractionSkill(), companionExtractionSkill())

    // readProfileOverview: ENOENT silent, regular file returned, directory returns ''
    const warnings = []
    const warn = (msg, err) => warnings.push({ msg, err })
    const profileDir = join(root, 'profile')
    mkdirSync(profileDir)
    assert.equal(readProfileOverview(profileDir, warn), '')
    assert.equal(warnings.length, 0)
    const overviewPath = join(profileDir, PERSONAL_PROFILE_OVERVIEW_FILE)
    writeFileSync(overviewPath, '常驻速览内容', 'utf8')
    assert.equal(readProfileOverview(profileDir, warn), '常驻速览内容')
    rmSync(overviewPath)
    mkdirSync(overviewPath)
    assert.equal(readProfileOverview(profileDir, warn), '')
    // FIFO non-blocking check on POSIX (never blocks)
    if (process.platform !== 'win32') {
      rmSync(overviewPath, { recursive: true })
      const mk = spawnSync('/usr/bin/mkfifo', [overviewPath])
      if (mk.status === 0) {
        assert.equal(readProfileOverview(profileDir, warn), '')
      }
    }
    // Verify HOME_DIR invariant
    assert.equal(res.home, join(root, HOME_DIR))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('B9-F9: no retired app/dsh imports or forbidden TS patterns in foundation modules', () => {
  const files = [
    '../desktop-home.ts', '../index.ts', '../perception/collector.ts', '../posix.ts',
    '../private-fs.ts', '../voice/windows-tts.ts', '../win32.ts', '../windows-desktop-home.ts',
    '../windows-work-security.ts', '../../resources/episodes.ts', '../../resources/index.ts',
    '../../resources/profile-overview.ts',
  ]
  for (const rel of files) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
    assert.doesNotMatch(src, /app\/dsh\//, rel)
    assert.doesNotMatch(src, /@ts-/, rel)
    assert.doesNotMatch(src, /\bReflect\./, rel)
    assert.doesNotMatch(src, /:\s*any\b|\bas\s+any\b|\bas\s+unknown\b/, rel)
    assert.doesNotMatch(src, /\buseEffect\b/, rel)
  }
})
