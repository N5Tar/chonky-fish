// Read-only counterpart to T3 Code's FilePreviewPanel. Only the native reader
// resolves filesystem paths. Links stay in the current workbench.
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { currentLocale, onLocaleChange, t } from '../i18n.ts'
import { createRoot } from 'react-dom/client'
import type { ThemedToken } from '@pierre/highlights'
import { Check, ChevronLeft, ChevronRight, CodeXml, Copy, Eye, Folder, Minus, Plus, WrapText, X } from 'lucide-react'
import pierreLight from '@pierre/highlights/themes/pierre-light'
import { childHref, delimitedRows, sourcePages, type DelimitedTable, type DelimitedTableLimits, type SourcePages } from './algorithms/preview-content.ts'
import { copyText } from './markdown/actions.ts'
import { readableSyntaxTheme } from './markdown/algorithms/code-theme.ts'
import { visualZoom } from './markdown/algorithms/visual-layout.ts'
import { Line } from './markdown/code-block.tsx'
import { Diagram } from './markdown/diagram.tsx'
import { FileIcon } from './markdown/file-icon.tsx'
import { FileMarkdown } from './markdown/message.tsx'
import { VisualFrame } from './markdown/visual-frame.tsx'
import { getMessageHandler, hasMessageHandler, isRecord } from './inspector-tools.tsx'
import { trackViewport } from './native-viewport.ts'

declare const __WORK_PREVIEW_LIMITS__: DelimitedTableLimits & {
  readonly highlightChars: number
  readonly sourceRows: number
}

export interface DirectoryEntry {
  readonly name: string
  readonly directory: boolean
}

export interface PreviewViewerHandle {
  dispose(): void
  refresh(): Promise<void> | undefined
  goToLine(line: number | undefined): void
}

export interface MountPreviewOptions {
  readonly path: string
  readonly line?: number
  readonly read: (page: number) => Promise<unknown>
  readonly open: (href: string, line?: number, preview?: boolean) => void
  readonly reveal?: string
}

type PreviewData =
  | { readonly error: string; readonly page?: number }
  | { readonly kind: 'directory'; readonly entries: readonly DirectoryEntry[]; readonly truncated?: boolean; readonly page?: number }
  | { readonly kind: 'quicklook'; readonly page?: number }
  | { readonly kind: 'text'; readonly text: string; readonly page?: number }
  | { readonly kind: 'image' | 'pdf' | 'audio' | 'video'; readonly data: string; readonly page?: number; readonly pages?: number }
  | { readonly kind: 'unsupported'; readonly page?: number }

type TextPreviewType =
  | 'office'
  | 'html'
  | 'md'
  | 'mermaid'
  | { readonly kind: 'image'; readonly data: string }
  | DelimitedTable

interface JumpTarget {
  readonly line: number | undefined
}

const limits = __WORK_PREVIEW_LIMITS__
const theme = readableSyntaxTheme(pierreLight)

let highlightsPromise: Promise<typeof import('@pierre/highlights') | null> | undefined
const loadHighlights = (): Promise<typeof import('@pierre/highlights') | null> =>
  (highlightsPromise ??= import('@pierre/highlights').catch(() => null))

function parsePreviewData(raw: unknown): PreviewData {
  if (!isRecord(raw)) return { error: '无法读取文件，请检查文件路径。' }
  const page = typeof raw.page === 'number' && Number.isFinite(raw.page) ? raw.page : undefined
  if (typeof raw.error === 'string' && raw.error) return { error: raw.error, page }
  switch (raw.kind) {
    case 'directory': {
      if (!Array.isArray(raw.entries)) return { error: '无法读取文件，请检查文件路径。', page }
      const entries: DirectoryEntry[] = []
      for (const item of raw.entries) {
        if (isRecord(item) && typeof item.name === 'string') {
          entries.push({ name: item.name, directory: Boolean(item.directory) })
        }
      }
      return { kind: 'directory', entries, truncated: Boolean(raw.truncated), page }
    }
    case 'quicklook':
      return { kind: 'quicklook', page }
    case 'text':
      return typeof raw.text === 'string'
        ? { kind: 'text', text: raw.text, page }
        : { error: '无法读取文件，请检查文件路径。', page }
    case 'image':
    case 'pdf':
    case 'audio':
    case 'video':
      if (typeof raw.data !== 'string') return { error: '无法读取文件，请检查文件路径。', page }
      return {
        kind: raw.kind,
        data: raw.data,
        page,
        pages: typeof raw.pages === 'number' && Number.isFinite(raw.pages) ? raw.pages : undefined,
      }
    default:
      return { kind: 'unsupported', page }
  }
}

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  readonly label: string
  readonly icon?: React.ComponentType<{ 'aria-hidden'?: boolean | 'true' | 'false' }>
  readonly ref?: React.Ref<HTMLButtonElement>
}

