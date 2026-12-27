import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { t, useLocale } from '../i18n.js'

function failureMessage({ lastError, failureReason }) {
  if (lastError === 'cleanup') return t('memories.cleanupFailed')
  const reason = failureReason === 'model' ? 'memories.modelFailed' :
    failureReason === 'storage' ? 'memories.storageFailed' : 'memories.extractionFailed'
  return t('memories.retry', { reason: t(reason) })
}

function MemorySettings({ status, workspace }) {
  useLocale()
  const [busy, setBusy] = useState(false)
  const [requestFailed, setRequestFailed] = useState(false)
  const [confirmCount, setConfirmCount] = useState(0)
  const canImport = status?.enabled && status.useMemories && status.historyCount > 0
  const error = requestFailed ? t('memories.requestFailed') : status?.lastError && failureMessage(status)
  async function request(input) {
    setConfirmCount(0)
    setBusy(true)
    setRequestFailed(false)
    try { await workspace.memories(input) }
    catch { setRequestFailed(true) }
    finally { setBusy(false) }
  }
  return <div className="prefs-group memory-settings">
    <h2>{t('memories.title')}</h2>
    <p className="memory-intro">{t('memories.description')}</p>
    <div className="memory-card">
      <label className="memory-toggle">
        <span><strong>{t('memories.use')}</strong><small>{t('memories.useHelp', { minutes: __MEMORY_IDLE_MINUTES__ })}</small></span>
        <input type="checkbox" role="switch" checked={!!status?.useMemories} disabled={busy || !status?.enabled}
          onChange={event => request({ action: 'setSettings', useMemories: event.target.checked })} />
      </label>
      <div className="memory-plugin-state" role="status" data-enabled={String(!!status?.useMemories)}>
        <span>{t('memories.saved', { count: status?.count ?? 0 })}
          {status?.pendingCount > 0 && <> · {t('memories.pending', { count: status.pendingCount })}</>}
        </span>
        <strong>{t(!status?.enabled ? 'memories.pluginOff' : !status.useMemories ? 'memories.paused' :
          status.running ? 'memories.running' : 'memories.enabled')}</strong>
      </div>
    </div>
    {error && <p className="memory-error" role="alert">{error}</p>}
    {canImport && confirmCount === status.historyCount ? <div className="memory-history-confirm">
      <p className="memory-intro" id="memoryHistoryHelp">{t('memories.historyHelp', { count: confirmCount })}</p>
      <div className="memory-actions">
        <button type="button" className="cf-btn is-ghost is-sm" autoFocus
          onClick={() => setConfirmCount(0)}>{t('memories.cancel')}</button>
        <button type="button" className="cf-btn is-primary is-sm" aria-describedby="memoryHistoryHelp" disabled={busy}
          onClick={() => request({ action: 'importHistory' })}>{t('memories.confirmHistory')}</button>
      </div>
    </div> : <div className="memory-actions">
      {status?.historyCount > 0 && <button type="button" className="cf-btn is-secondary is-sm" disabled={busy || !canImport}
        onClick={() => setConfirmCount(status.historyCount)}>{t('memories.importHistory', { count: status.historyCount })}</button>}
      <button type="button" className="cf-btn is-ghost is-sm" disabled={busy || !status?.enabled ||
        (!status.count && !status.running && !status.lastError && !status.hasPending)}
        onClick={() => request({ action: 'reset' })}>{t('memories.reset')}</button>
    </div>}
  </div>
}

// The workspace snapshot already carries the status and each successful mutation
// returns a new snapshot. Opening settings does not require another RPC.
export function mountMemorySettings(node, workspace) {
  const root = createRoot(node)
  let shown = false, status, revision = -1
  const render = () => {
    if (shown) root.render(<MemorySettings status={status ?? workspace.view()?.state?.memoryStatus} workspace={workspace} />)
  }
  return {
    show(value) { shown = value; render() },
    syncStatus(value, next) {
      if (Number.isSafeInteger(next) && next < revision) return
      if (Number.isSafeInteger(next)) revision = next
      status = value
      render()
    },
    dispose() { root.unmount() },
  }
}
