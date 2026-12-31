import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ChevronRight } from 'lucide-react'
import { t, useLocale } from '../i18n.ts'
import { MemoryList } from './memory-list.tsx'
import type { MemoryListWorkspace } from './memory-list.tsx'

declare const __MEMORY_IDLE_MINUTES__: number

export interface MemorySettingsStatus {
  readonly enabled?: boolean
  readonly useMemories?: boolean
  readonly count?: number
  readonly pendingCount?: number
  readonly historyCount?: number
  readonly running?: boolean
  readonly hasPending?: boolean
  readonly lastError?: string
  readonly failureReason?: string
}

export type MemorySettingsRequest =
  | { readonly action: 'setSettings'; readonly useMemories: boolean }
  | { readonly action: 'importHistory' }
  | { readonly action: 'reset' }

export interface MemorySettingsWorkspace extends MemoryListWorkspace {
  memories(input: { readonly action: 'list'; readonly offset?: number }): ReturnType<MemoryListWorkspace['memories']>
  memories(input: MemorySettingsRequest): Promise<unknown>
  view?(): { readonly state?: { readonly memoryStatus?: MemorySettingsStatus } | null } | null | undefined
}

export interface MemorySettingsHandle {
  show(value: boolean): void
  syncStatus(value: MemorySettingsStatus | undefined, next?: number): void
  dispose(): void
}

function failureMessage({ lastError, failureReason }: MemorySettingsStatus): string {
  if (lastError === 'cleanup') return t('memories.cleanupFailed')
  const reason = failureReason === 'model' ? 'memories.modelFailed' :
    failureReason === 'storage' ? 'memories.storageFailed' : 'memories.extractionFailed'
  return t('memories.retry', { reason: t(reason) })
}

function MemorySettings({ status, workspace, viewing, onView, onBack }: {
  readonly status: MemorySettingsStatus | undefined
  readonly workspace: MemorySettingsWorkspace
  readonly viewing: boolean
  readonly onView: () => void
  readonly onBack: () => void
}) {
  useLocale()
  const [busy, setBusy] = useState(false)
  const [requestFailed, setRequestFailed] = useState(false)
  const [confirmCount, setConfirmCount] = useState(0)
  const active = Boolean(status?.enabled && status.useMemories)
  const historyCount = status?.historyCount ?? 0
  const pendingCount = status?.pendingCount ?? 0
  const canImport = active && historyCount > 0
  const error = requestFailed ? t('memories.requestFailed') : status?.lastError ? failureMessage(status) : ''
  async function request(input: MemorySettingsRequest): Promise<void> {
    setConfirmCount(0)
    setBusy(true)
    setRequestFailed(false)
    try { await workspace.memories(input) }
    catch { setRequestFailed(true) }
    finally { setBusy(false) }
  }
  if (viewing && active) return <MemoryList workspace={workspace} back={onBack} />
  return <div className="prefs-group memory-settings">
    <h2>{t('memories.title')}</h2>
    <p className="memory-intro">{t('memories.description')}</p>
    <div className="memory-card">
      <label className="memory-toggle">
        <span><strong>{t('memories.use')}</strong><small>{t('memories.useHelp', { minutes: __MEMORY_IDLE_MINUTES__ })}</small></span>
        <input type="checkbox" role="switch" checked={!!status?.useMemories} disabled={busy || !status?.enabled}
          onChange={event => { void request({ action: 'setSettings', useMemories: event.target.checked }) }} />
      </label>
      <div className="memory-plugin-state" data-enabled={String(!!status?.useMemories)}>
        <span role="status">{t('memories.saved', { count: status?.count ?? 0 })}
          {pendingCount > 0 && <> · {t('memories.pending', { count: pendingCount })}</>}
        </span>
        <strong>{t(!status?.enabled ? 'memories.pluginOff' : !status.useMemories ? 'memories.paused' :
          status.running ? 'memories.running' : 'memories.enabled')}</strong>
        <button type="button" className="cf-btn is-secondary is-sm memory-view" disabled={!active || busy}
          onClick={() => { setConfirmCount(0); onView() }}>
          {t('memories.view')}<ChevronRight aria-hidden="true" />
        </button>
      </div>
    </div>
    {error && <p className="memory-error" role="alert">{error}</p>}
    {canImport && confirmCount === historyCount ? <div className="memory-history-confirm">
      <p className="memory-intro" id="memoryHistoryHelp">{t('memories.historyHelp', { count: confirmCount })}</p>
      <div className="memory-actions">
        <button type="button" className="cf-btn is-ghost is-sm" autoFocus
          onClick={() => setConfirmCount(0)}>{t('memories.cancel')}</button>
        <button type="button" className="cf-btn is-primary is-sm" aria-describedby="memoryHistoryHelp" disabled={busy}
          onClick={() => { void request({ action: 'importHistory' }) }}>{t('memories.confirmHistory')}</button>
      </div>
    </div> : <div className="memory-actions">
      {historyCount > 0 && <button type="button" className="cf-btn is-secondary is-sm" disabled={busy || !canImport}
        onClick={() => setConfirmCount(historyCount)}>{t('memories.importHistory', { count: historyCount })}</button>}
      <button type="button" className="cf-btn is-ghost is-sm" disabled={busy || !status?.enabled ||
        (!status.count && !status.running && !status.lastError && !status.hasPending)}
        onClick={() => { void request({ action: 'reset' }) }}>{t('memories.reset')}</button>
    </div>}
  </div>
}

// The workspace snapshot already carries the status and each successful mutation
// returns a new snapshot. Opening settings does not require another RPC.
export function mountMemorySettings(node: Element | DocumentFragment, workspace: MemorySettingsWorkspace): MemorySettingsHandle {
  const root = createRoot(node)
  let shown = false, viewing = false, revision = -1
  let status: MemorySettingsStatus | undefined
  let lastCount: number | undefined
  // Drop the snapshot when access ends or records are removed. Additions can wait for refresh.
  const syncViewing = (value: MemorySettingsStatus | undefined): void => {
    const active = Boolean(value?.enabled && value.useMemories)
    const count = value?.count
    if (!active || (count !== undefined && lastCount !== undefined && count < lastCount)) viewing = false
    lastCount = count
  }
  const render = (): void => {
    const value = status ?? workspace.view?.()?.state?.memoryStatus
    syncViewing(value)
    root.render(shown ? <MemorySettings status={value} workspace={workspace} viewing={viewing} onView={onView} onBack={onBack} /> : null)
  }
  const onView = (): void => { viewing = true; render() }
  const onBack = (): void => { viewing = false; render() }
  return {
    show(value) {
      shown = value
      if (!value) viewing = false
      render()
    },
    syncStatus(value, next) {
      if (typeof next === 'number' && Number.isSafeInteger(next) && next < revision) return
      if (typeof next === 'number' && Number.isSafeInteger(next)) revision = next
      status = value
      syncViewing(value)
      if (shown) render()
    },
    dispose() { root.unmount() },
  }
}
