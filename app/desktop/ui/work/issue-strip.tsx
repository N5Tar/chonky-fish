import React, { memo, useLayoutEffect, useRef } from 'react'
import { ChartColumn, ChevronLeft, ChevronRight, MessageSquare, TextQuote } from 'lucide-react'
import { t, useLocale } from '../i18n.ts'
import { launcherIndex, wheelDistance } from './algorithms/inspector-tabs.ts'
import { summarizeIssueNote } from './algorithms/issue-digest.ts'
import type { IssueContentNote, IssueSourceEntry } from './issue-content.tsx'

declare const __WORK_COMPOSER__: { readonly replyPreviewChars: number }

export interface IssueStripNote extends IssueContentNote {
  readonly id: number
}

interface ThumbnailProps {
  readonly note: IssueStripNote
  readonly title: string
  readonly index: number
}

const Thumbnail = memo(function Thumbnail({ note, title, index }: ThumbnailProps) {
  useLocale()
  const excerpt = note.kind === 'selection'
  const digest = summarizeIssueNote(note, __WORK_COMPOSER__.replyPreviewChars)
  const Icon = excerpt ? TextQuote : MessageSquare
  const num = String(index + 1).padStart(2, '0')
  return (
    <span className="issue-thumbnail" aria-hidden="true">
      <span className="issue-card-meta">
        <span className="issue-card-num">{num}</span>
        <Icon className="issue-card-icon" />
        <span className="truncate">{title}</span>
        {note.hasVisuals && <span className="issue-card-tag"><ChartColumn />{t('issues.content.dashboard')}</span>}
        {excerpt && <span className="issue-card-tag is-quote">{t('issues.content.selection')}</span>}
      </span>
      {digest.isExcerpt
        ? <span className="issue-card-quote" dir="auto">{digest.summary}</span>
        : (
          <span className="issue-card-body">
            <strong className="issue-card-headline" dir="auto">{digest.headline}</strong>
            {digest.summary && <span className="issue-card-summary" dir="auto">{digest.summary}</span>}
          </span>
        )}
    </span>
  )
})

export interface IssueStripProps {
  readonly notes: readonly IssueStripNote[]
  readonly sources: ReadonlyMap<string, IssueSourceEntry>
  readonly selected: number | undefined
  readonly select: (id: number) => void
}

const NAV_KEYS = new Set(['Home', 'End', 'ArrowLeft', 'ArrowRight'])

export function IssueStrip({ notes, sources, selected, select }: IssueStripProps) {
  useLocale()
  const list = useRef<HTMLDivElement | null>(null)
  const activeIndex = Math.max(0, notes.findIndex(note => note.id === selected))
  useLayoutEffect(() => {
    const row = list.current
    if (!row) return
    const syncEdges = () => {
      const left = row.scrollLeft > 2
      const right = row.scrollLeft + row.clientWidth < row.scrollWidth - 2
      const edge = left && right ? 'both' : left ? 'left' : right ? 'right' : 'none'
      if (row.dataset.overflow !== edge) row.dataset.overflow = edge
    }
    const reveal = () => {
      row.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      syncEdges()
    }
    const resize = new ResizeObserver(reveal)
    resize.observe(row)
    reveal()
    function wheel(event: WheelEvent) {
      if (!row) return
      const distance = wheelDistance(event, row.clientWidth)
      if (!distance || row.scrollWidth <= row.clientWidth) return
      event.preventDefault()
      row.scrollLeft += distance
      syncEdges()
    }
    row.addEventListener('wheel', wheel, { passive: false })
    row.addEventListener('scroll', syncEdges, { passive: true })
    return () => {
      resize.disconnect()
      row.removeEventListener('wheel', wheel)
      row.removeEventListener('scroll', syncEdges)
    }
  }, [selected, notes])

  function activate(tab: HTMLElement, id: number) {
    // WebKit does not focus a clicked button. Keep arrow navigation available.
    tab.focus({ preventScroll: true })
    select(id)
  }

  function step(delta: number) {
    const next = notes[activeIndex + delta]
    if (next) select(next.id)
  }

  function navigate(event: React.KeyboardEvent<HTMLDivElement>) {
    const { key } = event
    if (event.metaKey || event.ctrlKey || event.altKey || !NAV_KEYS.has(key)) return
    event.preventDefault()
    const index = key === 'Home' ? 0 : key === 'End' ? notes.length - 1
      : launcherIndex(activeIndex, notes.length, key)
    const tab = list.current?.children.item(index)
    const target = notes[index]
    if (tab instanceof HTMLElement && target) activate(tab, target.id)
  }

  return (
    <div className="issue-strip">
      <div className="issue-strip-inner">
        <div className="issue-strip-head">
          <span className="issue-strip-kicker">{t('issues.strip.kicker')}</span>
          <span className="issue-strip-count">{activeIndex + 1} / {notes.length}</span>
          {notes.length > 1 && (
            <div className="issue-strip-arrows">
              <button type="button" className="tool-icon" title={t('issues.strip.prevTitle')} aria-label={t('issues.strip.prevAria')}
                disabled={activeIndex <= 0} onClick={() => step(-1)}><ChevronLeft /></button>
              <button type="button" className="tool-icon" title={t('issues.strip.nextTitle')} aria-label={t('issues.strip.nextAria')}
                disabled={activeIndex >= notes.length - 1} onClick={() => step(1)}><ChevronRight /></button>
            </div>
          )}
        </div>
        <div ref={list} className="issue-tabs" role="tablist" aria-label={t('issues.strip.tabsAria')} onKeyDown={navigate}>
          {notes.map((note, index) => {
            const title = (note.threadId ? sources.get(note.threadId)?.title : undefined) || t('issues.content.sourceDeleted')
            const label = t(note.kind === 'selection' ? 'issues.strip.selectionLabel' : 'issues.strip.answerLabel', { num: index + 1 })
            const description = label + ' · ' + title + (note.hasVisuals ? ' · ' + t('issues.strip.withDashboard') : '')
            return (
              <button key={note.id} id={'issueTab-' + note.id} role="tab" aria-controls="issueReader"
                title={description} aria-label={description} aria-selected={selected === note.id}
                tabIndex={selected === note.id ? 0 : -1} onClick={event => activate(event.currentTarget, note.id)}>
                <Thumbnail note={note} title={title} index={index} />
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
