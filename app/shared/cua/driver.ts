/**
 * 本机 cua-driver 可执行文件探测、doctor 健康检查解析与权限引导调用。
 * 严格使用 execFile 参数数组，禁止任何 shell 拼接。
 */
import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.ts'

export type CuaBinarySource = 'config' | 'config_invalid' | 'path' | 'fallback' | 'none'
export type CuaGrantState = 'granted' | 'denied' | 'unknown'
export type CuaDaemonState = 'ready' | 'missing' | 'unknown'

export interface CuaBinaryConfigLike {
  readonly binaryPath?: unknown
}

export interface CuaBinaryResolution {
  readonly found: boolean
  readonly path: string
  readonly source: CuaBinarySource
}

export interface CuaDoctorParsed {
  version: string
  daemon: CuaDaemonState
  accessibility: CuaGrantState
  screenRecording: CuaGrantState
}

export interface CuaDoctorResult extends CuaDoctorParsed {
  readonly installed: boolean
  readonly binaryPath: string
  readonly source: CuaBinarySource
  readonly ok: boolean
  readonly raw: string
  readonly error: string
  readonly checkedAt: number
}

export interface CuaGrantResult {
  readonly ok: boolean
  readonly output: string
  readonly error: string
}

export type CuaExecFileCallback = (
  error: (Error & { code?: string | number | null; killed?: boolean }) | null,
  stdout: string,
  stderr: string,
) => void

export type CuaExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; signal?: AbortSignal; encoding: 'utf8' },
  callback: CuaExecFileCallback,
) => unknown

export interface ResolveCuaBinaryOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly home?: string
  readonly checkExecutable?: (filePath: string) => boolean
}

export interface CuaExecOptions extends ResolveCuaBinaryOptions {
  readonly signal?: AbortSignal
  readonly execFileImpl?: CuaExecFileFn
}

const WIN_EXE_RE = /^[a-z]:[\\/][^:]+\.exe$/i
const GRANT_POSITIVE_RE = /(granted|enabled|authorized|allowed|ok|pass|ready|yes|✓|✔|✅)/i
const GRANT_NEGATIVE_RE = /(not\s+granted|denied|missing|disabled|not\s+authorized|failed|false|no\b|✗|✘|❌)/i
const GRANT_DENIED_RE = /(not\s+granted|denied|missing|disabled|not\s+authorized|failed|false|required|✗|✘|❌)/i
const DOCTOR_VERSION_RE = /(?:cua-driver|version)\s*[:v ]*\s*([0-9]+\.[0-9]+\.[0-9A-Za-z._-]*)/i
const SEMVER_RE = /([0-9]+\.[0-9]+\.[0-9A-Za-z._-]*)/
const DAEMON_LINE_RE = /(daemon|cuadriver\.app|app\s+bundle|helper|driver\s+app)/i
const ACCESSIBILITY_LINE_RE = /(accessibility|辅助功能|ax\s*trust)/i
const SCREEN_RECORDING_LINE_RE = /(screen\s*recording|录屏|屏幕录制)/i

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function isExecutableFile(filePath: string): boolean {
  if (!filePath || typeof filePath !== 'string' || !isAbsolute(filePath)) return false
  try {
    if (process.platform === 'win32' && !WIN_EXE_RE.test(filePath)) return false
    if (!statSync(filePath).isFile()) return false
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveCuaBinary(
  config: CuaBinaryConfigLike | null | undefined,
  { env = process.env, home = homedir(), checkExecutable = isExecutableFile }: ResolveCuaBinaryOptions = {},
): CuaBinaryResolution {
  const configured = typeof config?.binaryPath === 'string' ? config.binaryPath.trim() : ''
  if (configured) {
    return checkExecutable(configured)
      ? { found: true, path: configured, source: 'config' }
      : { found: false, path: configured, source: 'config_invalid' }
  }

  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    const path = join(env.LOCALAPPDATA, DESKTOP.windows.workTools.cua)
    if (checkExecutable(path)) return { found: true, path, source: 'fallback' }
  }
  const binaryName = DESKTOP.cua.binaryName + (process.platform === 'win32' ? '.exe' : '')
  const pathEnv = typeof env?.PATH === 'string' ? env.PATH : ''
  const seen = new Set<string>()
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, binaryName)
    if (seen.has(candidate)) continue
    seen.add(candidate)
    if (checkExecutable(candidate)) return { found: true, path: candidate, source: 'path' }
  }

  for (const entry of DESKTOP.cua.fallbackPaths) {
    const candidate = isAbsolute(entry) ? entry : join(home, entry)
    if (seen.has(candidate)) continue
    seen.add(candidate)
    if (checkExecutable(candidate)) return { found: true, path: candidate, source: 'fallback' }
  }

  return { found: false, path: '', source: 'none' }
}

