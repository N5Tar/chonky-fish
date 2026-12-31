import React, { useMemo, useRef, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowUpRight, ChartColumn, ListTree, MessageSquare, TextQuote, Trash2 } from 'lucide-react'
import { t, useLocale } from '../i18n.ts'
import { MessageBody } from './markdown/message.tsx'
import { responseTime } from './algorithms/response.ts'
import { extractIssueHeadings, type IssueHeading } from './algorithms/issue-digest.ts'
import { workspacePath } from './workspace-path.ts'

const MAX_OUTLINE_HEADINGS = 8

export interface IssueVisuals {
  readonly before?: readonly string[]
  readonly after?: readonly string[]
}

export interface IssueContentNote {
  readonly id?: number
  readonly threadId?: string | null
  readonly kind?: string
  readonly text: string
  readonly createdAt?: string
  readonly hasVisuals?: boolean
  readonly visuals?: IssueVisuals | null
}

export interface IssueSourceProject {
  readonly id: string
  readonly name?: string
  readonly path?: string
  readonly scratch?: boolean
  readonly unavailable?: boolean
}

export interface IssueSourceThread {
  readonly id: string
  readonly projectId: string
  readonly title?: string
  readonly isDraft?: boolean
  readonly status: string
  readonly settledAt?: string | null
  readonly worktreePath?: string
  readonly worktreeUnavailable?: boolean
  readonly worktreeCleaned?: boolean
}

export interface IssueSourceDraft {
  readonly id: string
  readonly title?: string
}

export interface IssueSourcesInput {
  readonly state: {
    readonly projects?: readonly IssueSourceProject[]
    readonly threads?: readonly IssueSourceThread[]
  }
  readonly drafts?: readonly IssueSourceDraft[]
}

export interface IssueSourceEntry {
  readonly thread: IssueSourceThread
  readonly title: string
  readonly project: string | undefined
  readonly cwd: string | undefined
}

export interface IssueVisualsRequest {
  readonly action: 'visuals'
  readonly issueId: number
  readonly noteId: number
}

export type IssueReadFn = (input: IssueVisualsRequest) => Promise<unknown>

interface VisualState {
  readonly visuals: IssueVisuals | null
  readonly error: string
}

const EMPTY_VISUAL: VisualState = { visuals: null, error: '' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function errorMessage(error: unknown): string {
  if (isRecord(error) && typeof error.message === 'string') return error.message
  return ''
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function readVisualsPayload(data: unknown): IssueVisuals | null {
  if (!isRecord(data) || !isRecord(data.visuals)) return null
  const before = isStringList(data.visuals.before) ? data.visuals.before : undefined
  const after = isStringList(data.visuals.after) ? data.visuals.after : undefined
  return { before, after }
}

function hasWorkVisualBridge(): boolean {
  const wk = (window as { webkit?: { messageHandlers?: { workVisual?: unknown } } }).webkit
  return Boolean(wk?.messageHandlers?.workVisual)
}

function createVisualSubscription(read: IssueReadFn, issueId: number, noteId: number) {
  let state: VisualState = EMPTY_VISUAL
  const listeners = new Set<() => void>()
  let active = false
  let seq = 0

  const emit = () => {
    for (const listener of listeners) listener()
  }

  return {
    getSnapshot: (): VisualState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      if (!active) {
        active = true
        const currentSeq = ++seq
        Promise.resolve()
          .then(() => read({ action: 'visuals', issueId, noteId }))
          .then(
            data => {
              if (currentSeq !== seq) return
              state = { visuals: readVisualsPayload(data), error: '' }
              emit()
            },
            err => {
              if (currentSeq !== seq) return
              state = { visuals: null, error: errorMessage(err) }
              emit()
            },
          )
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          active = false
          seq += 1
          state = EMPTY_VISUAL
        }
      }
    },
  }
}

const noopSubscribe = () => () => {}
const getEmptyVisual = (): VisualState => EMPTY_VISUAL

// Shared answers can come from several projects. Never resolve a missing
// source against the thread that happens to be open behind the issue.
export function issueSources({ state, drafts }: IssueSourcesInput): Map<string, IssueSourceEntry> {
  const projectList = Array.isArray(state.projects) ? state.projects : []
  const threadList = Array.isArray(state.threads) ? state.threads : []
  const draftList = Array.isArray(drafts) ? drafts : []
  const projects = new Map(projectList.map(p => [p.id, p]))
  const draftTitles = new Map(draftList.map(d => [d.id, d.title]))
  const fallbackTitle = t('header.newSession')
  return new Map(threadList.map(thread => {
    const project = projects.get(thread.projectId)
    const title = thread.isDraft ? (draftTitles.get(thread.id) || fallbackTitle) : (thread.title || '')
    const unavailable = project?.unavailable || thread.worktreeUnavailable || thread.worktreeCleaned
    return [thread.id, {
      thread,
      title,
      project: project?.name,
      cwd: unavailable ? undefined : workspacePath(project, thread),
    }]
  }))
}

export interface IssueContentProps {
  readonly note: IssueContentNote
  readonly issueId: number
  readonly read: IssueReadFn
  readonly cwd?: string
}