function Button({ label, icon: Icon, children, ...props }: ButtonProps) {
  return <button type="button" className="tool-icon" title={label} aria-label={label} {...props}>
    {Icon ? <Icon aria-hidden="true" /> : children}
  </button>
}

function CopyButton({ text }: { readonly text: string }) {
  const [ok, setOk] = useState<boolean | null>(null)
  const lifecycle = useRef<{ timer: ReturnType<typeof setTimeout> | undefined; mounted: boolean; seq: number }>({
    timer: undefined,
    mounted: true,
    seq: 0,
  })
  const bindRef = useCallback((_node: HTMLButtonElement | null) => {
    lifecycle.current.mounted = true
    return () => {
      lifecycle.current.mounted = false
      lifecycle.current.seq++
      clearTimeout(lifecycle.current.timer)
      lifecycle.current.timer = undefined
    }
  }, [])
  async function copy(): Promise<void> {
    const seq = ++lifecycle.current.seq
    let copied = false
    try {
      copied = Boolean(await copyText(text))
    } catch {
      copied = false
    }
    if (!lifecycle.current.mounted || seq !== lifecycle.current.seq) return
    setOk(copied)
    clearTimeout(lifecycle.current.timer)
    lifecycle.current.timer = setTimeout(() => {
      lifecycle.current.timer = undefined
      if (lifecycle.current.mounted) setOk(null)
    }, 1200)
  }
  return <Button ref={bindRef} label={ok === null ? t('preview.copy') : t(ok ? 'message.copied' : 'message.copyFailed')}
    icon={ok === null ? Copy : ok ? Check : X} onClick={copy} />
}

function Pager({ page, pages, onPage }: {
  readonly page?: number
  readonly pages?: number
  readonly onPage: (page: number) => void
}) {
  useSyncExternalStore(onLocaleChange, currentLocale)
  if (!pages || !(pages > 1)) return null
  const current = page ?? 1
  return <>
    <Button label={t('preview.previous')} icon={ChevronLeft} disabled={current <= 1} onClick={() => onPage(current - 1)} />
    <span className="preview-page">{current} / {pages}</span>
    <Button label={t('preview.next')} icon={ChevronRight} disabled={current >= pages} onClick={() => onPage(current + 1)} />
  </>
}

function Empty({ message, reveal }: { readonly message: string; readonly reveal?: string }) {
  return <div className="preview-empty" role="status">
    <span>{message}</span>
    {reveal && <button type="button" className="cf-btn is-ghost is-sm" data-external-href={reveal}>在访达中显示</button>}
  </div>
}

function Directory({ path, data, open }: {
  readonly path: string
  readonly data: { readonly entries: readonly DirectoryEntry[]; readonly truncated?: boolean }
  readonly open: (href: string, line?: number, preview?: boolean) => void
}) {
  if (!data.entries.length) return <Empty message="此文件夹为空" />
  return <div className="preview-directory">
    {data.entries.map(entry => <button type="button" key={entry.name} title={entry.name}
      onClick={() => open(childHref(path, entry.name))}>
      {entry.directory ? <Folder aria-hidden="true" /> : <FileIcon path={entry.name} />}
      <span className="truncate">{entry.name}</span>
      {entry.directory && <ChevronRight aria-hidden="true" />}
    </button>)}
    {data.truncated && <div role="status">仅显示部分文件</div>}
  </div>
}

function createHighlightResource(source: SourcePages, lines: readonly string[], language: string) {
  // Very large files are paged as plain text. A page boundary can split
  // multiline tokens, so don't pretend to know the previous parser state.
  const eligible = source.pages === 1 && language !== 'ansi'
  const code = eligible ? lines.join('\n') : ''
  const canHighlight = eligible && code.length <= limits.highlightChars
  let tokens: ThemedToken[][] | null = null
  let request = 0
  return {
    subscribe(onChange: () => void): () => void {
      let current = 0
      if (canHighlight && tokens === null) {
        current = ++request
        void loadHighlights().then(engine => {
          if (!engine || current !== request || !engine.isSupportedLanguage(language) || language === 'ansi') return
          tokens = engine.codeToTokens(code, { lang: language, theme }).tokens
          onChange()
        }).catch(() => {})
      }
      return () => {
        if (current !== 0 && current === request) request++
      }
    },
    getSnapshot: (): ThemedToken[][] | null => tokens,
  }
}

