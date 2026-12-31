/**
 * 桌面版鱼鱼的内置工具集：对齐 Pi 的工具名、参数和输出结构，
 * 让 ABS 探索证据识别（browseEvidenceKey、read/write/edit/web_search/read_image）可直接复用。
 *
 * 全权限执行：按启动用户权限直接运行，没有沙箱或交互确认，仅保留超时、输出截断与取消保护。
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, resolve } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import type { ToolExecContext, ToolTextBlock } from './tool-registry.ts'

const DEFAULT_BASH_TIMEOUT_MS = 120_000
const MAX_BASH_TIMEOUT_MS = 600_000
const DEFAULT_WEB_TIMEOUT_MS = 15_000
const MAX_BASH_CAPTURE_BYTES = 512 * 1024
const MAX_BASH_OUTPUT_CHARS = 12_000
const MAX_READ_FILE_BYTES = 2 * 1024 * 1024
const MAX_READ_OUTPUT_CHARS = 12_000
const MAX_FETCH_BYTES = 1024 * 1024
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const HTML_ENTITIES = new Map<string, string>([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
])
const HTML_ENTITY_RE = /&(?:([a-z]+)|#x([0-9a-f]+)|#(\d+));/gi
const TAG_RE = /<[^>]+>/g
const WHITESPACE_RE = /\s+/g
const RESULT_LINK_RE = /<a\b[^>]*class=["'][^"']*result__a[^"']*["']/i
const LINK_PATTERN_RE = /<a\b([^>]*class=["'][^"']*result__a[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi
const HREF_ATTR_RE = /\bhref=["']([^"']+)["']/i
const SNIPPET_RE = /<(?:a|div|span)\b[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>/i
const TITLE_TAG_RE = /<title\b[^>]*>([\s\S]*?)<\/title>/i
const STRIP_BLOCK_RE = /<(script|style|noscript|svg|head)\b[\s\S]*?<\/\1>/gi
const LINE_BREAK_TAG_RE = /<(?:br|hr)\s*\/?>/gi
const BLOCK_CLOSE_TAG_RE = /<\/(?:p|div|li|tr|h[1-6]|section|article|blockquote|pre)>/gi
const TRAILING_HSPACE_RE = /[ \t]+\n/g
const LEADING_HSPACE_RE = /\n[ \t]+/g
const MULTI_HSPACE_RE = /[ \t]{2,}/g
const MULTI_NEWLINE_RE = /\n{3,}/g
const CHALLENGE_RE = /anomaly\.js|challenge-form|cf-turnstile|cf-chl-|challenge-platform|g-recaptcha|h-captcha|hcaptcha|are you a robot|bots use duckduckgo|please complete the following challenge|verify you are human/i
const STATUS_BOT_RE = /captcha|challenge|robot|blocked/i
const NON_TEXT_TYPE_RE = /text\/|json|xml/
const HTML_LOOKALIKE_RE = /<html|<body|<title/i
const SVG_WIDTH_RE = /\bwidth=["'](\d+(?:\.\d+)?)/i
const SVG_HEIGHT_RE = /\bheight=["'](\d+(?:\.\d+)?)/i
const CRLF_RE = /\r?\n/

export interface SearchSource {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
}

export interface ImageInfo {
  readonly type: string
  readonly mimeType: string
  readonly width: number | null
  readonly height: number | null
}

interface FailureResult {
  readonly ok: false
  readonly error: string
  readonly [key: string]: unknown
}

export interface BuiltinToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: object
  readonly output: {
    render(args: unknown, value: unknown): ToolTextBlock[]
  }
  execute(args?: unknown, exec?: ToolExecContext): Promise<object>
}

export interface BuiltinToolsOptions {
  readonly workspace?: string
  readonly fetchImpl?: typeof fetch
  readonly defaultBashTimeoutMs?: number
  readonly maxBashTimeoutMs?: number
  readonly webTimeoutMs?: number
}

export interface BuiltinToolsInstallContext {
  readonly resources?: { readonly paths?: { readonly workspace?: string } }
  readonly fetchImpl?: typeof fetch
  readonly defaultBashTimeoutMs?: number
  readonly maxBashTimeoutMs?: number
  readonly webTimeoutMs?: number
}

export interface BuiltinToolsRuntime {
  readonly tools: {
    register(tool: BuiltinToolDefinition): () => void
  }
}

const textOutput = (text: string): ToolTextBlock[] => [{ type: 'text', text }]
const isHttpUrl = (url: URL): boolean => url.protocol === 'http:' || url.protocol === 'https:'
const fail = (error: string, extra: object = {}): FailureResult => ({ ok: false, ...extra, error })
const clampInt = (val: unknown, min: number, max: number, fallback: number): number =>
  typeof val === 'number' && Number.isInteger(val) && val >= min ? Math.min(max, val) : fallback
const imageInfo = (type: string, width: number | null = null, height: number | null = null, mimeType = `image/${type}`): ImageInfo =>
  ({ type, mimeType, width, height })

function asArgs(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
}

function asFailureMessage(value: unknown, fallback: string): string {
  if (value && typeof value === 'object' && 'error' in value && typeof value.error === 'string' && value.error) {
    return value.error
  }
  return fallback
}

function isOkResult(value: unknown): value is Record<string, unknown> & { readonly ok: true } {
  return Boolean(value && typeof value === 'object' && 'ok' in value && value.ok === true)
}

function defineTool<TResult extends object>({
  name,
  description,
  properties,
  required,
  fallback,
  render,
  execute,
}: {
  readonly name: string
  readonly description: string
  readonly properties: object
  readonly required: readonly string[]
  readonly fallback?: string
  render(value: TResult): string
  execute(args: Record<string, unknown>, exec: ToolExecContext): Promise<TResult | FailureResult>
}): BuiltinToolDefinition {
  return {
    name,
    description,
    parameters: { type: 'object', properties, required },
    output: {
      render: (_args, value) => textOutput(
        fallback && !isOkResult(value) ? asFailureMessage(value, fallback) : render(value as TResult),
      ),
    },
    execute: (rawArgs = {}, exec = {}) => execute(asArgs(rawArgs), exec),
  }
}

function resolveUserPath(rawPath: unknown, workspace: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return ''
  const trimmed = rawPath.trim()
  const expanded = trimmed === '~' || trimmed.startsWith('~/') ? homedir() + trimmed.slice(1) : trimmed
  return isAbsolute(expanded) ? resolve(expanded) : resolve(workspace || process.cwd(), expanded)
}

function statOrNull(path: string): Stats | null {
  try { return statSync(path) } catch { return null }
}

function resolveFileTarget(args: Record<string, unknown>, workspace: string): {
  readonly target: string
  readonly stat: Stats | null
  readonly error?: undefined
} | {
  readonly target?: undefined
  readonly stat?: undefined
  readonly error: FailureResult
} {
  const target = resolveUserPath(args.path ?? args.file_path, workspace)
  return target ? { target, stat: statOrNull(target) } : { error: fail('path 不能为空') }
}

function truncateText(value: unknown, limit: number): { readonly text: string; readonly truncated: boolean } {
  const text = String(value || '')
  if (text.length <= limit) return { text, truncated: false }
  return { text: `${text.slice(0, limit)}\n…（输出已截断，原长 ${text.length} 字符）`, truncated: true }
}

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): {
  readonly signal: AbortSignal
  isTimedOut(): boolean
  cleanup(): void
} {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('请求超时'))
  }, timeoutMs)
  timer.unref?.()
  const onAbort = (): void => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    cleanup() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    },
  }
}

function decodeHtmlEntities(input: unknown): string {
  const text = String(input || '')
  if (!text.includes('&')) return text
  return text.replace(HTML_ENTITY_RE, (match, name: string | undefined, hex: string | undefined, dec: string | undefined) => {
    if (name) return HTML_ENTITIES.get(name.toLowerCase()) ?? match
    const code = Number.parseInt(hex ?? dec ?? '', hex ? 16 : 10)
    return Number.isFinite(code) ? String.fromCodePoint(code) : ''
  })
}

function stripTags(html: unknown): string {
  const raw = String(html || '')
  const withoutTags = raw.includes('<') ? raw.replace(TAG_RE, ' ') : raw
  return decodeHtmlEntities(withoutTags).replace(WHITESPACE_RE, ' ').trim()
}

function detectAntiBotChallenge(status: number, html: unknown): boolean {
  const text = String(html || '')
  if (CHALLENGE_RE.test(text)) return true
  return (status === 403 || status === 429 || status === 503) && STATUS_BOT_RE.test(text)
}

function unwrapSearchUrl(rawHref: unknown): string {
  const decoded = decodeHtmlEntities(String(rawHref || '').trim())
  if (!decoded) return ''
  try {
    const parsed = new URL(decoded.startsWith('//') ? `https:${decoded}` : decoded, 'https://html.duckduckgo.com')
    const uddg = parsed.searchParams.get('uddg')
    if (uddg) {
      const target = new URL(uddg)
      return isHttpUrl(target) ? target.toString() : ''
    }
    if (!isHttpUrl(parsed) || (parsed.hostname.endsWith('duckduckgo.com') && parsed.pathname.startsWith('/y.js'))) return ''
    return parsed.toString()
  } catch {
    return ''
  }
}

export function parseDuckDuckGoHtml(html: unknown, limit = 5): SearchSource[] {
  const sources: SearchSource[] = []
  const seen = new Set<string>()
  const source = String(html || '')
  LINK_PATTERN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = LINK_PATTERN_RE.exec(source)) !== null) {
    const hrefMatch = match[1].match(HREF_ATTR_RE)
    const url = unwrapSearchUrl(hrefMatch?.[1] || '')
    if (!url || seen.has(url)) continue
    const title = stripTags(match[2])
    const start = match.index + match[0].length
    const lookahead = source.slice(start, start + 2500)
    const nextIdx = lookahead.search(RESULT_LINK_RE)
    const block = nextIdx >= 0 ? lookahead.slice(0, nextIdx) : lookahead
    const snippetMatch = block.match(SNIPPET_RE)
    const snippet = snippetMatch ? stripTags(snippetMatch[1]) : ''
    seen.add(url)
    sources.push({ url, ...(title ? { title } : {}), ...(snippet ? { snippet } : {}) })
    if (sources.length >= limit) break
  }
  return sources
}

function htmlToReadableText(html: unknown): { readonly title: string; readonly text: string } {
  const source = String(html || '')
  const titleMatch = source.match(TITLE_TAG_RE)
  const cleaned = source
    .replace(STRIP_BLOCK_RE, ' ')
    .replace(LINE_BREAK_TAG_RE, '\n')
    .replace(BLOCK_CLOSE_TAG_RE, '\n')
    .replace(TAG_RE, ' ')
  const text = decodeHtmlEntities(cleaned)
    .replace(TRAILING_HSPACE_RE, '\n')
    .replace(LEADING_HSPACE_RE, '\n')
    .replace(MULTI_HSPACE_RE, ' ')
    .replace(MULTI_NEWLINE_RE, '\n\n')
    .trim()
  return { title: titleMatch ? stripTags(titleMatch[1]) : '', text }
}

function parseImageInfo(buffer: Buffer): ImageInfo {
  if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return imageInfo('png', buffer.readUInt32BE(16), buffer.readUInt32BE(20))
  }
  // 'GIF87a' / 'GIF89a'
  if (buffer.length >= 10 && buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38
      && (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61) {
    return imageInfo('gif', buffer.readUInt16LE(6), buffer.readUInt16LE(8))
  }
  // 'BM'
  if (buffer.length >= 26 && buffer[0] === 0x42 && buffer[1] === 0x4d) {
    return imageInfo('bmp', buffer.readInt32LE(18), Math.abs(buffer.readInt32LE(22)))
  }
  // 'RIFF'....'WEBP'
  if (buffer.length >= 16
      && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
      && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) {
    const c0 = buffer[12], c1 = buffer[13], c2 = buffer[14], c3 = buffer[15]
    if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38) {
      if (c3 === 0x20 && buffer.length >= 30 && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
        return imageInfo('webp', buffer.readUInt16LE(26) & 0x3fff, buffer.readUInt16LE(28) & 0x3fff)
      }
      if (c3 === 0x4c && buffer.length >= 25 && buffer[20] === 0x2f) {
        const bits = buffer.readUInt32LE(21)
        return imageInfo('webp', (bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
      }
      if (c3 === 0x58 && buffer.length >= 30) {
        return imageInfo(
          'webp',
          1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)),
          1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)),
        )
      }
    }
    return imageInfo('webp')
  }
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2
    while (offset + 4 < buffer.length) {
      if (buffer[offset] !== 0xff) { offset += 1; continue }
      while (offset < buffer.length && buffer[offset] === 0xff) offset += 1
      if (offset >= buffer.length) break
      const marker = buffer[offset++]
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue
      if (offset + 2 > buffer.length) break
      const length = buffer.readUInt16BE(offset)
      if (length < 2 || offset + length > buffer.length) break
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isSof && length >= 7) {
        return imageInfo('jpeg', buffer.readUInt16BE(offset + 5), buffer.readUInt16BE(offset + 3))
      }
      offset += length
    }
    return imageInfo('jpeg')
  }
  const head = buffer.subarray(0, 512).toString('utf8').trimStart()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
    const dim = (pattern: RegExp): number | null => {
      const m = head.match(pattern)
      return m ? Number(m[1]) : null
    }
    return imageInfo('svg', dim(SVG_WIDTH_RE), dim(SVG_HEIGHT_RE), 'image/svg+xml')
  }
  return imageInfo('unknown', null, null, 'application/octet-stream')
}

type FetchPageResult =
  | { readonly ok: true; readonly url: string; readonly status: number; readonly contentType: string; readonly text: string }
  | { readonly ok: false; readonly url: string; readonly status?: number; readonly blocked?: true; readonly error: string }

async function fetchWebPage({
  fetchImpl,
  url,
  headers,
  signal,
  timeoutMs,
  maxBytes,
  checkContentType,
  labels,
}: {
  readonly fetchImpl: typeof fetch
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly timeoutMs: number
  readonly maxBytes?: number
  readonly checkContentType?: boolean
  readonly labels: { readonly blocked: string; readonly http: string; readonly timeout: string; readonly failed: string }
}): Promise<FetchPageResult> {
  const combined = combineSignal(signal, timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { 'user-agent': BROWSER_UA, ...headers },
      signal: combined.signal,
    })
    const finalUrl = response.url || url
    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase()
    if (checkContentType && contentType && !NON_TEXT_TYPE_RE.test(contentType)) {
      return { ok: false, url: finalUrl, status: response.status, error: `不支持的非文本内容类型：${contentType}` }
    }
    const raw = await response.text()
    const text = maxBytes ? raw.slice(0, maxBytes) : raw
    if (detectAntiBotChallenge(response.status, text)) {
      return { ok: false, url: finalUrl, blocked: true, error: labels.blocked }
    }
    if (!response.ok) {
      return { ok: false, url: finalUrl, status: response.status, error: `${labels.http}（HTTP ${response.status}）` }
    }
    return { ok: true, url: finalUrl, status: response.status, contentType, text }
  } catch (error: unknown) {
    const message = error && typeof error === 'object' && 'message' in error ? String(error.message || error) : String(error)
    return { ok: false, url, error: combined.isTimedOut() ? labels.timeout : `${labels.failed}：${message}` }
  } finally {
    combined.cleanup()
  }
}

interface BashResult {
  readonly ok: boolean
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly output: string
  readonly truncated?: boolean
  readonly timedOut: boolean
  readonly aborted: boolean
  readonly timeoutMs: number
  readonly workdir: string
  readonly error?: string
}

function createBashTool({ workspace, defaultTimeoutMs, maxTimeoutMs }: {
  readonly workspace: string
  readonly defaultTimeoutMs: number
  readonly maxTimeoutMs: number
}): BuiltinToolDefinition {
  return defineTool<BashResult>({
    name: 'bash',
    description: '在工作区（默认小鱼塘）直接执行 shell 命令。全权限运行，无沙箱，请谨慎修改重要文件；默认超时 120 秒，最长 600 秒。',
    properties: {
      command: { type: 'string', description: '要执行的 bash 命令' },
      workdir: { type: 'string', description: '可选工作目录，默认是小鱼塘工作区' },
      timeout: { type: 'number', description: '超时时间（秒），默认 120，上限 600' },
    },
    required: ['command'],
    render: value => {
      if (!value || typeof value !== 'object') return String(value ?? '')
      const parts: string[] = []
      if (value.output) parts.push(value.output)
      if (value.timedOut) parts.push(`命令执行超时（${Math.round(value.timeoutMs / 1000)}s）`)
      else if (value.aborted) parts.push('命令已取消')
      else if (value.error && !value.output) parts.push(value.error)
      else if (typeof value.exitCode === 'number' && value.exitCode !== 0) parts.push(`[退出码 ${value.exitCode}]`)
      return parts.join('\n') || '(无输出)'
    },
    async execute(args, exec) {
      const command = typeof args.command === 'string' ? args.command : ''
      if (!command.trim()) return fail('command 不能为空', { exitCode: 1, output: '' })
      const rawDir = [args.workdir, args.cwd].find((val): val is string => typeof val === 'string' && Boolean(val.trim())) || ''
      const cwd = rawDir ? resolveUserPath(rawDir, workspace) : resolve(workspace || process.cwd())
      if (!rawDir && !existsSync(cwd)) mkdirSync(cwd, { recursive: true })
      const stat = statOrNull(cwd)
      if (!stat) return fail(`工作目录不存在：${cwd}`, { workdir: cwd, exitCode: 1, output: '' })
      if (!stat.isDirectory()) return fail(`工作目录不是文件夹：${cwd}`, { workdir: cwd, exitCode: 1, output: '' })

      const requestedSec = Number(args.timeout)
      const timeoutMs = Number.isFinite(requestedSec) && requestedSec > 0
        ? Math.min(maxTimeoutMs, Math.max(10, Math.round(requestedSec * 1000)))
        : defaultTimeoutMs
      if (exec.signal?.aborted) {
        return { ok: false, aborted: true, timedOut: false, timeoutMs, workdir: cwd, exitCode: null, stdout: '', stderr: '', output: '' }
      }

      const isWin = process.platform === 'win32'
      const shell = isWin ? (process.env.COMSPEC || 'cmd.exe') : (existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh')
      return new Promise<BashResult>(resolveRun => {
        // Let Node quote the whole /s /c command. Quoting each argument
        // separately sends literal backslashes before embedded quotes to cmd.
        const child = spawn(command, { cwd, shell, windowsHide: true, detached: !isWin, stdio: ['ignore', 'pipe', 'pipe'] })
        const out = { chunks: [] as Buffer[], bytes: 0 }
        const err = { chunks: [] as Buffer[], bytes: 0 }
        let captureTruncated = false
        let timedOut = false
        let aborted = false
        let settled = false
        let stopping = false
        let killGrace: ReturnType<typeof setTimeout> | null = null

        const signalTree = (sig: NodeJS.Signals): void => {
          if (!isWin && child.pid) {
            try { process.kill(-child.pid, sig) } catch { /* ignore */ }
          }
          try { child.kill(sig) } catch { /* ignore */ }
        }
        const terminateTree = (): void => {
          if (stopping || settled) return
          stopping = true
          if (isWin && child.pid && process.env.SystemRoot) {
            if (child.exitCode !== null || child.signalCode !== null) return
            execFile(resolve(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
              { windowsHide: true, timeout: DESKTOP.work.terminateMs }, error => {
                if (error && !settled) child.kill()
              })
            return
          }
          signalTree('SIGTERM')
          killGrace ??= setTimeout(() => signalTree('SIGKILL'), 300)
          killGrace.unref?.()
        }

        const timer = setTimeout(() => { timedOut = true; terminateTree() }, timeoutMs)
        timer.unref?.()
        const onAbort = (): void => { aborted = true; terminateTree() }
        exec.signal?.addEventListener?.('abort', onAbort, { once: true })

        const collect = (bucket: { chunks: Buffer[]; bytes: number }, chunk: Buffer): void => {
          const remain = MAX_BASH_CAPTURE_BYTES - bucket.bytes
          if (remain <= 0) { captureTruncated = true; return }
          const slice = chunk.length > remain ? (captureTruncated = true, chunk.subarray(0, remain)) : chunk
          bucket.chunks.push(slice)
          bucket.bytes += slice.length
        }
        child.stdout?.on('data', (chunk: Buffer) => collect(out, chunk))
        child.stderr?.on('data', (chunk: Buffer) => collect(err, chunk))

        const finish = (exitCode: number | null, spawnError: Error | null): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (killGrace) clearTimeout(killGrace)
          exec.signal?.removeEventListener?.('abort', onAbort)
          const stdout = Buffer.concat(out.chunks).toString('utf8')
          const stderr = Buffer.concat(err.chunks).toString('utf8')
          const combinedRaw = [stdout, stderr].filter(Boolean).join(stdout && stderr && !stdout.endsWith('\n') ? '\n' : '')
          const truncatedResult = truncateText(combinedRaw, MAX_BASH_OUTPUT_CHARS)
          const output = captureTruncated && !truncatedResult.truncated
            ? `${truncatedResult.text}\n…（进程输出超过 512KB 上限，已截断）`
            : truncatedResult.text
          resolveRun({
            ok: !spawnError && !timedOut && !aborted && exitCode === 0,
            exitCode: spawnError ? null : exitCode,
            stdout,
            stderr,
            output,
            truncated: captureTruncated || truncatedResult.truncated,
            timedOut,
            aborted,
            timeoutMs,
            workdir: cwd,
            ...(spawnError ? { error: String(spawnError.message || spawnError) } : {}),
          })
        }

        child.once('error', error => finish(null, error))
        child.once('close', code => finish(code, null))
      })
    },
  })
}

