import React, { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { ChevronLeft, ChevronRight, RefreshCw, Search } from 'lucide-react'
import { t, useLocale } from '../i18n.ts'
import { Dropdown } from './dropdown.tsx'
import { MEMORY_ZONES, memoryView, normalizeWorkTopicFilter, workTopicFilterValue, workTopicInfoOf } from './algorithms/memory-list.ts'
import type { MemoryListFilters, MemoryListItem, MemorySourceKey, MemoryZone, MemoryZoneFilter, WorkTopicInfo } from './algorithms/memory-list.ts'

declare const __MEMORY_PAGE_SIZE__: number

export interface MemoryListChunk {
  readonly items: readonly MemoryListItem[]
  readonly nextOffset: number | null | undefined
}

export interface MemoryListWorkspace {
  memories(input: { readonly action: 'list'; readonly offset?: number }): Promise<MemoryListChunk>
}

type MemoryListState = readonly MemoryListItem[] | null | false

const label = (key: string, params?: Record<string, string | number>): string => t('memories.list.' + key, params)
const ZONE_TABS: readonly MemoryZoneFilter[] = ['all', ...MEMORY_ZONES]
const MAX_QUICK_WORK_TOPICS = 6
const initial: Required<MemoryListFilters> = { project: '', thread: '', query: '', source: 'all', zone: 'all', workTopic: 'all' }

function workScopeDetail(workTopic: WorkTopicInfo, zone: MemoryZone): string {
  if (workTopic.scope === 'general') return label('workScope.general')
  if (workTopic.scope === 'topics') return workTopic.topics.join(label('workScope.separator'))
  return label(zone === 'episodes' ? 'workScope.unassigned' : 'workScope.pendingDetail')
}

function WorkTopicChips({ workTopic, zone, activeWorkTopic, onToggle }: {
  readonly workTopic: WorkTopicInfo
  readonly zone: MemoryZone
  readonly activeWorkTopic: string
  readonly onToggle: (value: string) => void
}) {
  if (workTopic.scope === 'general') {
    const text = label('workScope.general')
    return <button type="button" className="memory-topic-chip" data-work-scope="general"
      aria-pressed={activeWorkTopic === 'general'} aria-label={label('workScope.filterBy', { label: text })}
      title={label('workScope.generalHint')} onClick={() => onToggle('general')}>{text}</button>
  }
  if (workTopic.scope === 'topics') {
    return workTopic.topics.map(name => {
      const value = workTopicFilterValue(name)
      return <button key={value} type="button" className="memory-topic-chip" data-work-scope="topic"
        aria-pressed={activeWorkTopic === value} aria-label={label('workScope.filterBy', { label: name })}
        title={label('workScope.topicHint', { topic: name })} onClick={() => onToggle(value)}>{name}</button>
    })
  }
  const isEpisode = zone === 'episodes'
  const text = label(isEpisode ? 'workScope.unassigned' : 'workScope.pending')
  return <button type="button" className="memory-topic-chip" data-work-scope="unassigned"
    aria-pressed={activeWorkTopic === 'unassigned'} aria-label={label('workScope.filterBy', { label: text })}
    title={label(isEpisode ? 'workScope.unassignedHint' : 'workScope.pendingHint')}
    onClick={() => onToggle('unassigned')}>{text}</button>
}

function ResidentDetails({ item, zone, workTopic }: {
  readonly item: MemoryListItem
  readonly zone: MemoryZone
  readonly workTopic: WorkTopicInfo
}) {
  const evidence = Array.isArray(item.evidence) ? item.evidence.filter(entry => entry?.quote) : []
  const projectLabel = item.project || item.projectId
  const summaryParts = [
    projectLabel,
    evidence.length > 0 ? label('evidenceCount', { count: evidence.length }) : '',
  ].filter(Boolean)
  const metaRows: readonly [string, string | undefined, string][] = [
    ['project', projectLabel, 'project'],
    ['workScope.detail', workScopeDetail(workTopic, zone), 'workScope'],
    ['revision', item.revision != null ? `r${item.revision}` : '', 'revision'],
    ['updatedAt', item.updatedAt, 'updatedAt'],
    ['action', item.action, 'action'],
    ['id', item.id, 'id'],
  ]
  const visibleRows = metaRows.filter((entry): entry is [string, string, string] => Boolean(entry[1]))
  if (!evidence.length && !visibleRows.length) return null
  return <details>
    <summary>{summaryParts.join(' · ') || label('evidence')}</summary>
    <div className="memory-details-body">
      {evidence.length > 0 && <div className="memory-evidence-section">
        <div className="memory-evidence-heading">{label('evidence')}</div>
        <ul className="memory-evidence">
          {evidence.map((entry, idx) => <li key={idx}>
            {entry.role && <span className="memory-evidence-role" data-role={entry.role}>
              {entry.role === 'user' ? label('roleUser') : entry.role === 'assistant' ? label('roleAssistant') : entry.role}
            </span>}
            <span>{entry.quote}</span>
          </li>)}
        </ul>
      </div>}
      {visibleRows.length > 0 && <dl>
        {visibleRows.map(([labelKey, value, key]) =>
          <React.Fragment key={key}><dt>{label(labelKey)}</dt><dd>{value}</dd></React.Fragment>)}
      </dl>}
    </div>
  </details>
}

function Entry({ item, number, source, zone, workTopic, activeWorkTopic, onToggleWorkTopic }: {
  readonly item: MemoryListItem
  readonly number: number
  readonly source: MemorySourceKey
  readonly zone: MemoryZone
  readonly workTopic?: WorkTopicInfo
  readonly activeWorkTopic: string
  readonly onToggleWorkTopic: (value: string) => void
}) {
  const scopeInfo = workTopic || workTopicInfoOf(item)
  if (zone === 'preferences') {
    return <li className="memory-entry" data-zone="preferences">
      <div className="memory-heading">
        <span className="memory-zone-badge" data-zone="preferences">{label('zone.preferences')}</span>
        <strong>{item.topic}</strong>
        <WorkTopicChips workTopic={scopeInfo} zone={zone} activeWorkTopic={activeWorkTopic} onToggle={onToggleWorkTopic} />
        <small>#{number}</small>
      </div>
      {item.body && <p className="memory-body">{item.body}</p>}
      <ResidentDetails item={item} zone={zone} workTopic={scopeInfo} />
    </li>
  }

  if (zone === 'pitfalls') {
    const hasStructured = Boolean(item.mistake || item.fix)
    return <li className="memory-entry" data-zone="pitfalls">
      <div className="memory-heading">
        <span className="memory-zone-badge" data-zone="pitfalls">{label('zone.pitfalls')}</span>
        <strong>{item.topic}</strong>
        <WorkTopicChips workTopic={scopeInfo} zone={zone} activeWorkTopic={activeWorkTopic} onToggle={onToggleWorkTopic} />
        <small>#{number}</small>
      </div>
      {hasStructured ? <div className="memory-pitfall">
        {item.mistake && <div className="memory-pitfall-row is-mistake">
          <span className="memory-pitfall-tag">{label('mistake')}</span>
          <p>{item.mistake}</p>
        </div>}
        {item.fix && <div className="memory-pitfall-row is-fix">
          <span className="memory-pitfall-tag">{label('fix')}</span>
          <p>{item.fix}</p>
        </div>}
      </div> : (item.body && <p className="memory-body">{item.body}</p>)}
      <ResidentDetails item={item} zone={zone} workTopic={scopeInfo} />
    </li>
  }

  if (zone === 'workflows') {
    const steps = Array.isArray(item.steps) ? item.steps.filter(Boolean) : []
    return <li className="memory-entry" data-zone="workflows">
      <div className="memory-heading">
        <span className="memory-zone-badge" data-zone="workflows">{label('zone.workflows')}</span>
        <strong>{item.topic}</strong>
        <WorkTopicChips workTopic={scopeInfo} zone={zone} activeWorkTopic={activeWorkTopic} onToggle={onToggleWorkTopic} />
        <small>#{number}</small>
      </div>
      {steps.length > 0 ? <ol className="memory-steps">
        {steps.map((step, idx) => <li key={idx}>{step}</li>)}
      </ol> : (item.body && <p className="memory-body">{item.body}</p>)}
      <ResidentDetails item={item} zone={zone} workTopic={scopeInfo} />
    </li>
  }

  const summaryParts = [item.project, item.thread].filter(Boolean)
  const scopeText = workScopeDetail(scopeInfo, zone)
  const episodeFields: readonly ('action' | 'person' | 'place' | 'date' | 'id')[] = ['action', 'person', 'place', 'date', 'id']
  return <li className="memory-entry" data-zone="episodes">
    <div className="memory-heading">
      <span className="memory-zone-badge" data-zone="episodes">{label('zone.episodes')}</span>
      <span data-source={source}>{label(source)}</span>
      <strong>{item.topic}</strong>
      <WorkTopicChips workTopic={scopeInfo} zone={zone} activeWorkTopic={activeWorkTopic} onToggle={onToggleWorkTopic} />
      <small>#{number}</small>
    </div>
    <p className="memory-body">{item.body}</p>
    {item.confirmation && <blockquote><b>{label('confirmation')}</b>{item.confirmation}</blockquote>}
    <details>
      <summary>{summaryParts.join(' · ') || item.id}</summary>
      <dl>
        <dt>{label('workScope.detail')}</dt><dd>{scopeText}</dd>
        {episodeFields.map(key => item[key] &&
          <React.Fragment key={key}><dt>{label(key)}</dt><dd>{item[key]}</dd></React.Fragment>)}
      </dl>
    </details>
  </li>
}

export function MemoryRecords({ items, initialFilters = initial }: {
  readonly items: readonly MemoryListItem[]
  readonly initialFilters?: MemoryListFilters
}) {
  const locale = useLocale()
  const [filters, setFilters] = useState<Required<MemoryListFilters>>(() => ({ ...initial, ...initialFilters }))
  const [page, setPage] = useState(0)
  const view = useMemo(() => memoryView(items, filters, page, __MEMORY_PAGE_SIZE__, {
    locale,
    quickTopicLimit: MAX_QUICK_WORK_TOPICS,
    scopeTerms: {
      general: [label('workScope.general')],
      residentUnassigned: [label('workScope.pending'), label('workScope.unassigned'), label('workScope.legacy')],
      episodeUnassigned: [label('workScope.unassigned')],
    },
  }), [items, filters, page, locale])
  function change(patch: MemoryListFilters): void {
    setFilters(prev => ({ ...prev, ...patch }))
    setPage(0)
  }
  function selectZone(zone: MemoryZoneFilter): void {
    const isResident = zone !== 'all' && zone !== 'episodes'
    change({ zone, source: 'all', ...(isResident ? { thread: '' } : {}) })
  }
  const activeWorkTopic = normalizeWorkTopicFilter(filters.workTopic)
  function toggleWorkTopic(value: string): void {
    change({ workTopic: activeWorkTopic === value ? 'all' : value })
  }
  const { workTopics } = view
  const showUnassignedChip = workTopics.unassigned > 0 || activeWorkTopic === 'unassigned'
  return <>
    <div className="memory-zones" role="group" aria-label={label('zones')}>
      {ZONE_TABS.map(key =>
        <button key={key} type="button" aria-pressed={filters.zone === key} data-zone={key}
          onClick={() => selectZone(key)}>
          <span>{label('zone.' + key)}</span>
          <b>{view.zones[key]}</b>
        </button>)}
    </div>
    <div className="memory-filters">
      <div className="memory-search">
        <Search size={15} aria-hidden="true" />
        <input type="search" className="cf-input" aria-label={label('search')} placeholder={label('search')}
          value={filters.query} onChange={(event: React.ChangeEvent<HTMLInputElement>) => change({ query: event.target.value })} />
      </div>
      <Dropdown data-cf-size="sm" aria-label={label('projects')} value={filters.project}
        onChange={(event: React.ChangeEvent<HTMLSelectElement>) => change({ project: event.target.value, thread: '' })}>
        <option value="">{label('projects')}</option>
        {[...view.projects].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </Dropdown>
      <Dropdown data-cf-size="sm" aria-label={label('threads')} value={filters.thread}
        onChange={(event: React.ChangeEvent<HTMLSelectElement>) => change({ thread: event.target.value })}>
        <option value="">{label('threads')}</option>
        {[...view.threads].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </Dropdown>
      <Dropdown data-cf-size="sm" aria-label={label('workScopes')} value={activeWorkTopic}
        onChange={(event: React.ChangeEvent<HTMLSelectElement>) => change({ workTopic: event.target.value })}>
        <option value="all">{label('workScope.all')}</option>
        <option value="general">{label('workScope.optionCount', { label: label('workScope.general'), count: workTopics.general })}</option>
        <option value="unassigned">{label('workScope.optionCount', { label: label('workScope.unassignedOption'), count: workTopics.unassigned })}</option>
        {(workTopics.topics.size > 0 || workTopics.activeMissingTopic) && <optgroup label={label('workScope.topicsGroup')}>
          {[...workTopics.topics].map(([name, count]) => {
            const value = workTopicFilterValue(name)
            return <option key={value} value={value}>{label('workScope.optionCount', { label: name, count })}</option>
          })}
          {workTopics.activeMissingTopic && <option value={workTopicFilterValue(workTopics.activeMissingTopic)}>
            {label('workScope.optionCount', { label: workTopics.activeMissingTopic, count: 0 })}
          </option>}
        </optgroup>}
      </Dropdown>
    </div>
    <div className="memory-scope-bar" role="group" aria-label={label('workScopes')}>
      <button type="button" data-work-scope="all" aria-pressed={activeWorkTopic === 'all'}
        onClick={() => change({ workTopic: 'all' })}>
        <span>{label('workScope.all')}</span><b>{workTopics.all}</b>
      </button>
      <button type="button" data-work-scope="general" aria-pressed={activeWorkTopic === 'general'}
        title={label('workScope.generalHint')} onClick={() => change({ workTopic: 'general' })}>
        <span>{label('workScope.general')}</span><b>{workTopics.general}</b>
      </button>
      {workTopics.quickTopics.map(([name, count]) => {
        const value = workTopicFilterValue(name)
        return <button key={value} type="button" data-work-scope="topic" data-topic={name}
          aria-pressed={activeWorkTopic === value} title={label('workScope.topicHint', { topic: name })}
          onClick={() => change({ workTopic: value })}>
          <span>{name}</span><b>{count}</b>
        </button>
      })}
      {showUnassignedChip && <button type="button" data-work-scope="unassigned"
        aria-pressed={activeWorkTopic === 'unassigned'} title={label('workScope.unassignedOption')}
        onClick={() => change({ workTopic: 'unassigned' })}>
        <span>{label('workScope.unassigned')}</span><b>{workTopics.unassigned}</b>
      </button>}
      {workTopics.hiddenTopicCount > 0 && <span className="memory-scope-more">
        {label('workScope.more', { count: workTopics.hiddenTopicCount })}
      </span>}
    </div>
    <div className="memory-sources" role="group" aria-label={label('sources')}>
      {Object.entries(view.totals).map(([key, count]) =>
        <button key={key} type="button" aria-pressed={filters.source === key} data-source={key}
          onClick={() => change({ source: key })}>{label(key)}<b>{count}</b></button>)}
    </div>
    {view.total ? <ol className="memory-entries" key={JSON.stringify([filters, page])} tabIndex={0}>
      {view.rows.map(row => <Entry key={row.item.id || row.number} {...row}
        activeWorkTopic={activeWorkTopic} onToggleWorkTopic={toggleWorkTopic} />)}
    </ol> : <div className="memory-list-message" role="status">
      <p>{label('noMatches')}</p>
      <button type="button" className="cf-btn is-secondary is-sm" onClick={() => change(initial)}>{label('clear')}</button>
    </div>}
    <div className="memory-paging">
      <span role="status">{label('total', { count: view.total })}</span>
      {view.pages > 1 && <>
        <button className="tool-icon" type="button" aria-label={label('prev')} disabled={!view.current}
          onClick={() => setPage(view.current - 1)}><ChevronLeft /></button>
        <span>{view.current + 1} / {view.pages}</span>
        <button className="tool-icon" type="button" aria-label={label('next')} disabled={view.current + 1 === view.pages}
          onClick={() => setPage(view.current + 1)}><ChevronRight /></button>
      </>}
    </div>
  </>
}

function createMemoryListLoader() {
  let state: MemoryListState = null
  let mounted = false
  let requestId = 0
  const listeners = new Set<() => void>()

  function setState(next: MemoryListState): void {
    if (state === next) return
    state = next
    for (const listener of listeners) listener()
  }

  function load(workspace: MemoryListWorkspace): void {
    const id = ++requestId
    setState(null)
    void (async () => {
      try {
        const rows: MemoryListItem[] = []
        let offset: number | null | undefined = 0
        do {
          const data = await workspace.memories(offset ? { action: 'list', offset } : { action: 'list' })
          if (!mounted || id !== requestId) return
          rows.push(...data.items)
          offset = data.nextOffset
        } while (offset != null)
        if (mounted && id === requestId) setState(rows)
      } catch {
        if (mounted && id === requestId) setState(false)
      }
    })()
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: (): MemoryListState => state,
    getServerSnapshot: (): MemoryListState => null,
    attach(workspace: MemoryListWorkspace): () => void {
      mounted = true
      load(workspace)
      return () => {
        mounted = false
        requestId++
      }
    },
    refresh(workspace: MemoryListWorkspace): void {
      if (mounted) load(workspace)
    },
  }
}

// Read only on demand. Transport chunks are independent of local filtering and pagination.
export function MemoryList({ workspace, back }: {
  readonly workspace: MemoryListWorkspace
  readonly back: () => void
}) {
  useLocale()
  const [loader] = useState(createMemoryListLoader)
  const items = useSyncExternalStore(loader.subscribe, loader.getSnapshot, loader.getServerSnapshot)
  const bindRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    return loader.attach(workspace)
  }, [loader, workspace])
  return <div className="memory-list" ref={bindRef}>
    <div className="memory-toolbar">
      <button type="button" className="tool-icon" aria-label={label('back')} title={label('back')} autoFocus
        onClick={back}><ChevronLeft /></button>
      <h2>{label('title')}</h2>
      <button type="button" className="cf-btn is-ghost is-sm" disabled={items === null}
        onClick={() => loader.refresh(workspace)}><RefreshCw />{label('refresh')}</button>
    </div>
    {!items
      ? <div className="memory-list-message" role="status">{label(items === null ? 'loading' : 'error')}</div>
      : items.length > 0 ? <MemoryRecords items={items} />
        : <div className="memory-list-message" role="status">{label('empty')}</div>}
  </div>
}
