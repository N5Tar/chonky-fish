// Adapted from T3 Code's MermaidDiagram.tsx (MIT, see ../T3-LICENSE.txt).
import React, { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { MathMarkup } from 'pele/lazy'

type KatexModule = typeof import('katex')

const colors: Readonly<Record<string, string>> = {
  bg: 'surface-solid', fg: 'ink', muted: 'ink-secondary', line: 'ink-secondary',
  surface: 'bg-canvas', 'surface-alt': 'accent-soft', border: 'ink-tertiary',
  accent: 'accent', critical: 'danger',
}

// Pele inserts a KaTeX label as <foreignObject><div><math>…</math></div>.
// No other HTML, annotation, HTML-producing macros or external images are needed.
const mathTags = new Set('math menclose mfrac mi mlabeledtr mn mo mover mpadded mphantom mroot mrow mspace msqrt mstyle msub msubsup msup mtable mtd mtext mtr munder munderover'.split(' '))
const mathAttrs = new Set('accent accentunder columnalign columnlines columnspacing depth displaystyle fence largeop linebreak linethickness lspace mathbackground mathcolor mathsize mathvariant maxsize minsize notation rowlines rowspacing rspace scriptlevel separator stretchy voffset'.split(' '))

function mathLabels(katex: KatexModule) {
  const labels = new Map<string, MathMarkup | null>()
  return (tex: string, size: number): MathMarkup | null => {
    const key = size + ':' + tex
    if (labels.has(key)) return labels.get(key) ?? null
    const probe = document.createElement('div')
    probe.className = 'diagram-math-probe'
    probe.style.fontSize = size + 'px'
    document.body.append(probe)
    let label: MathMarkup | null = null
    try {
      katex.render(tex, probe, {
        output: 'mathml', displayMode: true, trust: false, throwOnError: true,
        strict: 'ignore', maxSize: 20, maxExpand: 1000,
      })
      const math = probe.querySelector('math')
      if (math) {
        math.querySelector('annotation')?.remove()
        const { width, height } = math.getBoundingClientRect()
        label = { html: math.outerHTML, width, height }
      }
    } catch { /* Pele displays the original TeX when a label cannot be laid out. */ }
    finally { probe.remove() }
    labels.set(key, label)
    return label
  }
}

async function diagramImage(source: string, isActive: () => boolean): Promise<string | null> {
  const [{ renderAsync }, { default: purifier }, katex] = await Promise.all([
    import('pele/lazy'), import('dompurify'), source.includes('$$') ? import('katex') : null,
  ])
  if (!isActive()) return null
  const { svg } = await renderAsync(source.trim(), {
    links: false, images: false, autoDirection: false, responsive: false,
    math: katex ? mathLabels(katex) : undefined,
  })
  if (!isActive()) return null
  const fragment = purifier.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_ATTR: ['href', 'xlink:href', 'src', 'srcset'],
    FORBID_TAGS: ['a', 'img', 'image', 'script', 'style', 'use'],
    RETURN_DOM_FRAGMENT: true,
    ...(katex && {
      ADD_TAGS: ['foreignObject', 'div', ...mathTags],
      ADD_ATTR: (attr: string, tag: string) => mathTags.has(tag) && mathAttrs.has(attr),
      HTML_INTEGRATION_POINTS: { foreignobject: true },
    }),
  })
  const image = fragment?.firstElementChild
  if (!(image instanceof SVGSVGElement)) throw new Error('无效图表')
  // The SVG stays in an image document, never in the privileged work page DOM.
  const theme = getComputedStyle(document.body)
  for (const [token, name] of Object.entries(colors)) {
    image.style.setProperty('--pele-' + token, theme.getPropertyValue('--cf-' + name))
  }
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(image))
}

type DiagramSnapshot =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly src: string }
  | { readonly status: 'error' }

interface DiagramEntry {
  snapshot: DiagramSnapshot
  readonly listeners: Set<() => void>
  active: boolean
  started: boolean
}

const LOADING_SNAPSHOT: DiagramSnapshot = { status: 'loading' }
const ERROR_SNAPSHOT: DiagramSnapshot = { status: 'error' }
const diagramEntries = new Map<string, DiagramEntry>()