interface ReadResult {
  readonly ok: true
  readonly path: string
  readonly totalLines: number
  readonly offset: number
  readonly limit: number
  readonly truncated: boolean
  readonly lines: { readonly number: number; readonly text: string }[]
}

function createReadTool({ workspace }: { readonly workspace: string }): BuiltinToolDefinition {
  return defineTool<ReadResult>({
    name: 'read',
    description: '读取文本文件内容，返回带行号的行片段（相对路径基于工作区）。',
    properties: {
      path: { type: 'string', description: '要读取的文件路径' },
      offset: { type: 'integer', minimum: 1, description: '起始行号（从 1 开始，默认 1）' },
      limit: { type: 'integer', minimum: 1, maximum: 2000, description: '最多读取行数，默认 200' },
    },
    required: ['path'],
    fallback: '读取失败',
    render: value => (value.lines.map(line => `${line.number}: ${line.text}`).join('\n') || '(空文件)')
      + (value.truncated ? `\n…（已截断，共 ${value.totalLines} 行）` : ''),
    async execute(args) {
      const resolved = resolveFileTarget(args, workspace)
      if (resolved.error) return resolved.error
      const { target, stat } = resolved
      if (!stat) return fail(`文件不存在：${target}`, { path: target })
      if (stat.isDirectory()) return fail(`目标是目录，不能用 read 读取：${target}`, { path: target })
      if (stat.size > MAX_READ_FILE_BYTES) return fail(`文件过大（${stat.size} 字节），请用 bash 分段查看`, { path: target })
      const raw = readFileSync(target)
      if (raw.subarray(0, 8192).includes(0)) return fail('文件包含二进制内容，不能按文本读取（图片请使用 read_image）', { path: target })
      const allLines = raw.toString('utf8').split(CRLF_RE)
      const offset = clampInt(args.offset, 1, Number.MAX_SAFE_INTEGER, 1)
      const limit = clampInt(args.limit, 1, 2000, 200)
      const startIndex = Math.min(offset - 1, allLines.length)
      const endIndex = Math.min(startIndex + limit, allLines.length)
      const lines: { readonly number: number; readonly text: string }[] = []
      let charCount = 0
      let truncated = endIndex < allLines.length
      for (let i = startIndex; i < endIndex; i += 1) {
        const line = allLines[i]
        const lineText = line.length > 2000 ? `${line.slice(0, 2000)}…` : line
        if (charCount + lineText.length > MAX_READ_OUTPUT_CHARS && lines.length > 0) { truncated = true; break }
        charCount += lineText.length + 1
        lines.push({ number: i + 1, text: lineText })
      }
      return { ok: true, path: target, totalLines: allLines.length, offset, limit, truncated, lines }
    },
  })
}

