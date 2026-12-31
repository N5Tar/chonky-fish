/**
 * 桌面端静态 UI 资源与经典浏览器脚本（tokens.css / components.css / components.ts / sections/runtime.ts）
 * 的宿主端按需类型擦除缓存与 HTTP 分发。不依赖发布包中的 esbuild。
 */
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../../core/contracts/spec.ts'

const uiDir = resolve(dirname(fileURLToPath(import.meta.url)), '../ui')

export interface UiAssetResponse {
  writeHead(statusCode: number, headers?: Record<string, string>): unknown
  end(chunk?: string | Buffer): unknown
}

export interface ReadUiAssetOptions {
  readonly stripTypes?: boolean
  readonly sourceUrl?: string
  readonly refresh?: boolean
}

interface UiAssetEntry {
  readonly file: string
  readonly headers: Readonly<Record<string, string>>
  readonly stripTypes: boolean
  readonly sourceUrl?: string
}

interface CompiledCacheEntry {
  readonly raw: Buffer
  readonly content: Buffer
}

function createEntry(file: string, type: string, stripTypes = false, sourceUrl?: string, cacheControl?: string): UiAssetEntry {
  const headers: Record<string, string> = { 'content-type': type }
  if (cacheControl) headers['cache-control'] = cacheControl
  return { file, headers, stripTypes, sourceUrl }
}

const RUNTIME_ASSET = createEntry('sections/runtime.ts', 'text/javascript; charset=utf-8', true, DESKTOP.routes.runtime)

const ASSET_MAP = new Map<string, UiAssetEntry>([
  [DESKTOP.routes.uiTokens, createEntry('tokens.css', 'text/css; charset=utf-8', false, undefined, 'no-cache')],
  [DESKTOP.routes.uiComponentsCss, createEntry('components.css', 'text/css; charset=utf-8', false, undefined, 'no-cache')],
  [DESKTOP.routes.uiComponentsJs, createEntry('components.ts', 'text/javascript; charset=utf-8', true, DESKTOP.routes.uiComponentsJs, 'no-cache')],
])

// Single cache layer keyed by resolved path + sourceUrl and validated by raw bytes,
// so same-size in-place edits, atomic swaps, coarse timestamps, and deletions always take effect.
const compiledCache = new Map<string, CompiledCacheEntry>()

function resolveUiFile(file: string): string {
  const fullPath = resolve(uiDir, file)
  if (!fullPath.startsWith(uiDir + sep)) throw new Error('Invalid desktop UI asset path')
  return fullPath
}

export function compileBrowserScriptSource(source: string, sourceUrl?: string): string {
  return stripTypeScriptTypes(source, {
    mode: 'strip',
    ...(sourceUrl ? { sourceUrl } : {}),
  })
}

export function readUiAsset(file: string, { stripTypes = false, sourceUrl, refresh = false }: ReadUiAssetOptions = {}): Buffer {
  const fullPath = resolveUiFile(file)
  if (!stripTypes) return readFileSync(fullPath)
  const key = fullPath + '\0' + (sourceUrl ?? '')
  let raw: Buffer
  try {
    raw = readFileSync(fullPath)
  } catch (error) {
    compiledCache.delete(key)
    throw error
  }
  if (!refresh) {
    const cached = compiledCache.get(key)
    if (cached && cached.raw.equals(raw)) return cached.content
  }
  const content = Buffer.from(compileBrowserScriptSource(raw.toString('utf8'), sourceUrl), 'utf8')
  compiledCache.set(key, { raw, content })
  return content
}

export function readDesktopBrowserScript(file: string, opts: Omit<ReadUiAssetOptions, 'stripTypes'> = {}): string {
  return readUiAsset(file, { ...opts, stripTypes: true }).toString('utf8')
}

let cachedCompanionStyle: string | null = null

function readNormalizedUiText(file: string): string {
  return readUiAsset(file).toString('utf8').replace(/\r\n?/g, '\n')
}

/**
 * Read shared conversation CSS relative to `app/desktop/ui/`.
 * Consumers should load `tokens.css` and `components.css` before these styles.
 */
export function readConversationStyles({ includeCodeBlock = true, includeTable = true, includeDiagram = false } = {}): string {
  const files = ['conversation/message.css', 'conversation/composer.css']
  if (includeCodeBlock) files.push('work/markdown/code-block.css')
  if (includeTable) files.push('work/markdown/table.css')
  if (includeDiagram) files.push('work/markdown/diagram.css')
  return files.map(readNormalizedUiText).join('\n')
}

export function readCompanionStyles(): string {
  if (cachedCompanionStyle !== null) return cachedCompanionStyle
  let css: string
  try {
    css = readNormalizedUiText('companion.css')
  } catch (error: unknown) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error
    css = [readConversationStyles({ includeDiagram: true }), readNormalizedUiText('companion/companion.css')].join('\n')
  }
  if (/<\/style/i.test(css)) throw new Error('Companion stylesheet contains an invalid closing style tag')
  cachedCompanionStyle = css
  return css
}

function sendAssetEntry(entry: UiAssetEntry, method: string | undefined, response: UiAssetResponse): true {
  if (method !== 'GET' && method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, HEAD' })
    response.end()
    return true
  }
  const content = readUiAsset(entry.file, { stripTypes: entry.stripTypes, sourceUrl: entry.sourceUrl })
  response.writeHead(200, { ...entry.headers })
  response.end(method === 'HEAD' ? undefined : content)
  return true
}

export function handleDesktopUiAsset(pathname: string, method: string | undefined, response: UiAssetResponse): boolean {
  const entry = ASSET_MAP.get(pathname)
  if (!entry) return false
  return sendAssetEntry(entry, method, response)
}

export function handleDesktopRuntimeAsset(method: string | undefined, response: UiAssetResponse): true {
  return sendAssetEntry(RUNTIME_ASSET, method, response)
}
