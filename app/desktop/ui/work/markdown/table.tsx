// Adapted from T3 Code's MarkdownTable.tsx (MIT, see ../T3-LICENSE.txt).
import React, { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, RefObject, TableHTMLAttributes } from 'react'
import { createPortal } from 'react-dom'
import { copyText } from './actions.ts'
import { tableClipboard, type TableClipboardFormat } from './algorithms/table.ts'
import { tablePng } from './algorithms/table-png.ts'

type CopyFormat = TableClipboardFormat | 'png'

const formats: readonly (readonly [CopyFormat, string])[] = [
  ['markdown', '复制为 Markdown'], ['csv', '复制为 CSV'], ['tsv', '复制为 TSV'],
  ['html', '复制为 HTML 富文本'], ['chat', '复制到聊天应用'], ['png', '复制为 PNG'],
]

function CopyMenu({ trigger, onClose, onCopy }: {
  readonly trigger: RefObject<HTMLButtonElement | null>
  readonly onClose: () => void
  readonly onCopy: (format: CopyFormat) => void
}) {
  const menu = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const popup = menu.current, button = trigger.current
    if (!popup || !button) return
    const rect = button.getBoundingClientRect()
    const above = rect.top - popup.offsetHeight - 5
    popup.style.left = Math.max(6, Math.min(rect.right - popup.offsetWidth, innerWidth - popup.offsetWidth - 6)) + 'px'
    popup.style.top = Math.max(6, Math.min(above >= 6 ? above : rect.bottom + 5, innerHeight - popup.offsetHeight - 6)) + 'px'
    const first = popup.firstElementChild
    if (first instanceof HTMLElement) first.focus({ preventScroll: true })
    function dismiss(event: Event) {
      if (!popup || !button) return
      const target = event.target
      if (target === window || (target instanceof Node && !popup.contains(target) && !button.contains(target))) onClose()
    }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('focusin', dismiss)
    document.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('focusin', dismiss)
      document.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [])
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation()
    const container = menu.current
    if (!container) return
    const items = Array.from(container.children).filter((node): node is HTMLElement => node instanceof HTMLElement)
    const index = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1
    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
      trigger.current?.focus({ preventScroll: true })
    } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key) && items.length) {
      event.preventDefault()
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
        (index + items.length + (event.key === 'ArrowUp' ? -1 : 1)) % items.length
      items[next]?.focus()
    }
  }
  const canCopyPng = typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard?.write === 'function'
  return createPortal(
    <div ref={menu} role="menu" aria-label="复制表格" className="table-copy-menu" onKeyDown={navigate}>
      {formats.map(([id, label]) => id === 'png' && !canCopyPng ? null :
        <button key={id} type="button" role="menuitem" tabIndex={-1} data-format={id} onClick={() => onCopy(id)}>{label}</button>)}
    </div>, trigger.current?.closest('dialog') ?? document.body)
}

export interface MarkdownTableProps extends TableHTMLAttributes<HTMLTableElement> {
  readonly node?: unknown
}

export function MarkdownTable({ node: _node, children, ...props }: MarkdownTableProps) {
  const table = useRef<HTMLTableElement | null>(null)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lifecycle = useRef({ alive: false, seq: 0 })
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<'' | '已复制' | '复制失败'>('')
  const rootRef = useCallback((element: HTMLDivElement | null) => {
    lifecycle.current.alive = element !== null
    return () => {
      lifecycle.current.alive = false
      lifecycle.current.seq++
      clearTimeout(timer.current)
      timer.current = undefined
    }
  }, [])
  async function copy(format: CopyFormat) {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
    const seq = ++lifecycle.current.seq
    let ok = false
    try {
      const target = table.current
      if (target) {
        if (format === 'png') {
          // WKWebView requires the clipboard call in the click, before encoding resolves.
          await navigator.clipboard.write([new ClipboardItem({ 'image/png': tablePng(target) })])
          ok = true
        } else {
          const { text, html } = tableClipboard(target, format)
          ok = await copyText(text, html)
        }
      }
    } catch { ok = false }
    if (!lifecycle.current.alive || lifecycle.current.seq !== seq) return
    setStatus(ok ? '已复制' : '复制失败')
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      timer.current = undefined
      if (lifecycle.current.alive) setStatus('')
    }, 1200)
  }
  const label = status || '复制表格'
  return <div ref={rootRef} className="chat-markdown-table-container">
    <div className="table-scroll">
      <table {...props} ref={table}>{children}</table>
    </div>
    <div className="table-actions">
      <button ref={trigger} type="button" className="tool-icon" aria-label={label} title={label}
        aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d={status === '已复制' ? 'M4 12l5 5L20 6' :
          status ? 'M5 5l14 14M5 19L19 5' : 'M9 9h12v12H9zM5 15H3V3h12v2'} /></svg>
      </button>
      {open && <CopyMenu trigger={trigger} onClose={() => setOpen(false)} onCopy={copy} />}
    </div>
  </div>
}
