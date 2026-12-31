// Adapted from T3 Code HtmlRenderFrame and HtmlRenderDialog (MIT, see ../T3-LICENSE.txt).
import React, { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, ComponentType, ReactNode, Ref } from 'react'
import { Check, CodeXml, Copy, Download, Eye, LoaderCircle, Maximize2, Minus, Plus, RotateCw, X } from 'lucide-react'
import { copyText } from './actions.ts'
import { usesViewportHeight, visualHeight, visualZoom } from './algorithms/visual-layout.ts'
import { CodeBlock } from './code-block.tsx'
import { openVisual, saveVisual, type VisualChannel } from './visual-channel.ts'

type ActionIcon = ComponentType<{ 'aria-hidden'?: boolean | 'true' | 'false' }>

interface ActionProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly label: string
  readonly icon?: ActionIcon
  readonly buttonRef?: Ref<HTMLButtonElement>
  readonly children?: ReactNode
}

function Action({ label, icon: Icon, children, buttonRef, ...props }: ActionProps) {
  return <button ref={buttonRef} type="button" className="tool-icon" aria-label={label} title={label} {...props}>
    {Icon ? <Icon aria-hidden="true" /> : children}
  </button>
}

interface ExportActionProps {
  readonly label: string
  readonly icon: ActionIcon
  readonly run: () => Promise<unknown>
  readonly success: string
}

function ExportAction({ label, icon, run, success }: ExportActionProps) {
  const [result, setResult] = useState<boolean | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lifecycle = useRef({ alive: false, seq: 0 })
  const buttonRef = useCallback((node: HTMLButtonElement | null) => {
    lifecycle.current.alive = node !== null
    return () => {
      lifecycle.current.alive = false
      lifecycle.current.seq++
      clearTimeout(timer.current)
      timer.current = undefined
    }
  }, [])
  async function press() {
    const seq = ++lifecycle.current.seq
    let ok = false
    try { ok = Boolean(await run()) } catch { ok = false }
    if (!lifecycle.current.alive || lifecycle.current.seq !== seq) return
    setResult(ok)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = undefined
      if (lifecycle.current.alive) setResult(null)
    }, 1200)
  }
  return <Action buttonRef={buttonRef} label={result === null ? label : result ? success : '操作未完成'}
    icon={result === null ? icon : result ? Check : X} onClick={press} />
}

export interface VisualFrameProps {
  readonly html: string
  readonly title?: string | null
  readonly streaming?: boolean
}

export function VisualFrame({ html, title, streaming }: VisualFrameProps) {
  const name = title || 'HTML 预览'
  if (streaming) return <div className="visual-loading" role="status">
    <LoaderCircle aria-hidden="true" size={15} />正在生成<span className="truncate">{name}</span>
  </div>
  return <Page html={html} name={name} />
}

function Page({ html, name }: { readonly html: string; readonly name: string }) {
  const lane = useRef<HTMLDivElement | null>(null)
  const dialog = useRef<HTMLDialogElement | null>(null)
  const frame = useRef<HTMLIFrameElement | null>(null)
  const scroller = useRef<HTMLDivElement | null>(null)
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [diagnostic, setDiagnostic] = useState<{ readonly message: string; readonly level: 'warn' | 'error' } | null>(null)
  const [source, setSource] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [scale, setScale] = useState(1)
  const [height, setHeight] = useState<number | null>(null)
  const zoom = visualZoom(scale)

  // Keep the iframe in place: reparenting it to a portal resets the page's JS state.
  function expand() {
    const box = dialog.current
    if (!box || !lane.current) return
    lane.current.style.height = box.offsetHeight + 'px'
    box.close()
    box.showModal()
    setExpanded(true)
  }
  const collapse = useCallback(() => {
    const box = dialog.current
    if (!box?.matches(':modal')) return
    box.close()
    box.open = true
    if (lane.current) lane.current.style.height = ''
    if (scroller.current) scroller.current.scrollTop = 0
    setExpanded(false)
    setScale(1)
    box.querySelector<HTMLElement>('.visual-expand')?.focus({ preventScroll: true })
  }, [])

  useLayoutEffect(() => {
    setError('')
    setDiagnostic(null)
    const node = frame.current
    if (!node) return
    const viewportSized = usesViewportHeight(html)
    let channel: VisualChannel | undefined
    try {
      channel = openVisual(node, html, {
        onHeight(value) {
          if (Number.isFinite(value) && value > 0) setHeight(visualHeight(value, viewportSized))
        },
        onError: message => setError(message || '无法载入页面'),
        onConsole: (message, level) => {
          if (level === 'error' || level === 'warn') setDiagnostic({ message, level })
        },
        onEscape: collapse,
      })
    } catch {
      setError('无法载入页面')
    }
    return () => channel?.dispose()
  }, [html, revision, collapse])

  useLayoutEffect(() => {
    if (!expanded) lane.current?.dispatchEvent(new Event('visualresize', { bubbles: true }))
  }, [height, expanded, source, error])

  return <div className="html-preview-lane" ref={lane} dir="ltr">
    <dialog ref={dialog} className="visual-frame" aria-label={name} open
      onCancel={event => { event.preventDefault(); collapse() }}
      onKeyDown={event => {
        if (!expanded) return
        event.stopPropagation()
        if (event.key === 'Escape') { event.preventDefault(); collapse() }
      }}
      onClick={event => { if (event.target === dialog.current) collapse() }}>
      <div className="visual-card">
        <div className="visual-actions" role="toolbar" aria-label="页面操作">
          <Action label={source ? '显示预览' : '显示源码'} icon={source ? Eye : CodeXml}
            aria-pressed={source} onClick={() => setSource(!source)} />
          <ExportAction label="复制 HTML" icon={Copy} success="已复制" run={() => copyText(html)} />
          <ExportAction label="保存 HTML" icon={Download} success="已保存" run={() => saveVisual(html, name)} />
          <Action label="刷新预览" icon={RotateCw} onClick={() => { setSource(false); setRevision(revision + 1) }} />
          <Action className="tool-icon visual-expand" label={expanded ? '退出全屏' : '全屏显示'}
            icon={expanded ? X : Maximize2} onClick={expanded ? collapse : expand} />
        </div>
        <div className="visual-scroll" ref={scroller}>
          <div hidden={source || !!error} style={{ zoom: scale }}>
            <iframe key={revision} ref={frame} title={name} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer"
              style={{ height: height ?? undefined }} />
          </div>
          {source && <CodeBlock code={html} title={name} language="html" />}
          {!source && error && <div className="visual-error" role="alert">{error}</div>}
          {!source && !error && diagnostic && <details className="visual-diagnostic" data-level={diagnostic.level}>
            <summary>{diagnostic.level === 'error' ? '页面脚本出错' : '页面警告'}</summary>
            <pre>{diagnostic.message}</pre>
          </details>}
        </div>
      </div>
      {expanded && <div className="visual-caption">
        <span className="truncate" title={name}>{name}</span>
        {!source && <div role="toolbar" aria-label="预览缩放">
          <Action label="缩小" icon={Minus} disabled={scale === zoom.smaller} onClick={() => setScale(zoom.smaller)} />
          <Action label="重置缩放" onClick={() => setScale(1)}>{zoom.percent}</Action>
          <Action label="放大" icon={Plus} disabled={scale === zoom.larger} onClick={() => setScale(zoom.larger)} />
        </div>}
      </div>}
    </dialog>
  </div>
}