interface WriteResult {
  readonly ok: true
  readonly path: string
  readonly operation: 'create' | 'overwrite'
  readonly bytes: number
}

function createWriteTool({ workspace }: { readonly workspace: string }): BuiltinToolDefinition {
  return defineTool<WriteResult>({
    name: 'write',
    description: '写入或新建文件，自动创建缺失的父目录（相对路径基于工作区）。',
    properties: {
      path: { type: 'string', description: '目标文件路径' },
      content: { type: 'string', description: '要写入的完整内容' },
    },
    required: ['path', 'content'],
    fallback: '写入失败',
    render: value => `已写入 ${value.path}（${value.operation === 'create' ? '新建' : '覆盖'}，${value.bytes} 字节）`,
    async execute(args) {
      const resolved = resolveFileTarget(args, workspace)
      if (resolved.error) return resolved.error
      const { target, stat } = resolved
      if (typeof args.content !== 'string') return fail('content 必须是字符串', { path: target })
      if (stat?.isDirectory()) return fail(`目标是目录，不能覆盖为文件：${target}`, { path: target })
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, args.content, 'utf8')
      return { ok: true, path: target, operation: stat ? 'overwrite' : 'create', bytes: Buffer.byteLength(args.content, 'utf8') }
    },
  })
}

interface EditResult {
  readonly ok: true
  readonly path: string
  readonly replacements: number
  readonly diffs: readonly { readonly oldText: string; readonly newText: string }[]
}