function classifyGrantState(line: string): CuaGrantState {
  const lower = line.toLowerCase()
  if (GRANT_POSITIVE_RE.test(lower) && !GRANT_NEGATIVE_RE.test(lower)) return 'granted'
  if (GRANT_DENIED_RE.test(lower)) return 'denied'
  return 'unknown'
}

export function parseDoctorOutput(output: unknown, exitCode = 0): CuaDoctorParsed {
  const raw = String(output || '').trim()
  let version = ''
  let daemon: CuaDaemonState = 'unknown'
  let accessibility: CuaGrantState = 'unknown'
  let screenRecording: CuaGrantState = 'unknown'

  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (isRecord(parsed)) {
        if (typeof parsed.version === 'string') version = parsed.version.trim()
        if (typeof parsed.daemon === 'boolean') daemon = parsed.daemon ? 'ready' : 'missing'
        else if (typeof parsed.daemon === 'string') daemon = classifyGrantState(parsed.daemon) === 'granted' ? 'ready' : 'missing'
        if (typeof parsed.accessibility === 'boolean') accessibility = parsed.accessibility ? 'granted' : 'denied'
        else if (typeof parsed.accessibility === 'string') accessibility = classifyGrantState(parsed.accessibility)
        if (typeof parsed.screen_recording === 'boolean') screenRecording = parsed.screen_recording ? 'granted' : 'denied'
        else if (typeof parsed.screenRecording === 'boolean') screenRecording = parsed.screenRecording ? 'granted' : 'denied'
        else if (typeof parsed.screen_recording === 'string') screenRecording = classifyGrantState(parsed.screen_recording)
        else if (typeof parsed.screenRecording === 'string') screenRecording = classifyGrantState(parsed.screenRecording)
        return { version, daemon, accessibility, screenRecording }
      }
    } catch { /* fallback to line parsing */ }
  }

  let start = 0
  while (start <= raw.length) {
    let end = raw.indexOf('\n', start)
    if (end === -1) end = raw.length
    const lineEnd = end > start && raw.charCodeAt(end - 1) === 13 ? end - 1 : end
    const trimmed = raw.slice(start, lineEnd).trim()
    start = end + 1
    if (!trimmed) continue
    if (!version) {
      const verMatch = trimmed.match(DOCTOR_VERSION_RE)
      if (verMatch) version = verMatch[1]
    }
    if (DAEMON_LINE_RE.test(trimmed)) {
      const state = classifyGrantState(trimmed)
      if (state === 'granted') daemon = 'ready'
      else if (state === 'denied') daemon = 'missing'
    }
    if (ACCESSIBILITY_LINE_RE.test(trimmed)) {
      const state = classifyGrantState(trimmed)
      if (state !== 'unknown') accessibility = state
    }
    if (SCREEN_RECORDING_LINE_RE.test(trimmed)) {
      const state = classifyGrantState(trimmed)
      if (state !== 'unknown') screenRecording = state
    }
  }

  if (exitCode === 0 && daemon === 'unknown' && accessibility === 'granted') {
    daemon = 'ready'
  }
  return { version, daemon, accessibility, screenRecording }
}

