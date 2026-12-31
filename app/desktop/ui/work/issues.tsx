import React, { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createPortal } from 'react-dom'
import {
  ArrowLeft, ArrowLeftRight, ArrowUpRight, Check, ChevronDown, ChevronRight, CircleDashed,
  Link2, MessageSquare, PanelLeft, Pencil, Plus, Trash2, Unlink, X,
} from 'lucide-react'
import { currentLocale, t, useLocale } from '../i18n.ts'
import { get, statusLabel, type AssistantTextSelector } from './timeline.ts'
import {
  IssueContent,
  IssueNote,
  issueSources,
  type IssueContentNote,
  type IssueReadFn,
  type IssueSourceDraft,
  type IssueSourceEntry,
  type IssueSourceProject,
  type IssueSourceThread,
  type IssueVisuals,
} from './issue-content.tsx'
import { IssueStrip, type IssueStripNote } from './issue-strip.tsx'

declare const __WORK_TITLE_CHARS__: number

interface IssueItem {
  readonly id: number
  readonly title: string
  readonly count: number
  readonly threadIds: readonly string[]
}

interface IssueViewState {
  readonly issues?: readonly IssueItem[]
  readonly projects?: readonly IssueSourceProject[]
  readonly threads?: readonly IssueSourceThread[]
}

interface IssueWorkView {
  readonly ready: boolean
  readonly thread?: IssueSourceThread | null
  readonly drafts?: readonly IssueSourceDraft[]
  readonly state: IssueViewState
}

interface IssueWorkspace {
  view(): IssueWorkView
  issues(input: Record<string, unknown>, sourceId?: string): Promise<unknown>
}

interface IssueControllerOptions {
  readonly render: () => void
  readonly beforePage: () => void
  readonly jump: (thread: IssueSourceThread) => void
  readonly drawer: (open: boolean) => void
}

type IssueDialogAction = 'create' | 'rename' | 'delete' | 'remove' | 'unlink' | 'publish'

interface IssuePrompt {
  readonly action: IssueDialogAction
  readonly issue?: IssueItem
  readonly note?: IssueStripNote
  readonly threadId?: string
  readonly text?: string
  readonly messageId?: string
  readonly selection?: AssistantTextSelector
}

interface IssuePreviewPayload {
  readonly visuals?: IssueVisuals | null
  readonly text?: string
  readonly kind?: string
}

interface IssuePageState {
  readonly issueId: number | null
  readonly notes: readonly IssueStripNote[] | undefined
  readonly selected: number | undefined
  readonly error: string
}

interface IssueSnapshot {
  readonly sourceId: string | undefined
  readonly pageId: number | null
  readonly locale: string
  readonly needsSources: boolean
  readonly items: readonly IssueItem[]
  readonly drafts: readonly IssueSourceDraft[] | undefined
  readonly projects: readonly IssueSourceProject[] | undefined
  readonly threads: readonly IssueSourceThread[] | undefined
}

const EMPTY_SOURCES: ReadonlyMap<string, IssueSourceEntry> = new Map()
const EMPTY_PAGE: IssuePageState = { issueId: null, notes: undefined, selected: undefined, error: '' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function errorMessage(error: unknown): string {
  if (isRecord(error) && typeof error.message === 'string') return error.message
  return ''
}

function isIssueStripNote(value: unknown): value is IssueStripNote {
  return isRecord(value) && typeof value.id === 'number' && typeof value.text === 'string'
}

function parseNotes(data: unknown): IssueStripNote[] | null {
  if (!isRecord(data) || !Array.isArray(data.notes) || !data.notes.every(isIssueStripNote)) return null
  return data.notes
}

function readPreview(data: unknown): IssuePreviewPayload {
  if (!isRecord(data)) return {}
  const preview: { visuals?: IssueVisuals | null; text?: string; kind?: string } = {}
  if (isRecord(data.visuals)) {
    const before = Array.isArray(data.visuals.before) && data.visuals.before.every(x => typeof x === 'string')
      ? data.visuals.before : undefined
    const after = Array.isArray(data.visuals.after) && data.visuals.after.every(x => typeof x === 'string')
      ? data.visuals.after : undefined
    preview.visuals = { before, after }
  } else if (data.visuals === null) {
    preview.visuals = null
  }
  if (typeof data.text === 'string') preview.text = data.text
  if (typeof data.kind === 'string') preview.kind = data.kind
  return preview
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function sameItems(a: readonly IssueItem[], b: readonly IssueItem[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x.id !== y.id || x.title !== y.title || x.count !== y.count || !sameStringArray(x.threadIds, y.threadIds)) {
      return false
    }
  }
  return true
}

function sameDrafts(a: readonly IssueSourceDraft[] | undefined, b: readonly IssueSourceDraft[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i].id !== b[i].id || a[i].title !== b[i].title) return false
  return true
}