function countOccurrences(source: string, needle: string): number {
  let count = 0
  let index = 0
  while ((index = source.indexOf(needle, index)) !== -1) {
    count += 1
    index += needle.length
  }
  return count
}

function createEditTool({ workspace }: { readonly workspace: string }): BuiltinToolDefinition {
  return defineTool<EditResult>({
    name: 'edit',
    description: '精确替换文本文件中的指定片段（相对路径基于工作区）。',
    properties: {
      path: { type: 'string', description: '要编辑的文件路径' },
      oldText: { type: 'string', description: '要被替换的原文本' },
      newText: { type: 'string', description: '替换后的新文本' },
      replaceAll: { type: 'boolean', description: '是否替换全部匹配项，默认 false' },
    },
    required: ['path', 'oldText', 'newText'],
    fallback: '编辑失败',
    render: value => `已修改 ${value.path}（替换 ${value.replacements} 处）`,
    async execute(args) {
      const resolved = resolveFileTarget(args, workspace)
      if (resolved.error) return resolved.error
      const { target, stat } = resolved
      const oldText = typeof args.oldText === 'string' ? args.oldText : args.old_string
      const newText = typeof args.newText === 'string' ? args.newText : args.new_string
      if (typeof oldText !== 'string' || !oldText) return fail('oldText 不能为空', { path: target })
      if (typeof newText !== 'string') return fail('newText 必须是字符串', { path: target })
      if (oldText === newText) return fail('oldText 与 newText 相同，无需修改', { path: target })
      if (!stat || stat.isDirectory()) return fail(`文件不存在或为目录：${target}`, { path: target })
      const source = readFileSync(target, 'utf8')
      const occurrences = countOccurrences(source, oldText)
      if (occurrences === 0) return fail('未在文件中找到匹配的 oldText', { path: target })
      if (occurrences > 1 && !args.replaceAll) {
        return fail(`匹配到 ${occurrences} 处，请补充上下文或传入 replaceAll: true`, { path: target })
      }
      const next = args.replaceAll ? source.replaceAll(oldText, newText) : source.replace(oldText, newText)
      writeFileSync(target, next, 'utf8')
      return { ok: true, path: target, replacements: args.replaceAll ? occurrences : 1, diffs: [{ oldText, newText }] }
    },
  })
}

