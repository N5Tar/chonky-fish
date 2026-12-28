import React, { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { t, useLocale } from '../i18n.js'
import { contextMonitorView, formatChars, formatDuration, monitorView } from './algorithms/monitor.js'

const label = (key, params) => t('settings.monitor.' + key, params)
const duration = ms => formatDuration(ms, label('min'), label('sec'))
const TABS = ['tools', 'skills', 'context']
const KNOWN_BLOCKS = new Set(['residentMemory', 'memoryTools', 'workbenchInstructions', 'otherTools'])
const CONTEXT_COLUMNS = ['count', 'totalChars', 'averageChars', 'maxChars']

function blockLabel(name) {
  return KNOWN_BLOCKS.has(name) ? label('context.block.' + name) : name
}

function Monitor({ workspace }) {
  const locale = useLocale()
  const [revision, refresh] = useState(0)
  const [data, setData] = useState(null)
  const [tab, setTab] = useState('tools')
  const [search, filter] = useState('')
  const [[key, direction], sort] = useState(['count', -1])

  useEffect(() => {
    let active = true
    workspace.callMonitor().then(result => {
      if (active) setData(result)
    }, () => { if (active) setData(false) })
    return () => { active = false }
  }, [workspace, revision])

  const skills = tab === 'skills'
  const isContext = tab === 'context'
  const chars = value => formatChars(value, label('charsUnit'), locale)
  const view = data && monitorView(data, skills, search, isContext ? 'count' : key, direction)

  const projects = workspace.view?.()?.state?.projects || []
  const projectsMap = new Map(projects.map(project => [project.id, project.name]))
  const labeledContextData = data?.context
    ? {
      ...data.context,
      blocks: Array.isArray(data.context.blocks)
        ? data.context.blocks.map(block => ({ ...block, label: blockLabel(block.name) }))
        : [],
    }
    : {}
  const contextView = data && contextMonitorView(labeledContextData, projectsMap, search, isContext ? key : 'totalChars', direction)
  const columns = skills ? ['count'] : ['count', 'total', 'average']

  function switchTab(next) {
    if (next === tab) return
    setTab(next)
    filter('')
    sort([next === 'context' ? 'totalChars' : 'count', -1])
  }

  return <div className="call-monitor">
    <div className="monitor-top">
      <div><h2>{label('title')}</h2><span>{label('scope')}</span></div>
      <button className="cf-btn" disabled={data === null} onClick={() => { setData(null); refresh(revision + 1) }}>{label('refresh')}</button>
    </div>
    {!view ? <p role="status">{label(data === null ? 'loading' : 'error')}</p> : <>
      {isContext ? <div className="monitor-totals">
        <div>{label('context.residentTotal')}<strong>{chars(contextView.totalResidentChars)}</strong></div>
        <div>{label('context.averageInjected')}<strong>{chars(contextView.averageInjectedChars)}</strong></div>
        <div>{label('context.maxInjected')}<strong>{chars(contextView.maxInjectedChars)}</strong></div>
      </div> : <div className="monitor-totals">
        <div>{label('calls')}<strong>{view.calls}</strong></div>
        <div>{label('time')}<strong>{duration(view.time)}</strong></div>
        <div>{label('uses')}<strong>{view.uses}</strong></div>
      </div>}
      <div className="monitor-top">
        <div className="monitor-tabs">{TABS.map(value =>
          <button key={value} type="button" aria-pressed={tab === value} onClick={() => switchTab(value)}>
            {value === 'skills' ? 'Skills' : value === 'context' ? label('contextTab') : label('tools')}
          </button>)}</div>
        <input type="search" aria-label={label('search')} placeholder={label('search')}
          value={search} onChange={event => filter(event.target.value)} />
      </div>
      {isContext ? <div className="monitor-context">
        <section className="monitor-section">
          <h3>{label('context.projectsTitle')}</h3>
          {contextView.projects.length ? <ul className="context-projects">
            {contextView.projects.map(project => <li key={project.projectId || project.name} className="context-project">
              <div className="context-project-head">
                <strong title={project.projectId}>{project.name}</strong>
                <div className="context-project-meta">
                  {project.overBudget && <span className="context-warn-badge">
                    {label(project.truncated ? 'context.truncated' : 'context.overBudget')}
                  </span>}
                  <span className="context-budget-text">
                    {label('context.budgetUsage', { used: chars(project.residentChars), budget: chars(project.budgetChars) })}
                  </span>
                  <span className="context-ratio" data-warn={String(project.overBudget)}>{project.ratio}%</span>
                </div>
              </div>
              <div className="context-bar" role="progressbar" aria-label={project.name}
                aria-valuemin={0} aria-valuemax={100} aria-valuenow={project.ratio}>
                <span className="context-bar-fill" data-warn={String(project.overBudget)}
                  style={{ width: project.ratio + '%' }} />
              </div>
              <div className="context-zones">
                <span data-zone="preferences">
                  {label('context.zonePreferences', {
                    count: project.zones.preferences.count,
                    chars: chars(project.zones.preferences.chars),
                  })}
                </span>
                <span data-zone="pitfalls">
                  {label('context.zonePitfalls', {
                    count: project.zones.pitfalls.count,
                    chars: chars(project.zones.pitfalls.chars),
                  })}
                </span>
                <span data-zone="workflows">
                  {label('context.zoneWorkflows', {
                    count: project.zones.workflows.count,
                    chars: chars(project.zones.workflows.chars),
                  })}
                </span>
                <span data-zone="episodes">
                  {label('context.zoneEpisodes', { count: project.zones.episodes.count })}
                </span>
              </div>
            </li>)}
          </ul> : <p className="monitor-empty" role="status">{label('context.projectsEmpty')}</p>}
        </section>
        <section className="monitor-section">
          <h3>{label('context.blocksTitle')}</h3>
          <table className="is-context">
            <thead><tr>
              <th>{label('context.block')}</th>
              {CONTEXT_COLUMNS.map(field => <th key={field} aria-sort={key !== field ? 'none' : direction === 1 ? 'ascending' : 'descending'}>
                <button type="button" onClick={() => sort([field, field === key ? -direction : -1])}>
                  {label('context.' + field)}{field === key && (direction === 1 ? ' ↑' : ' ↓')}
                </button>
              </th>)}
            </tr></thead>
            <tbody>{contextView.blocks.map(row => <tr key={row.name}>
              <td>{blockLabel(row.name)}<i style={{ width: row.width }} /></td>
              <td>{row.count.toLocaleString(locale)}</td>
              <td>{chars(row.totalChars)}</td>
              <td>{chars(row.averageChars)}</td>
              <td>{chars(row.maxChars)}</td>
            </tr>)}</tbody>
          </table>
          {!contextView.blocks.length && <p role="status">{label('empty')}</p>}
        </section>
        <p>{label('context.note')}</p>
      </div> : <>
        <table className={skills ? 'is-skills' : ''}>
          <thead><tr><th>{label(skills ? 'skill' : 'tool')}</th>
            {columns.map(field => <th key={field} aria-sort={key !== field ? 'none' : direction === 1 ? 'ascending' : 'descending'}>
              <button type="button" onClick={() => sort([field, field === key ? -direction : -1])}>
                {label(field)}{field === key && (direction === 1 ? ' ↑' : ' ↓')}
              </button>
            </th>)}
          </tr></thead>
          <tbody>{view.rows.map(row => <tr key={row.name}>
            <td>{row.name}<i style={{ width: row.width }} /></td><td>{row.count}</td>
            {!skills && <><td>{duration(row.total)}</td><td>{duration(row.average)}</td></>}
          </tr>)}</tbody>
        </table>
        {!view.rows.length && <p role="status">{label('empty')}</p>}
        <p>{label(skills ? 'skillNote' : 'toolNote')}</p>
      </>}
    </>}
  </div>
}

export function mountMonitor(pane, workspace) {
  const root = createRoot(pane)
  return { show(visible) { root.render(visible ? <Monitor workspace={workspace} /> : null) } }
}