function sameProjects(a: readonly IssueSourceProject[] | undefined, b: readonly IssueSourceProject[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x.id !== y.id || x.name !== y.name || x.path !== y.path || x.scratch !== y.scratch || x.unavailable !== y.unavailable) {
      return false
    }
  }
  return true
}

function sameThreads(a: readonly IssueSourceThread[] | undefined, b: readonly IssueSourceThread[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (
      x.id !== y.id || x.projectId !== y.projectId || x.title !== y.title || x.isDraft !== y.isDraft ||
      x.status !== y.status || x.settledAt !== y.settledAt || x.worktreePath !== y.worktreePath ||
      x.worktreeUnavailable !== y.worktreeUnavailable || x.worktreeCleaned !== y.worktreeCleaned
    ) return false
  }
  return true
}

function sameSnapshot(prev: IssueSnapshot | null, next: IssueSnapshot): boolean {
  if (!prev) return false
  if (
    prev.sourceId !== next.sourceId || prev.pageId !== next.pageId ||
    prev.locale !== next.locale || prev.needsSources !== next.needsSources
  ) return false
  if (!sameItems(prev.items, next.items)) return false
  if (!next.needsSources) return true
  return sameDrafts(prev.drafts, next.drafts) && sameProjects(prev.projects, next.projects) && sameThreads(prev.threads, next.threads)
}

interface IssueListProps {
  readonly items: readonly IssueItem[]
  readonly page: IssueItem | null
  readonly open: (id: number) => void
  readonly create: () => void
}

function IssueList({ items, page, open, create }: IssueListProps) {
  useLocale()
  const [folded, fold] = useState(false)
  return (
    <>
      <div className="issue-group">
        <button className="inbox-heading" aria-expanded={!folded} onClick={() => fold(!folded)}>
          {t('issues.heading')}<span>{items.length}</span><ChevronDown />
        </button>
        <button className="tool-icon" aria-label={t('issues.create')} title={t('issues.create')}
          onClick={() => { fold(false); create() }}><Plus /></button>
      </div>
      {!folded && (
        <div className="issue-list">
          {items.map(item => (
            <button className="issue-row" key={item.id} title={item.title} data-issue-id={item.id}
              aria-current={page?.id === item.id ? 'page' : undefined} onClick={() => open(item.id)}>
              <span className="issue-number">#{item.id}</span>
              <span className="truncate">{item.title}</span><small>{item.threadIds.length}</small>
            </button>
          ))}
        </div>
      )}
    </>
  )
}

interface IssuePanelProps {
  readonly issues: readonly IssueItem[]
  readonly threadId: string
  readonly issue: IssueItem | undefined
  readonly open: (id: number) => void
  readonly ask: (request: IssuePrompt) => void
  readonly run: (input: Record<string, unknown>, threadId?: string) => Promise<void>
}