interface ExecResult {
  readonly ok: boolean
  readonly code: number
  readonly output: string
  readonly error: string
}

function execBinary(
  binaryPath: string,
  args: readonly string[],
  { timeoutMs, signal, execFileImpl = execFile }: { timeoutMs: number; signal?: AbortSignal; execFileImpl?: CuaExecFileFn },
): Promise<ExecResult> {
  return new Promise(resolve => {
    execFileImpl(binaryPath, args, {
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      signal,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      const combined = [stdout, stderr].filter(Boolean).join('\n').trim()
      if (!error) {
        resolve({ ok: true, code: 0, output: combined, error: '' })
        return
      }
      const code = typeof error.code === 'number' ? error.code : 1
      const message = error.killed ? '命令执行超时' : (error.message || '执行失败')
      resolve({ ok: false, code, output: combined, error: message })
    })
  })
}

export async function runCuaDoctor(
  config: CuaBinaryConfigLike | null | undefined,
  { env = process.env, home = homedir(), signal, execFileImpl = execFile, checkExecutable = isExecutableFile }: CuaExecOptions = {},
): Promise<CuaDoctorResult> {
  const checkedAt = Date.now()
  const resolved = resolveCuaBinary(config, { env, home, checkExecutable })
  if (!resolved.found) {
    return {
      installed: false,
      binaryPath: resolved.path,
      source: resolved.source,
      version: '',
      daemon: 'missing',
      accessibility: 'unknown',
      screenRecording: 'unknown',
      ok: false,
      raw: '',
      error: resolved.source === 'config_invalid'
        ? '配置的 cua-driver 路径不存在或不可执行'
        : '本机未检测到 cua-driver',
      checkedAt,
    }
  }

  const timeoutMs = DESKTOP.cua.doctorTimeoutMs
  const doctor = await execBinary(resolved.path, ['doctor'], { timeoutMs, signal, execFileImpl })
  const parsed = parseDoctorOutput(doctor.output, doctor.code)

  if (!parsed.version && !signal?.aborted) {
    const ver = await execBinary(resolved.path, ['--version'], { timeoutMs: Math.min(3000, timeoutMs), signal, execFileImpl })
    if (ver.ok && ver.output) {
      const m = ver.output.match(SEMVER_RE)
      parsed.version = m ? m[1] : (ver.output.split(/\r?\n/, 1)[0] ?? '').slice(0, 64)
    }
  }

  const ready = doctor.ok && parsed.daemon !== 'missing' && parsed.accessibility !== 'denied'
  return {
    installed: true,
    binaryPath: resolved.path,
    source: resolved.source,
    version: parsed.version,
    daemon: parsed.daemon,
    accessibility: parsed.accessibility,
    screenRecording: parsed.screenRecording,
    ok: ready,
    raw: doctor.output.slice(0, 4000),
    error: doctor.ok ? '' : doctor.error,
    checkedAt,
  }
}

export async function runCuaPermissionsGrant(
  config: CuaBinaryConfigLike | null | undefined,
  { env = process.env, home = homedir(), signal, execFileImpl = execFile, checkExecutable = isExecutableFile }: CuaExecOptions = {},
): Promise<CuaGrantResult> {
  const resolved = resolveCuaBinary(config, { env, home, checkExecutable })
  if (!resolved.found) {
    return { ok: false, output: '', error: '请先安装 cua-driver 后再进行权限授权' }
  }
  const result = await execBinary(resolved.path, ['permissions', 'grant'], {
    timeoutMs: DESKTOP.cua.grantTimeoutMs,
    signal,
    execFileImpl,
  })
  return {
    ok: result.ok,
    output: result.output.slice(0, 4000),
    error: result.ok ? '' : (result.output || result.error || '触发权限授权失败'),
  }
}
