import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { CallMonitorContextBlockName, CallMonitorData } from '../../work/call-monitor-types.ts'
import { t, useLocale } from '../i18n.ts'
import {
  contextMonitorView,
  formatChars,
  formatDuration,
  monitorView,
} from './algorithms/monitor.ts'
import type {
  ContextMonitorInput,
  ContextMonitorSortKey,
  MonitorSkillSortKey,
  MonitorSortDirection,
  MonitorToolSortKey,
} from './algorithms/monitor.ts'

export interface MonitorProject {
  readonly id: string
  readonly name: string
}

export interface MonitorWorkspace {
  callMonitor(): Promise<CallMonitorData>
  view?(): { readonly state?: { readonly projects?: readonly MonitorProject[] | null } | null } | null | undefined
}

export interface MonitorHandle {
  show(visible: boolean): void
}

type MonitorDataState = CallMonitorData | null | false
type MonitorViewState =
  | { readonly tab: 'tools'; readonly key: MonitorToolSortKey; readonly direction: MonitorSortDirection }
  | { readonly tab: 'skills'; readonly key: MonitorSkillSortKey; readonly direction: MonitorSortDirection }
  | { readonly tab: 'context'; readonly key: ContextMonitorSortKey; readonly direction: MonitorSortDirection }
type MonitorTab = MonitorViewState['tab']

const label = (key: string, params?: Record<string, string | number>): string => t('settings.monitor.' + key, params)
const duration = (ms: number | null | undefined): string => formatDuration(ms, label('min'), label('sec'))
const TABS: readonly MonitorTab[] = ['tools', 'skills', 'context']
const KNOWN_BLOCKS: ReadonlySet<string> = new Set<CallMonitorContextBlockName>([
  'residentMemory',
  'memoryTools',
  'workbenchInstructions',
  'otherTools',
])
const TOOL_COLUMNS: readonly MonitorToolSortKey[] = ['count', 'total', 'average']
const SKILL_COLUMNS: readonly MonitorSkillSortKey[] = ['count']
const CONTEXT_COLUMNS: readonly ContextMonitorSortKey[] = ['count', 'totalChars', 'averageChars', 'maxChars']

function blockLabel(name: string): string {
  return KNOWN_BLOCKS.has(name) ? label('context.block.' + name) : name
}

function nextSortDirection(current: MonitorSortDirection): MonitorSortDirection {
  return current === 1 ? -1 : 1
}

function renderSortHeaders<Key extends string>(
  fields: readonly Key[],
  activeKey: Key,
  direction: MonitorSortDirection,
  text: (field: Key) => string,
  onSelect: (field: Key, nextDirection: MonitorSortDirection) => void,
) {
  return fields.map(field => (
    <th key={field} aria-sort={activeKey !== field ? 'none' : direction === 1 ? 'ascending' : 'descending'}>
      <button type="button" onClick={() => onSelect(field, field === activeKey ? nextSortDirection(direction) : -1)}>
        {text(field)}{field === activeKey && (direction === 1 ? ' ↑' : ' ↓')}
      </button>
    </th>
  ))
}