function Source({ source, page, language, wrap, jump }: {
  readonly source: SourcePages
  readonly page: number
  readonly language: string
  readonly wrap: boolean
  readonly jump: JumpTarget
}) {
  const pre = useRef<HTMLPreElement | null>(null)
  const { selected } = source.locate(jump.line)
  const { lines, first } = useMemo(() => source.read(page), [source, page])
  const highlight = useMemo(() => createHighlightResource(source, lines, language), [source, lines, language])
  const tokens = useSyncExternalStore(highlight.subscribe, highlight.getSnapshot, () => null)
  useLayoutEffect(() => {
    const node = pre.current
    if (!node) return
    const row = node.querySelector('.is-selected')
    if (row) row.scrollIntoView({ block: 'center', inline: 'nearest' })
    else node.scrollTop = 0
  }, [jump, page, tokens])

  return <pre className="preview-source" data-wrap={wrap} ref={pre} tabIndex={0} aria-label={t('preview.source')}>
    <code>{lines.map((text, index) => <span data-line={first + index} key={first + index}
      className={first + index === selected ? 'is-selected' : undefined}>
      {tokens?.[index] ? <Line tokens={tokens[index]} /> : text}
    </span>)}</code>
  </pre>
}

function DataTable({ data }: { readonly data: DelimitedTable }) {
  const [head, ...rows] = data.rows
  if (!head) return null
  return <div className="preview-grid">
    {data.truncated && <div role="status">{t('preview.truncated', { count: data.rows.length })}</div>}
    <table>
      <thead><tr>{head.map((cell, i) => <th key={i} scope="col">{cell}</th>)}</tr></thead>
      <tbody>{rows.map((row, i) =>
        <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
    </table>
  </div>
}

function QuickLook({ reveal }: { readonly reveal?: string }) {
  const area = useRef<HTMLDivElement | null>(null)
  const [error, setError] = useState('')
  useLayoutEffect(() => {
    const host = getMessageHandler('workFiles')
    if (!host || !area.current) return
    return trackViewport(area.current,
      bounds => host.postMessage({ action: 'quickLook', href: reveal, ...bounds }),
      () => host.postMessage({ action: 'hideQuickLook' }).catch(() => {}), setError)
  }, [reveal])
  return <div ref={area} className="web-viewport" aria-label="快速查看">
    {error && <Empty message={error} reveal={reveal} />}
  </div>
}

function isImageType(value: TextPreviewType | null): value is { readonly kind: 'image'; readonly data: string } {
  return typeof value === 'object' && value !== null && 'kind' in value
}

function isDelimitedTable(value: TextPreviewType | null): value is DelimitedTable {
  return typeof value === 'object' && value !== null && 'rows' in value
}

function TextFile({ path, text, jump, open, reveal }: {
  readonly path: string
  readonly text: string
  readonly jump: JumpTarget
  readonly open: (href: string, line?: number, preview?: boolean) => void
  readonly reveal?: string
}) {
  const name = path.split('/').at(-1) ?? path
  const ext = name.split('.').at(-1)?.toLowerCase() ?? ''
  const locale = useSyncExternalStore(onLocaleChange, currentLocale)
  const normalized = useMemo(() => text.replace(/\r\n?/g, '\n'), [text])
  const source = useMemo(() => sourcePages(normalized, limits.sourceRows), [normalized])
  const type = useMemo<TextPreviewType | null>(() => {
    if (/^(docx|pptx|xlsx)$/.test(ext)) return 'office'
    if (/^html?$/.test(ext) && hasMessageHandler('workVisual')) return 'html'
    if (normalized.length > limits.highlightChars) return null
    // Use WebKit's scriptless SVG image document. Never insert arbitrary
    // vector markup into the privileged workbench document.
    if (ext === 'svg') return { kind: 'image', data: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text) }
    if (/^(md|mdx|markdown|mdown|mkd)$/.test(ext)) return 'md'
    if (/^(mmd|mermaid)$/.test(ext)) return 'mermaid'
    if (/^[ct]sv$/.test(ext)) return delimitedRows(normalized, ext === 'tsv' ? '\t' : ',', limits)
    return null
  }, [ext, normalized, text])
  const [rendered, setRendered] = useState(Boolean(type) && !jump.line)
  const [wrap, setWrap] = useState(ext === 'txt' || type === 'md')
  const [page, setPage] = useState(() => source.locate(jump.line).page)
  useLayoutEffect(() => {
    if (jump.line) {
      setPage(source.locate(jump.line).page)
      setRendered(false)
    }
  }, [jump, source])

  function follow(event: React.MouseEvent<HTMLDivElement>): void {
    if (!(event.target instanceof Element)) return
    const link = event.target.closest('a[href],button[data-preview-href]')
    if (!link || event.defaultPrevented || link.getAttribute('href')?.startsWith('#')) return
    event.preventDefault()
    event.stopPropagation()
    const href = link instanceof HTMLElement && link.dataset.previewHref
      ? link.dataset.previewHref
      : link instanceof HTMLAnchorElement ? link.href : ''
    if (!href) return
    const line = link instanceof HTMLElement ? Number(link.dataset.line) || undefined : undefined
    open(href, line)
  }

  const tools = <>
    {type && <Button label={rendered ? t('preview.showSource') : t('preview.showPreview')} icon={rendered ? CodeXml : Eye}
      onClick={() => setRendered(!rendered)} />}
    <CopyButton text={text} />
  </>
  if (rendered && isImageType(type)) return <Media path={path} data={type} tools={tools} />
  return <>
    <div className="preview-tools" role="toolbar" aria-label={t('preview.tools')}>
      <span className="truncate">{t(source.count === 1 ? 'preview.line' : 'preview.lines', { count: source.count.toLocaleString(locale) })}</span>
      {!rendered && <Pager page={page} pages={source.pages} onPage={setPage} />}
      {!rendered && <Button label={wrap ? t('preview.unwrap') : t('preview.wrap')} icon={WrapText}
        aria-pressed={wrap} onClick={() => setWrap(!wrap)} />}
      {tools}
    </div>
    {!rendered ? <Source source={source} page={page} language={ext} wrap={wrap} jump={jump} /> :
      type === 'office' ? <QuickLook reveal={reveal} /> :
      type === 'html' ? <div className="preview-document"><VisualFrame html={text} title={name} /></div> :
      type === 'md' ? <div className="preview-document chat-markdown" onClick={follow}>
        <FileMarkdown text={normalized} cwd={path.slice(0, path.lastIndexOf('/'))} />
      </div> :
      type === 'mermaid' ? <div className="preview-document"><Diagram code={text} /></div> :
      isDelimitedTable(type) ? <DataTable data={type} /> : null}
  </>
}

function Media({ path, data, load, reveal, tools }: {
  readonly path: string
  readonly data: { readonly kind: 'image' | 'pdf' | 'audio' | 'video'; readonly data: string; readonly page?: number; readonly pages?: number }
  readonly load?: (page: number) => void
  readonly reveal?: string
  readonly tools?: React.ReactNode
}) {
  const [scale, setScale] = useState(1)
  const [failed, setFailed] = useState(false)
  const name = path.split('/').at(-1) ?? path
  const zoom = visualZoom(scale)
  if (failed) return <>
    {tools && <div className="preview-tools">{tools}</div>}
    <Empty message="无法预览此媒体文件" reveal={reveal} />
  </>
  const props = { src: data.data, onError: () => setFailed(true) }
  if (data.kind === 'video' || data.kind === 'audio') return <div className="preview-media">
    {data.kind === 'video' ? <video {...props} controls playsInline /> : <audio {...props} controls />}
  </div>
  return <>
    <div className="preview-tools" role="toolbar" aria-label="预览缩放">
      {load && <Pager page={data.page} pages={data.pages} onPage={load} />}
      <span className="truncate" />
      <Button label="缩小" icon={Minus} disabled={scale === zoom.smaller} onClick={() => setScale(zoom.smaller)} />
      <Button label="重置缩放" onClick={() => setScale(1)}>{zoom.percent}</Button>
      <Button label="放大" icon={Plus} disabled={scale === zoom.larger} onClick={() => setScale(zoom.larger)} />
      {tools}
    </div>
    <div className="preview-media" key={data.page}>
      <img {...props} alt={name} style={{ width: zoom.percent }} />
    </div>
  </>
}

export function mountPreviewContent(
  node: HTMLElement,
  { path, line, read, open, reveal }: MountPreviewOptions,
): PreviewViewerHandle {
  const root = createRoot(node)
  let revision = 0
  let disposed = false
  let result: PreviewData | undefined
  let jump: JumpTarget = { line }
  function render(): void {
    const data = result
    let body: React.ReactNode
    if (!data) body = <Empty message="正在读取文件…" />
    else if ('error' in data) body = <Empty message={data.error} />
    else if (data.kind === 'directory') body = <Directory path={path} data={data} open={open} />
    else if (data.kind === 'quicklook') body = <QuickLook key={revision} reveal={reveal} />
    else if (data.kind === 'text') body = <TextFile path={path} open={open} reveal={reveal} key={revision} text={data.text} jump={jump} />
    else if (data.kind === 'image' || data.kind === 'pdf' || data.kind === 'audio' || data.kind === 'video') {
      body = <Media path={path} data={data} reveal={reveal} load={page => void load(page)} />
    } else body = <Empty message="此格式暂不支持预览" reveal={reveal} />
    root.render(<div className="preview-content">{body}</div>)
  }
  async function load(page = 1): Promise<void> {
    const current = ++revision
    let raw: unknown
    try { raw = await read(page) } catch {}
    if (disposed || current !== revision) return
    result = parsePreviewData(raw)
    render()
  }
  render()
  void load()
  return {
    dispose() { disposed = true; root.unmount() },
    refresh() { if (!disposed) return load(result?.page) },
    goToLine(nextLine) {
      if (!disposed && nextLine) {
        jump = { line: nextLine }
        render()
      }
    },
  }
}