type ReadImageResult = ImageInfo & {
  readonly ok: true
  readonly path: string
  readonly bytes: number
}

function createReadImageTool({ workspace }: { readonly workspace: string }): BuiltinToolDefinition {
  return defineTool<ReadImageResult>({
    name: 'read_image',
    description: '读取图片文件的基本信息（格式、尺寸、文件大小），不依赖多模态图片输入。',
    properties: { path: { type: 'string', description: '图片文件路径（相对路径基于工作区）' } },
    required: ['path'],
    fallback: '读取图片失败',
    render: value => `图片 ${value.path}：类型 ${value.type}（${value.mimeType}），尺寸 ${value.width && value.height ? `${value.width}x${value.height}` : '尺寸未知'}，大小 ${value.bytes} 字节`,
    async execute(args) {
      const resolved = resolveFileTarget(args, workspace)
      if (resolved.error) return resolved.error
      const { target, stat } = resolved
      if (!stat) return fail(`图片不存在：${target}`, { path: target })
      if (stat.isDirectory()) return fail(`目标是目录：${target}`, { path: target })
      if (stat.size === 0) return fail(`图片文件为空：${target}`, { path: target })
      const info = parseImageInfo(readFileSync(target))
      return { ok: true, path: target, bytes: stat.size, ...info }
    },
  })
}

