import React, { useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, RefreshCw, Search } from 'lucide-react'
import { t, useLocale } from '../i18n.js'
import { Dropdown } from './dropdown.jsx'
import { MEMORY_ZONES, memoryView } from './algorithms/memory-list.js'

const label = (key, params) => t('memories.list.' + key, params)
const ZONE_TABS = ['all', ...MEMORY_ZONES]
const initial = { project: '', thread: '', query: '', source: 'all', zone: 'all' }

function ResidentDetails({ item }) {
  const evidence = Array.isArray(item.evidence) ? item.evidence.filter(entry => entry?.quote) : []
  const projectLabel = item.project || item.projectId
  const summaryParts = [
    projectLabel,
    evidence.length > 0 ? label('evidenceCount', { count: evidence.length }) : '',
  ].filter(Boolean)
  const metaRows = [
    ['project', projectLabel],
    ['revision', item.revision != null ? `r${item.revision}` : ''],
    ['updatedAt', item.updatedAt],
    ['action', item.action],
    ['id', item.id],
  ].filter(([, value]) => Boolean(value))
  if (!evidence.length && !metaRows.length) return null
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
      {metaRows.length > 0 && <dl>
        {metaRows.map(([key, value]) =>
          <React.Fragment key={key}><dt>{label(key)}</dt><dd>{value}</dd></React.Fragment>)}
      </dl>}
    </div>
  </details>
}

function Entry({ item, number, source, zone }) {
  if (zone === 'preferences') {
    return <li className="memory-entry" data-zone="preferences">
      <div className="memory-heading">
        <span className="memory-zone-badge" data-zone="preferences">{label('zone.preferences')}</span>
        <strong>{item.topic}</strong>
        <small>#{number}</small>
      </div>
      {item.body && <p className="memory-body">{item.body}</p>}
      <ResidentDetails item={item} />
    </li>
  }

  if (zone === 'pitfalls') {
    const hasStructured = Boolean(item.mistake || item.fix)
    return <li className="memory-entry" data-zone="pitfalls">
      <div className="memory-heading">
        <span className="memory-zone-badge" data-zone="pitfalls">{label('zone.pitfalls')}</span>
        <strong>{item.topic}</strong>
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
      <ResidentDetails item={item} />
    </li>
  }

  if (zone === 'workflows') {
    const steps = Array.isArray(item.steps) ? item.steps.filter(Boolean) : []
    return <li className="memory-entry" data-zone="workflows">
      <div className="memory-heading">
        <span className="memory-zone-badge" data-zone="workflows">{label('zone.workflows')}</span>
        <strong>{item.topic}</strong>
        <small>#{number}</small>
      </div>
      {steps.length > 0 ? <ol className="memory-steps">
        {steps.map((step, idx) => <li key={idx}>{step}</li>)}
      </ol> : (item.body && <p className="memory-body">{item.body}</p>)}
      <ResidentDetails item={item} />
    </li>
  }

  const summaryParts = [item.project, item.thread].filter(Boolean)
  return <li className="memory-entry" data-zone="episodes">
    <div className="memory-heading">
      <span className="memory-zone-badge" data-zone="episodes">{label('zone.episodes')}</span>
      <span data-source={source}>{label(source)}</span>
      <strong>{item.topic}</strong>
      <small>#{number}</small>
    </div>
    <p className="memory-body">{item.body}</p>
    {item.confirmation && <blockquote><b>{label('confirmation')}</b>{item.confirmation}</blockquote>}
    <details>
      <summary>{summaryParts.join(' · ') || item.id}</summary>
      <dl>
        {['action', 'person', 'place', 'date', 'id'].map(key => item[key] &&
          <React.Fragment key={key}><dt>{label(key)}</dt><dd>{item[key]}</dd></React.Fragment>)}
      </dl>
    </details>
  </li>
}

function Records({ items }) {
  const [filters, setFilters] = useState(initial)
  const [page, setPage] = useState(0)
  const view = useMemo(() => memoryView(items, filters, page, __MEMORY_PAGE_SIZE__), [items, filters, page])
  function change(patch) {
    setFilters(prev => ({ ...prev, ...patch }))
    setPage(0)
  }
  function selectZone(zone) {
    const isResident = zone !== 'all' && zone !== 'episodes'
    change({ zone, source: 'all', ...(isResident ? { thread: '' } : {}) })
  }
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
          value={filters.query} onChange={event => change({ query: event.target.value })} />
      </div>
      <Dropdown data-cf-size="sm" aria-label={label('projects')} value={filters.project}
        onChange={event => change({ project: event.target.value, thread: '' })}>
        <option value="">{label('projects')}</option>
        {[...view.projects].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </Dropdown>
      <Dropdown data-cf-size="sm" aria-label={label('threads')} value={filters.thread}
        onChange={event => change({ thread: event.target.value })}>
        <option value="">{label('threads')}</option>
        {[...view.threads].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </Dropdown>
    </div>
    <div className="memory-sources" role="group" aria-label={label('sources')}>
      {Object.entries(view.totals).map(([key, count]) =>
        <button key={key} type="button" aria-pressed={filters.source === key} data-source={key}
          onClick={() => change({ source: key })}>{label(key)}<b>{count}</b></button>)}
    </div>
    {view.total ? <ol className="memory-entries" key={JSON.stringify([filters, page])} tabIndex={0}>
      {view.rows.map(row => <Entry key={row.item.id || row.number} {...row} />)}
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

// Read only on demand. Transport chunks are independent of local filtering and pagination.
export function MemoryList({ workspace, count, back }) {
  useLocale()
  const [revision, refresh] = useState(0)
  const [items, setItems] = useState(null)
  useEffect(() => {
    let active = true
    async function load() {
      const rows = []
      let offset = 0
      do {
        const data = await workspace.memories(offset ? { action: 'list', offset } : { action: 'list' })
        if (!active) return
        rows.push(...data.items)
        offset = data.nextOffset
      } while (offset != null)
      setItems(rows)
    }
    load().catch(() => { if (active) setItems(false) })
    return () => { active = false }
  }, [workspace, revision])
  return <div className="memory-list">
    <div className="memory-toolbar">
      <button type="button" className="tool-icon" aria-label={label('back')} title={label('back')} autoFocus
        onClick={back}><ChevronLeft /></button>
      <h2>{label('title')}</h2>
      <button type="button" className="cf-btn is-ghost is-sm" disabled={items === null}
        onClick={() => { setItems(null); refresh(revision + 1) }}><RefreshCw />{label('refresh')}</button>
    </div>
    {!items
      ? <div className="memory-list-message" role="status">{label(items === null ? 'loading' : 'error')}</div>
      : <>
        {count !== items.length && <div className="memory-list-note" role="status">{label('changed')}</div>}
        {items.length > 0 ? <Records items={items} />
          : <div className="memory-list-message" role="status">{label('empty')}</div>}
      </>}
  </div>
}