function Monitor({ workspace, data, refresh }: {
  readonly workspace: MonitorWorkspace
  readonly data: MonitorDataState
  readonly refresh: () => void
}) {
  const locale = useLocale()
  const [search, filter] = useState('')
  const [viewState, setViewState] = useState<MonitorViewState>({ tab: 'tools', key: 'count', direction: -1 })

  const { tab } = viewState
  const chars = (value: number | null | undefined) => formatChars(value, label('charsUnit'), locale)
  function contextRows(context: ContextMonitorInput, key: ContextMonitorSortKey) {
    const projects = workspace.view?.()?.state?.projects ?? []
    const names = new Map(projects.map(project => [project.id, project.name] as const))
    return contextMonitorView(context, names, search, key, viewState.direction)
  }

  const toolView = data && viewState.tab === 'tools'
    ? monitorView(data, false, search, viewState.key, viewState.direction)
    : null
  const skillView = data && viewState.tab === 'skills'
    ? monitorView(data, true, search, viewState.key, viewState.direction)
    : null
  const contextView = data && viewState.tab === 'context'
    ? contextRows({
      ...data.context,
      blocks: Array.isArray(data.context?.blocks)
        ? data.context.blocks.map(block => ({ ...block, label: blockLabel(block.name) }))
        : [],
    }, viewState.key)
    : null
  const summaryView = toolView ?? skillView

  function switchTab(next: MonitorTab) {
    if (next === tab) return
    setViewState(next === 'context'
      ? { tab: 'context', key: 'totalChars', direction: -1 }
      : { tab: next, key: 'count', direction: -1 })
    filter('')
  }

  return <div className="call-monitor">
    <div className="monitor-top">
      <div><h2>{label('title')}</h2><span>{label('scope')}</span></div>
      <button className="cf-btn" disabled={data === null} onClick={refresh}>{label('refresh')}</button>
    </div>
    {!data ? <p role="status">{label(data === null ? 'loading' : 'error')}</p> : <>
      {contextView ? <div className="monitor-totals">
        <div>{label('context.residentTotal')}<strong>{chars(contextView.totalResidentChars)}</strong></div>
        <div>{label('context.averageInjected')}<strong>{chars(contextView.averageInjectedChars)}</strong></div>
        <div>{label('context.maxInjected')}<strong>{chars(contextView.maxInjectedChars)}</strong></div>
      </div> : summaryView && <div className="monitor-totals">
        <div>{label('calls')}<strong>{summaryView.calls}</strong></div>
        <div>{label('time')}<strong>{duration(summaryView.time)}</strong></div>
        <div>{label('uses')}<strong>{summaryView.uses}</strong></div>
      </div>}
      <div className="monitor-top">
        <div className="monitor-tabs">{TABS.map(value =>
          <button key={value} type="button" aria-pressed={tab === value} onClick={() => switchTab(value)}>
            {value === 'skills' ? 'Skills' : value === 'context' ? label('contextTab') : label('tools')}
          </button>)}</div>
        <input type="search" aria-label={label('search')} placeholder={label('search')}
          value={search} onChange={event => filter(event.target.value)} />
      </div>
      {viewState.tab === 'context' && contextView ? <div className="monitor-context">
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
              {renderSortHeaders(
                CONTEXT_COLUMNS,
                viewState.key,
                viewState.direction,
                field => label('context.' + field),
                (field, direction) => setViewState({ tab: 'context', key: field, direction }),
              )}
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
      </div> : viewState.tab === 'skills' && skillView ? <>
        <table className="is-skills">
          <thead><tr><th>{label('skill')}</th>
            {renderSortHeaders(
              SKILL_COLUMNS,
              viewState.key,
              viewState.direction,
              label,
              (field, direction) => setViewState({ tab: 'skills', key: field, direction }),
            )}
          </tr></thead>
          <tbody>{skillView.rows.map(row => <tr key={row.name}>
            <td>{row.name}<i style={{ width: row.width }} /></td><td>{row.count}</td>
          </tr>)}</tbody>
        </table>
        {!skillView.rows.length && <p role="status">{label('empty')}</p>}
        <p>{label('skillNote')}</p>
      </> : viewState.tab === 'tools' && toolView ? <>
        <table className="">
          <thead><tr><th>{label('tool')}</th>
            {renderSortHeaders(
              TOOL_COLUMNS,
              viewState.key,
              viewState.direction,
              label,
              (field, direction) => setViewState({ tab: 'tools', key: field, direction }),
            )}
          </tr></thead>
          <tbody>{toolView.rows.map(row => <tr key={row.name}>
            <td>{row.name}<i style={{ width: row.width }} /></td><td>{row.count}</td>
            <td>{duration(row.total)}</td><td>{duration(row.average)}</td>
          </tr>)}</tbody>
        </table>
        {!toolView.rows.length && <p role="status">{label('empty')}</p>}
        <p>{label('toolNote')}</p>
      </> : null}
    </>}
  </div>
}

export function mountMonitor(pane: Element | DocumentFragment, workspace: MonitorWorkspace): MonitorHandle {
  const root = createRoot(pane)
  // undefined means hidden. Only a visible, settled request can be refreshed.
  let data: MonitorDataState | undefined
  let session = 0

  function render() {
    const id = session
    const refresh = () => { if (id === session && data != null) void load() }
    root.render(data === undefined ? null : <Monitor key={id} workspace={workspace} data={data} refresh={refresh} />)
  }

  async function load() {
    const id = session
    data = null
    render()
    let result: CallMonitorData | false
    try { result = await workspace.callMonitor() } catch { result = false }
    if (id !== session) return
    data = result
    render()
  }

  return {
    show(visible) {
      if (visible && data === undefined) return void load()
      if (!visible) {
        if (data === undefined) return
        session++
        data = undefined
      }
      render()
    },
  }
}