export function IssueContent({ note, issueId, read, cwd }: IssueContentProps) {
  useLocale()
  const enabled = hasWorkVisualBridge()
  const shouldLoad = Boolean(note.hasVisuals && !note.visuals && enabled && note.id !== undefined)
  const noteId = note.id ?? -1
  const store = useMemo(
    () => (shouldLoad ? createVisualSubscription(read, issueId, noteId) : null),
    [shouldLoad, read, issueId, noteId],
  )
  const loaded = useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getSnapshot : getEmptyVisual,
    getEmptyVisual,
  )
  // A selection is already rendered text. Never interpret a selected fragment
  // of code as a document, or retrieve the surrounding answer.
  if (note.kind === 'selection') return <div className="issue-excerpt" dir="auto">{note.text}</div>
  const attached = note.visuals || loaded.visuals
  const charts = (items: readonly string[] | undefined) => enabled && items?.map((text, i) => (
    <div className="message" key={i}>
      <MessageBody message={{ role: 'visual', text }} cwd={cwd} actions={undefined} readOnly />
    </div>
  ))
  return (
    <div className="issue-answer">
      {(note.hasVisuals || note.visuals) && !enabled && <small>{t('issues.content.visualsDisabled')}</small>}
      {note.hasVisuals && enabled && !attached && <small>{loaded.error || t('issues.content.loadingCharts')}</small>}
      {charts(attached?.before)}
      <div className="message"><MessageBody message={{ role: 'assistant', text: note.text }} cwd={cwd} actions={undefined} readOnly /></div>
      {charts(attached?.after)}
    </div>
  )
}

export interface IssueNoteProps {
  readonly note: IssueContentNote
  readonly source?: IssueSourceEntry
  readonly issueId: number
  readonly read: IssueReadFn
  readonly jump?: (thread: IssueSourceThread) => void
  readonly remove?: () => void
  readonly showOutline?: boolean
}

export function IssueNote({ note, source, issueId, read, jump, remove, showOutline = false }: IssueNoteProps) {
  useLocale()
  const time = responseTime(note.createdAt)
  const article = useRef<HTMLElement | null>(null)
  const Icon = note.kind === 'selection' ? TextQuote : MessageSquare
  const headings = useMemo(
    () => (showOutline && note.kind === 'answer' ? extractIssueHeadings(note.text, MAX_OUTLINE_HEADINGS) : []),
    [showOutline, note.kind, note.text],
  )
  const hasToc = showOutline && note.kind === 'answer' && (headings.length >= 2 || (Boolean(note.hasVisuals) && headings.length >= 1))

  function scrollToSection(item: 'visual' | IssueHeading) {
    const root = article.current
    if (!root) return
    const behavior: ScrollBehavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    if (item === 'visual') {
      root.querySelector('.visual-card, .visual-loading')?.scrollIntoView({ block: 'start', behavior })
      return
    }
    const nodes = [...root.querySelectorAll('.chat-markdown :is(h1, h2, h3, h4)')]
    const target = nodes.find(el => (el.textContent || '').replace(/\s+/g, ' ').trim() === item.title) || nodes[item.index]
    target?.scrollIntoView({ block: 'start', behavior })
  }

  return (
    <article className="issue-note" ref={article}>
      <header className="issue-source">
        <Icon className="issue-kind" aria-label={t(note.kind === 'selection' ? 'issues.content.selection' : 'issues.content.fullAnswer')} />
        {source && jump
          ? (
            <button className="issue-origin" title={t('issues.content.openSession', { title: source.title })} onClick={() => jump(source.thread)}>
              <span className="truncate">{source.title}</span><ArrowUpRight aria-hidden="true" />
            </button>
          )
          : <span className="issue-origin"><span className="truncate">{source?.title || t('issues.content.sourceDeleted')}</span></span>}
        {source?.project && <span className="issue-project truncate">{source.project}</span>}
        {time && <time title={time.title} dateTime={note.createdAt}>{time.text}</time>}
        {remove && (
          <button type="button" className="tool-icon issue-remove" onClick={remove}
            title={t('issues.content.removeItem')} aria-label={t('issues.content.removeItem')}>
            <Trash2 aria-hidden="true" />
          </button>
        )}
      </header>
      {hasToc && (
        <nav className="issue-outline" aria-label={t('issues.content.outlineAria')}>
          <span className="issue-outline-label"><ListTree aria-hidden="true" />{t('issues.content.outlineLabel')}</span>
          {note.hasVisuals && (
            <button type="button" className="issue-outline-chip is-visual" onClick={() => scrollToSection('visual')}>
              <ChartColumn aria-hidden="true" />{t('issues.content.dashboard')}
            </button>
          )}
          {headings.map(item => (
            <button type="button" key={item.index} className="issue-outline-chip"
              title={item.title} onClick={() => scrollToSection(item)}>
              <span className="truncate">{item.title}</span>
            </button>
          ))}
        </nav>
      )}
      <IssueContent note={note} issueId={issueId} read={read} cwd={source?.cwd} />
    </article>
  )
}

export interface IssueReferenceDocument {
  readonly id: number
  readonly notes: readonly IssueContentNote[]
}

export function mountIssueReference(
  content: Element,
  issue: IssueReferenceDocument,
  sources: ReadonlyMap<string, IssueSourceEntry>,
  read: IssueReadFn,
): () => void {
  const root = createRoot(content)
  root.render(issue.notes.map((note, index) => (
    <IssueNote key={note.id ?? index} note={note}
      source={note.threadId ? sources.get(note.threadId) : undefined} issueId={issue.id} read={read} />
  )))
  return () => root.unmount()
}