interface WebSearchResult {
  readonly ok: true
  readonly query: string
  readonly sources: readonly SearchSource[]
  readonly truncated: false
}

function createWebSearchTool({ fetchImpl = fetch, timeoutMs = DEFAULT_WEB_TIMEOUT_MS }: {
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}): BuiltinToolDefinition {
  return defineTool<WebSearchResult>({
    name: 'web_search',
    description: '通过公开网页搜索结果页检索资料（无需 API Key），返回标题、URL 与摘要。',
    properties: {
      query: { type: 'string', description: '搜索关键词' },
      limit: { type: 'integer', minimum: 1, maximum: 10, description: '最多返回结果数，默认 5' },
    },
    required: ['query'],
    fallback: '搜索失败',
    render: value => value.sources.length
      ? value.sources.map((item, idx) => `[${idx + 1}] ${item.title || item.url}\n${item.url}${item.snippet ? `\n${item.snippet}` : ''}`).join('\n\n')
      : '未找到相关搜索结果。',
    async execute(args, exec) {
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (!query) return fail('query 不能为空', { sources: [], truncated: false })
      const limit = clampInt(args.limit, 1, 10, 5)
      const res = await fetchWebPage({
        fetchImpl,
        url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
        headers: { accept: 'text/html,application/xhtml+xml', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
        signal: exec.signal,
        timeoutMs,
        labels: {
          blocked: '搜索被目标站点人机验证或反爬拦截，已停止搜索（不绕过验证）',
          http: '搜索请求失败',
          timeout: '搜索请求超时',
          failed: '搜索失败',
        },
      })
      if (!res.ok) return fail(res.error, { query, ...(res.blocked ? { blocked: true } : {}), sources: [], truncated: false })
      return { ok: true, query, sources: parseDuckDuckGoHtml(res.text, limit), truncated: false }
    },
  })
}

interface WebFetchResult {
  readonly ok: true
  readonly url: string
  readonly status: number
  readonly contentType: string
  readonly title: string
  readonly content: string
  readonly truncated: boolean
}

function createWebFetchTool({ fetchImpl = fetch, timeoutMs = DEFAULT_WEB_TIMEOUT_MS }: {
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}): BuiltinToolDefinition {
  return defineTool<WebFetchResult>({
    name: 'web_fetch',
    description: '抓取指定 http/https 网页的正文文本。',
    properties: {
      url: { type: 'string', description: '要读取的网页 URL（仅支持 http/https）' },
      maxChars: { type: 'integer', minimum: 200, maximum: 16000, description: '最大返回字符数，默认 8000' },
    },
    required: ['url'],
    fallback: '网页读取失败',
    render: value => [[value.title, value.url].filter(Boolean).join('\n'), value.content].filter(Boolean).join('\n\n'),
    async execute(args, exec) {
      let parsed: URL
      try { parsed = new URL(String(args.url || '').trim()) } catch { return fail('无效的 URL') }
      if (!isHttpUrl(parsed)) return fail('仅支持 http/https 协议')
      const maxChars = clampInt(args.maxChars, 200, 16000, 8000)
      const res = await fetchWebPage({
        fetchImpl,
        url: parsed.toString(),
        headers: { accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9' },
        signal: exec.signal,
        timeoutMs,
        maxBytes: MAX_FETCH_BYTES,
        checkContentType: true,
        labels: {
          blocked: '目标网页触发了人机验证或反爬拦截，已停止读取（不绕过验证）',
          http: '网页请求失败',
          timeout: '网页读取超时',
          failed: '网页读取失败',
        },
      })
      if (!res.ok) return res
      let title = ''
      let plainText = res.text
      if (res.contentType.includes('html') || (!res.contentType && HTML_LOOKALIKE_RE.test(res.text.slice(0, 1024)))) {
        ;({ title, text: plainText } = htmlToReadableText(res.text))
      } else if (res.contentType.includes('json')) {
        try { plainText = JSON.stringify(JSON.parse(res.text), null, 2) } catch { /* keep raw */ }
      }
      const clipped = truncateText(plainText, maxChars)
      return { ok: true, url: res.url, status: res.status, contentType: res.contentType, title, content: clipped.text, truncated: clipped.truncated }
    },
  })
}

export function createBuiltinTools({
  workspace = process.cwd(),
  fetchImpl = fetch,
  defaultBashTimeoutMs = DEFAULT_BASH_TIMEOUT_MS,
  maxBashTimeoutMs = MAX_BASH_TIMEOUT_MS,
  webTimeoutMs = DEFAULT_WEB_TIMEOUT_MS,
}: BuiltinToolsOptions = {}): BuiltinToolDefinition[] {
  return [
    createBashTool({ workspace, defaultTimeoutMs: defaultBashTimeoutMs, maxTimeoutMs: maxBashTimeoutMs }),
    createReadTool({ workspace }),
    createWriteTool({ workspace }),
    createEditTool({ workspace }),
    createReadImageTool({ workspace }),
    createWebSearchTool({ fetchImpl, timeoutMs: webTimeoutMs }),
    createWebFetchTool({ fetchImpl, timeoutMs: webTimeoutMs }),
  ]
}

export function install(runtime: BuiltinToolsRuntime, context: BuiltinToolsInstallContext = {}): {
  readonly tools: string[]
  close(): void
} {
  const allTools = createBuiltinTools({
    workspace: context.resources?.paths?.workspace || process.cwd(),
    fetchImpl: context.fetchImpl || fetch,
    defaultBashTimeoutMs: context.defaultBashTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS,
    maxBashTimeoutMs: context.maxBashTimeoutMs ?? MAX_BASH_TIMEOUT_MS,
    webTimeoutMs: context.webTimeoutMs ?? DEFAULT_WEB_TIMEOUT_MS,
  })
  const disposers = allTools.map(tool => runtime.tools.register(tool))
  return {
    tools: allTools.map(tool => tool.name),
    close() {
      for (const dispose of disposers.splice(0).reverse()) {
        try { dispose() } catch { /* ignore */ }
      }
    },
  }
}