function IssuePanel({ issues, threadId, issue, open, ask, run }: IssuePanelProps) {
  useLocale()
  const [menu, setMenu] = useState<'' | 'current' | 'list'>('')
  const toggle = useRef<HTMLButtonElement | null>(null)
  const label = issue ? '#' + issue.id + ' ' + issue.title : ''
  const popoverRef = useCallback((node: HTMLElement | null) => {
    if (!node) return
    const dismiss = (event: Event) => {
      const panelEl = get('issuePanel')
      if (!panelEl || (event.target instanceof Node && !panelEl.contains(event.target))) setMenu('')
    }
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      setMenu('')
      toggle.current?.focus()
    }
    document.addEventListener('keydown', key, true)
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('focusin', dismiss, true)
    return () => {
      document.removeEventListener('keydown', key, true)
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('focusin', dismiss, true)
    }
  }, [])

  function choose(value: IssueItem) {
    setMenu('')
    if (value.id !== issue?.id) void run({ action: 'link', issueId: value.id }, threadId)
  }

  function configure(action: 'create' | 'unlink') {
    setMenu('')
    ask({ action, issue, threadId })
  }

  return (
    <>
      <div className="issue-pill">
        {issue && (
          <button onClick={() => open(issue.id)} title={label}>
            <span className="issue-number">#{issue.id}</span><span className="truncate">{issue.title}</span>
          </button>
        )}
        <button ref={toggle} aria-label={t(issue ? 'issues.manageLink' : 'issues.link')} aria-expanded={Boolean(menu)}
          aria-haspopup="dialog" onClick={() => setMenu(menu ? '' : issue ? 'current' : 'list')}>
          {issue ? <ChevronDown /> : <><Link2 />{t('issues.link')}</>}
        </button>
      </div>
      {menu && (
        <section ref={popoverRef} className="issue-popover" role="dialog" aria-label={t('issues.link')}>
          {menu === 'current' && issue ? (
            <>
              <button className="issue-summary" onClick={() => open(issue.id)}>
                <strong className="truncate">{label}</strong><ArrowUpRight />
                <small>{t('issues.summaryCounts', { notes: issue.count, threads: issue.threadIds.length })}</small>
              </button>
              <hr /><button onClick={() => setMenu('list')}><ArrowLeftRight />{t('issues.changeLink')}<ChevronRight /></button>
            </>
          ) : (
            <>
              {issue ? <button onClick={() => setMenu('current')}><ArrowLeft />{t('issues.changeLink')}</button> : <small>{t('issues.link')}</small>}
              <div className="issue-list">
                {issues.map(item => (
                  <button key={item.id} data-link-issue={item.id} title={item.title} onClick={() => choose(item)}>
                    <span className="issue-number">#{item.id}</span><span className="truncate">{item.title}</span>
                    {item.id === issue?.id && <Check />}
                  </button>
                ))}
              </div>
            </>
          )}
          <button onClick={() => configure('create')}><Plus />{t('issues.createAndLink')}</button>
          {menu === 'current' && <><hr /><button onClick={() => configure('unlink')}><Unlink />{t('issues.unlink')}</button></>}
        </section>
      )}
    </>
  )
}

interface IssueSessionsProps {
  readonly ids: readonly string[]
  readonly sources: ReadonlyMap<string, IssueSourceEntry>
  readonly origin: string | null | undefined
  readonly jump: (thread: IssueSourceThread) => void
}

function IssueSessions({ ids, sources, origin, jump }: IssueSessionsProps) {
  useLocale()
  const list = useRef<HTMLDivElement | null>(null)
  const originIndex = origin ? ids.indexOf(origin) : -1
  useLayoutEffect(() => {
    const container = list.current
    const current = container?.querySelector('[data-source=true]')
    if (!container || !current) return
    const reveal = () => current.scrollIntoView({ block: 'nearest' })
    const resize = new ResizeObserver(reveal)
    resize.observe(container)
    reveal()
    return () => resize.disconnect()
  }, [origin, originIndex])

  return (
    <aside className="dt-card issue-sessions" aria-label={t('issues.linkedSessions')}>
      <section>
        <h4><span>{t('issues.linkedSessions')}</span><span className="issue-session-count">{ids.length}</span></h4>
        <div ref={list} className="issue-session-list">
          {!ids.length && <small>{t('issues.sessionsEmpty')}</small>}
          {ids.map(id => {
            const source = sources.get(id)
            const thread = source?.thread
            if (!source || !thread) return null
            const isSource = id === origin
            const running = thread.status === 'running'
            const status = thread.settledAt ? t('sidebar.group.settled') : statusLabel[thread.status]
            const subtitle = [source.project, status].filter(Boolean).join(' · ')
            return (
              <button className="issue-link" key={id} data-source={isSource} data-running={running || undefined}
                onClick={() => jump(thread)} title={source.title + (subtitle ? ' · ' + subtitle : '')}>
                <span className="issue-link-icon" aria-hidden="true">
                  {running ? <CircleDashed /> : <MessageSquare />}
                </span>
                <span className="dt-server">
                  <span className="issue-link-title"><span className="truncate">{source.title}</span>{isSource && <em>{t('issues.sourceBadge')}</em>}</span>
                  <span className="truncate">{subtitle}</span>
                </span>
                <ChevronRight aria-hidden="true" />
              </button>
            )
          })}
        </div>
      </section>
    </aside>
  )
}