function subscribeDiagram(code: string, listener: () => void): () => void {
  let entry = diagramEntries.get(code)
  if (!entry) {
    entry = { snapshot: LOADING_SNAPSHOT, listeners: new Set(), active: true, started: false }
    diagramEntries.set(code, entry)
  }
  const current = entry
  current.listeners.add(listener)
  if (!current.started) {
    current.started = true
    const isActive = () => current.active && diagramEntries.get(code) === current
    const settle = (snapshot: DiagramSnapshot | null) => {
      if (!isActive() || !snapshot) return
      current.snapshot = snapshot
      for (const notify of current.listeners) notify()
    }
    diagramImage(code, isActive).then(
      src => settle(src ? { status: 'ready', src } : null),
      () => settle(ERROR_SNAPSHOT),
    )
  }
  return () => {
    current.listeners.delete(listener)
    if (!current.listeners.size) {
      current.active = false
      if (diagramEntries.get(code) === current) diagramEntries.delete(code)
    }
  }
}

export interface PreviewProps {
  readonly src: string
  readonly close: () => void
  readonly alt?: string
  readonly index?: number
  readonly count?: number
  readonly change?: (next: number) => void
}

export function Preview({ src, close, alt = 'Mermaid 图表', index = 0, count = 1, change }: PreviewProps) {
  const dialog = useRef<HTMLDialogElement | null>(null)
  const [zoom, setZoom] = useState(false)
  const mountDialog = useCallback((node: HTMLDialogElement | null) => {
    dialog.current = node
    if (node && !node.open) node.showModal()
    return () => {
      if (dialog.current === node) dialog.current = null
    }
  }, [])
  function move(direction: number) {
    if (!change) return
    setZoom(false)
    change((index + direction + count) % count)
  }
  return (
    <dialog ref={mountDialog} className="diagram-preview" aria-label={alt + '预览'} onClose={close}
      onKeyDown={event => {
        event.stopPropagation()
        if (count > 1 && change && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          event.preventDefault()
          move(event.key === 'ArrowLeft' ? -1 : 1)
        }
      }}
      onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close() }}>
      <button type="button" className="tool-icon" aria-label="关闭预览" onClick={() => dialog.current?.close()}>×</button>
      {count > 1 && change && <>
        <span className="gallery-count" aria-live="polite">{index + 1} / {count}</span>
        <button type="button" className="gallery-prev" aria-label="上一张" onClick={() => move(-1)}><ChevronLeft /></button>
        <button type="button" className="gallery-next" aria-label="下一张" onClick={() => move(1)}><ChevronRight /></button>
      </>}
      <div key={src}>
        <button type="button" aria-label={zoom ? (change ? '缩小图片' : '缩小图表') : '放大细节'} aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
          <img src={src} alt={alt} />
        </button>
      </div>
    </dialog>
  )
}

export interface DiagramProps {
  readonly code: string
  readonly fallback?: ReactNode
}

function DiagramView({ code, fallback }: DiagramProps) {
  const subscribe = useCallback((listener: () => void) => subscribeDiagram(code, listener), [code])
  const getSnapshot = useCallback(() => diagramEntries.get(code)?.snapshot ?? LOADING_SNAPSHOT, [code])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => LOADING_SNAPSHOT)
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  if (snapshot.status === 'loading') return <div className="diagram-loading" role="status">正在绘制图表…</div>
  if (snapshot.status === 'error' || failedSrc === snapshot.src) return <>
    <div className="diagram-error" role="status">无法绘制图表，已显示源码。</div>
    {fallback ?? <pre>{code}</pre>}
  </>
  return (
    <div className="chat-markdown-mermaid" data-markdown-mermaid="">
      <button type="button" aria-label="放大图表" onClick={() => setExpanded(true)}>
        <img src={snapshot.src} alt="Mermaid 图表" onError={() => setFailedSrc(snapshot.src)} />
      </button>
      {expanded && <Preview src={snapshot.src} close={() => setExpanded(false)} />}
    </div>
  )
}

export function Diagram({ code, fallback }: DiagramProps) {
  return <DiagramView key={code} code={code} fallback={fallback} />
}