interface IssuePageProps {
  readonly issue: IssueItem
  readonly sources: ReadonlyMap<string, IssueSourceEntry>
  readonly pageState: IssuePageState
  readonly selectNote: (id: number) => void
  readonly retryRead: () => void
  readonly read: IssueReadFn
  readonly close: () => void
  readonly ask: (request: IssuePrompt) => void
  readonly jump: (thread: IssueSourceThread) => void
  readonly drawer: (open: boolean) => void
}

function IssuePage({ issue, sources, pageState, selectNote, retryRead, read, close, ask, jump, drawer }: IssuePageProps) {
  useLocale()
  const { notes, selected, error } = pageState
  const content = useRef<HTMLDivElement | null>(null)
  const reader = useRef<HTMLDivElement | null>(null)
  const note = notes?.find(item => item.id === selected)
  const totalNotes = notes ? notes.length : issue.count
  useLayoutEffect(() => { if (reader.current) reader.current.scrollTop = 0 }, [selected])
  useLayoutEffect(() => {
    // Splitting the page rewraps everything above the clicked link. Hold its
    // position through chart resizes until the reader scrolls elsewhere.
    const page = reader.current
    const body = content.current
    if (!page || !body) return
    let anchor: Element | null = null
    let top = 0
    let scroll = 0
    let adjusting = false
    function remember(event: Event) {
      anchor = event.target instanceof Element
        ? event.target.closest('a[href]:not([href^="#"]), button[data-preview-href]')
        : null
      if (!anchor || !page) return
      top = anchor.getBoundingClientRect().top
      scroll = page.scrollTop
    }
    function release() {
      if (!adjusting && page && page.scrollTop !== scroll) anchor = null
    }
    const resize = new ResizeObserver(() => {
      if (!anchor?.isConnected || !page.clientWidth) return
      adjusting = true
      page.scrollTop += anchor.getBoundingClientRect().top - top
      scroll = page.scrollTop
      adjusting = false
    })
    resize.observe(body)
    page.addEventListener('click', remember, true)
    page.addEventListener('wheel', release, { passive: true })
    page.addEventListener('touchmove', release, { passive: true })
    page.addEventListener('keydown', release, true)
    return () => {
      resize.disconnect()
      page.removeEventListener('click', remember, true)
      page.removeEventListener('wheel', release)
      page.removeEventListener('touchmove', release)
      page.removeEventListener('keydown', release, true)
    }
  }, [])

  return (
    <>
      <header className="issue-page-bar">
        <button className="tool-icon issue-nav" aria-label={t('issues.navAria')} onClick={() => drawer(true)}><PanelLeft /></button>
        <span className="issue-badge"><span className="issue-number">{t('issues.badge', { id: issue.id })}</span></span>
        <div className="issue-heading">
          <h1 className="truncate" title={issue.title}>{issue.title}</h1>
          <button className="tool-icon" title={t('issues.rename')} aria-label={t('issues.rename')} onClick={() => ask({ action: 'rename', issue })}><Pencil /></button>
          <button className="tool-icon" title={t('issues.delete')} aria-label={t('issues.delete')} onClick={() => ask({ action: 'delete', issue })}><Trash2 /></button>
        </div>
        <span className="issue-meta-pill" aria-hidden="true">{t('issues.metaPill', { notes: totalNotes, threads: issue.threadIds.length })}</span>
        <button className="tool-icon issue-close" title={t('issues.backToWorkbench')} aria-label={t('issues.backToWorkbench')} onClick={close}><X /></button>
      </header>
      <div className="issue-stage">
        {note && notes && <IssueStrip notes={notes} sources={sources} selected={selected} select={selectNote} />}
        <div className="issue-reader" ref={reader} id="issueReader" role={note ? 'tabpanel' : undefined}
          aria-labelledby={note ? 'issueTab-' + selected : undefined} tabIndex={note ? 0 : undefined}>
          <div className={'issue-sheet' + (!note ? ' is-empty' : '')}>
            <div className="issue-page-content" ref={content}>
              {error
                ? <div className="issue-empty-state" role="alert">{error} <button className="cf-btn is-ghost is-sm" onClick={retryRead}>{t('composer.retry')}</button></div>
                : !notes ? <div className="issue-empty-state"><small>{t('issues.loading')}</small></div>
                : !note ? <div className="issue-empty-state"><strong>{t('issues.emptyTitle')}</strong><small>{t('issues.emptyHint')}</small></div>
                : (
                  <IssueNote key={note.id} note={note} source={note.threadId ? sources.get(note.threadId) : undefined}
                    showOutline issueId={issue.id} read={read} jump={jump} remove={() => ask({ action: 'remove', issue, note })} />
                )}
            </div>
          </div>
        </div>
        <IssueSessions ids={issue.threadIds} sources={sources} origin={note?.threadId} jump={jump} />
      </div>
    </>
  )
}

const VERB_KEYS: Readonly<Record<IssueDialogAction, string>> = {
  create: 'issues.dialog.verbCreate',
  rename: 'issues.dialog.verbRename',
  delete: 'issues.dialog.verbDelete',
  remove: 'issues.dialog.verbRemove',
  unlink: 'issues.dialog.verbUnlink',
  publish: 'issues.dialog.verbPublish',
}

interface IssueDialogProps {
  readonly prompt: IssuePrompt
  readonly preview: IssuePreviewPayload | null
  readonly previewError: string
  readonly submit: (input: Record<string, unknown>, threadId?: string) => Promise<void>
  readonly cancel: () => void
  readonly pending: boolean
  readonly error: string | null
  readonly read: IssueReadFn
  readonly cwd?: string
}

function IssueDialog({ prompt, preview, previewError, submit, cancel, pending, error, read, cwd }: IssueDialogProps) {
  useLocale()
  const { action, issue, note, threadId, text, messageId, selection } = prompt
  const ref = useRef<HTMLDialogElement | null>(null)
  const name = useRef<HTMLInputElement | null>(null)
  const isName = action === 'create' || action === 'rename'
  const needsPreview = action === 'publish' && !selection
  const target = issue ? '#' + issue.id + ' ' + issue.title : ''
  const heading = action === 'create' ? t(threadId ? 'issues.createAndLink' : 'issues.create')
    : action === 'rename' ? t('issues.rename')
    : action === 'publish' ? t('issues.dialog.publishHeading', { target })
    : action === 'unlink' ? t('issues.dialog.unlinkHeading', { target })
    : action === 'remove' ? t('issues.dialog.removeHeading')
    : t('issues.dialog.deleteHeading', { target })

  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    dialog.showModal()
    name.current?.select()
    return () => dialog.close()
  }, [])

  function confirm(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (needsPreview && !preview) return
    const input: Record<string, unknown> = { action }
    if (action !== 'create' && issue) input.issueId = issue.id
    if (isName && name.current) {
      const title = name.current.value.trim()
      if (!title) { name.current.focus(); return }
      input.title = title
    }
    if (action === 'remove' && note) input.noteId = note.id
    if (action === 'publish') Object.assign(input, { messageId, ...(selection && { selection }) })
    void submit(input, threadId)
  }

  const previewNote: IssueContentNote | null = note || (issue ? {
    text: preview?.text ?? text ?? '',
    kind: selection ? 'selection' : (preview?.kind ?? 'answer'),
    ...(preview && 'visuals' in preview ? { visuals: preview.visuals } : {}),
  } : null)

  return (
    <dialog ref={ref} className="issue-dialog" aria-label={heading}
      onClose={e => { if (e.target === ref.current && !pending) cancel() }}
      onCancel={e => { if (e.target === ref.current) { e.preventDefault(); if (!pending) cancel() } }}>
      <form onSubmit={confirm}>
        <h2>{heading}</h2>
        {isName && (
          <input ref={name} aria-label={t('issues.dialog.nameLabel')} placeholder={t('issues.dialog.nameLabel')}
            required maxLength={__WORK_TITLE_CHARS__} defaultValue={action === 'rename' ? issue?.title ?? '' : ''} disabled={pending} />
        )}
        {action === 'unlink' && <p>{t('issues.dialog.unlinkHint')}</p>}
        {action === 'delete' && <p>{t('issues.dialog.deleteHint')}</p>}
        {(action === 'publish' || action === 'remove') && (
          <div className="issue-preview">
            {needsPreview && !preview ? previewError || t('issues.dialog.loadingAnswer')
              : issue && previewNote && <IssueContent cwd={cwd} issueId={issue.id} read={read} note={previewNote} />}
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" className="cf-btn is-ghost is-sm" onClick={cancel} disabled={pending}>{t('issues.dialog.cancel')}</button>
          <button type="submit" className="cf-btn is-primary is-sm" disabled={pending || (needsPreview && !preview)}>
            {pending ? t('issues.dialog.pending') : t(VERB_KEYS[action])}
          </button>
        </footer>
      </form>
    </dialog>
  )
}

// Keep the conversation mounted while viewing an issue. Its timeline owns
// scroll anchors, drafts and any active turn; this page only navigates to it.
export function createIssues(workspace: IssueWorkspace, { render, beforePage, jump, drawer }: IssueControllerOptions) {
  const list = get('issueList')
  const panel = get('issuePanel')
  const page = get('issuePage')
  let root: Root | null = null
  let pageId: number | null = null
  let sourceId: string | undefined
  let ownerId: number | undefined
  let prompt: IssuePrompt | null = null
  let pending: Record<string, unknown> | null = null
  let error: string | null = null
  let notice: string | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let snapshot: IssueSnapshot | null = null
  let preview: IssuePreviewPayload | null = null
  let previewError = ''
  let previewSeq = 0
  let pageSeq = 0
  let pageMeta: { issueId: number; count: number } | null = null
  let pageState: IssuePageState = EMPTY_PAGE

  const readIssues: IssueReadFn = input => workspace.issues({ ...input })

  function redraw() {
    snapshot = null
    sync(workspace.view())
  }

  function resetPage() {
    pageSeq += 1
    pageMeta = null
    pageState = EMPTY_PAGE
  }

  function loadPage(issueId: number, count: number) {
    const seq = ++pageSeq
    pageMeta = { issueId, count }
    pageState = pageState.issueId === issueId
      ? { ...pageState, error: '' }
      : { issueId, notes: undefined, selected: undefined, error: '' }
    let request: Promise<unknown>
    try {
      request = workspace.issues({ action: 'read', issueId })
    } catch (e) {
      pageState = { issueId, notes: undefined, selected: undefined, error: errorMessage(e) }
      return
    }
    request.then(data => {
      if (seq !== pageSeq || pageId !== issueId) return
      const notes = parseNotes(data)
      if (!notes) {
        pageState = { issueId, notes: undefined, selected: undefined, error: t('issues.ref.readFailed') }
        redraw()
        return
      }
      // Keep the same item on refresh. After removal prefer its next neighbor.
      const prevNotes = pageState.issueId === issueId ? pageState.notes : undefined
      const prevSelected = pageState.issueId === issueId ? pageState.selected : undefined
      const index = prevNotes?.findIndex(item => item.id === prevSelected) ?? 0
      const current = notes.find(item => item.id === prevSelected) ?? notes[Math.max(0, index)] ?? notes.at(-1)
      pageState = { issueId, notes, selected: current?.id, error: '' }
      redraw()
    }, e => {
      if (seq !== pageSeq || pageId !== issueId) return
      pageState = { issueId, notes: undefined, selected: undefined, error: errorMessage(e) }
      redraw()
    })
  }

  function selectNote(id: number) {
    if (pageState.selected === id) return
    pageState = { ...pageState, selected: id }
    redraw()
  }

  function retryRead() {
    if (!pageMeta) return
    loadPage(pageMeta.issueId, pageMeta.count)
    redraw()
  }

  function loadPreview(request: IssuePrompt) {
    const seq = ++previewSeq
    preview = null
    previewError = ''
    if (request.action !== 'publish' || request.selection || !request.issue) return
    let call: Promise<unknown>
    try {
      call = workspace.issues({ action: 'preview', issueId: request.issue.id, messageId: request.messageId }, request.threadId)
    } catch (e) {
      previewError = errorMessage(e)
      return
    }
    call.then(data => {
      if (seq !== previewSeq || prompt !== request) return
      preview = readPreview(data)
      redraw()
    }, e => {
      if (seq !== previewSeq || prompt !== request) return
      previewError = errorMessage(e)
      redraw()
    })
  }

  function cancel() {
    clearTimeout(timer)
    previewSeq += 1
    preview = null
    previewError = ''
    prompt = null
    pending = null
    error = null
    notice = null
  }

  function open(id: number | null) {
    cancel()
    if (id !== pageMeta?.issueId) resetPage()
    if (id) beforePage()
    pageId = id
    get('issueReader')?.scrollTo(0, 0)
    render()
  }

  function ask(request: IssuePrompt) {
    if (pending) return
    cancel()
    prompt = request
    loadPreview(request)
    redraw()
  }

  function notify(text: string) {
    notice = text
    clearTimeout(timer)
    timer = setTimeout(() => { notice = null; redraw() }, 3200)
  }

  async function run(input: Record<string, unknown>, threadId?: string) {
    if (pending) return
    const op = pending = input
    error = null
    redraw()
    try {
      const data = await workspace.issues(input, threadId)
      if (op !== pending) return
      previewSeq += 1
      preview = null
      previewError = ''
      prompt = null
      if (input.action === 'create' && !threadId && isRecord(data) && typeof data.id === 'number') {
        open(data.id)
        return
      }
      if (input.action === 'publish') notify(t('issues.publishedNotice', { id: String(input.issueId ?? '') }))
    } catch (e) {
      if (op !== pending) return
      const msg = errorMessage(e)
      if (prompt) error = msg
      else notify(msg)
    } finally {
      if (op === pending) { pending = null; redraw() }
    }
  }

  function sync(view: IssueWorkView) {
    if (!list || !panel || !page) return
    const { thread, state, ready } = view
    const items = ready ? state.issues : undefined
    if (!root && !items) return
    const issue = items?.find(item => thread?.id !== undefined && item.threadIds.includes(thread.id))
    const active = pageId !== null ? items?.find(item => item.id === pageId) : undefined
    if (!items || sourceId !== thread?.id || ownerId !== issue?.id || (pageId !== null && !active)) cancel()
    if (!active || sourceId !== thread?.id) {
      if (pageId !== null || pageMeta !== null) resetPage()
      pageId = null
    }
    sourceId = thread?.id
    ownerId = issue?.id
    // Streaming messages and tool output don't affect the issue index.
    const needsSources = Boolean(pageId !== null || prompt?.note || prompt?.threadId)
    const nextSnapshot: IssueSnapshot | null = items ? {
      sourceId,
      pageId,
      locale: currentLocale(),
      needsSources,
      items,
      drafts: needsSources ? view.drafts : undefined,
      projects: needsSources ? state.projects : undefined,
      threads: needsSources ? state.threads : undefined,
    } : null
    if (nextSnapshot && sameSnapshot(snapshot, nextSnapshot)) return
    snapshot = nextSnapshot
    page.hidden = pageId === null
    panel.hidden = !items || !thread || pageId !== null
    list.hidden = !items
    page.parentElement?.classList.toggle('issue-mode', pageId !== null)
    const threadArea = page.parentElement?.querySelector('.thread-area')
    if (threadArea instanceof HTMLElement) threadArea.inert = pageId !== null
    if (!items) {
      resetPage()
      root?.unmount()
      root = null
      return
    }
    if (pageId !== null && active && (pageMeta?.issueId !== active.id || pageMeta.count !== active.count)) {
      loadPage(active.id, active.count)
    }
    const sources = needsSources ? issueSources(view) : EMPTY_SOURCES
    const promptThreadId = prompt?.note?.threadId ?? prompt?.threadId
    root ??= createRoot(list)
    root.render(
      <>
        <IssueList items={items} page={pageId !== null && active ? active : null} open={open} create={() => ask({ action: 'create' })} />
        {pageId !== null && active && createPortal(
          <IssuePage key={pageId} issue={active} sources={sources} pageState={pageState}
            selectNote={selectNote} retryRead={retryRead} read={readIssues}
            close={() => open(null)} ask={ask} jump={jump} drawer={drawer} />,
          page,
        )}
        {!panel.hidden && thread && createPortal(
          <>
            <IssuePanel key={(sourceId ?? '') + ':' + (ownerId ?? '')} issues={items} threadId={thread.id}
              issue={issue} open={open} ask={ask} run={run} />
            {notice && <div role="status" className="issue-notice">{notice}</div>}
          </>,
          panel,
        )}
        {prompt && createPortal(
          <IssueDialog prompt={prompt} preview={preview} previewError={previewError} submit={run} pending={Boolean(pending)}
            error={error} read={readIssues} cwd={promptThreadId ? sources.get(promptThreadId)?.cwd : undefined}
            cancel={() => { cancel(); redraw() }} />,
          document.body,
        )}
      </>,
    )
  }

  return {
    sync,
    get pageId() { return pageId },
    close() { if (pageId !== null) { cancel(); resetPage(); pageId = null } },
    publish(issueId: number, messageId: string, text: string, selection?: AssistantTextSelector) {
      const issue = workspace.view().state.issues?.find(item => item.id === issueId && sourceId !== undefined && item.threadIds.includes(sourceId))
      if (pageId === null && issue) ask({ action: 'publish', threadId: sourceId, issue, messageId, text, selection })
    },
  }
}
