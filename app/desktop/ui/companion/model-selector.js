// The native select is enhanced by the shared desktop dropdown. Each option
// captures the exact instance and generation seen when the menu was opened.
function option(value, label, disabled = false) {
  const item = document.createElement('option')
  item.value = value
  item.textContent = label
  item.disabled = disabled
  return item
}

export function createModelSelector({
  select, effortSelect, routes, readOnly = false, getExecutors = () => [],
  onChange, onSwitchingChange, onError, t, fetcher = (...args) => globalThis.fetch(...args),
} = {}) {
  let providers = [], selection = null, unavailable = false, switching = false, disposed = false
  let revision = 0, lastExecutorsKey = ''
  const targets = new Map()
  const executor = () => selection?.provider?.startsWith('codex') ? 'codex' : 'pi'
  const available = () => !!selection && !unavailable
  const valueOf = (id, model) => JSON.stringify([id, model])

  function render() {
    if (!select || disposed) return
    targets.clear()
    const options = []
    const current = selection && valueOf(selection.provider, selection.model)
    let levels
    for (const row of providers) {
      const group = document.createElement('optgroup')
      group.label = row.displayName || row.name
      const models = row.executor === 'codex' ? [{ id: '', name: t('models.cliDefault') }, ...row.models] : row.models
      for (const model of models) {
        const value = valueOf(row.id, model.id)
        if (model.hidden && current !== value) continue
        targets.set(value, { provider: row.id, model: model.id, generation: row.generation, effort: model.defaultEffort || '' })
        group.appendChild(option(value, group.label + ' · ' + (model.displayName || model.name)))
        if (current === value && !unavailable) levels = model.efforts
      }
      if (group.children.length) options.push(group)
    }
    if (!selection) options.unshift(option('', t(options.length ? 'models.choose' : 'companion.model.empty'), true))
    else if (unavailable || !targets.has(current)) {
      const row = providers.find(row => row.id === selection.provider)
      const name = row?.displayName || row?.name || selection.provider
      const target = name + ' · ' + (selection.model || t('models.cliDefault'))
      options.unshift(option('', unavailable ? t('models.invalid', { target }) : target, true))
    }
    select.replaceChildren(...options)
    select.value = available() && targets.has(current) ? current : ''
    select.disabled = !!(readOnly || switching)
    if (effortSelect) {
      effortSelect.hidden = !levels?.length
      effortSelect.disabled = select.disabled
      effortSelect.replaceChildren(...(levels || []).map(id => option(id, id)))
      effortSelect.value = selection?.effort || ''
    }
  }
  function apply(body) {
    if (!Array.isArray(body?.providers)) throw new Error(t('companion.model.switchFailed'))
    providers = body.providers
    selection = body.selection
    unavailable = !!body.unavailable
    render()
  }
  async function load() {
    if (!select || disposed || switching || !routes?.models) return
    const stamp = ++revision
    try {
      const response = await fetcher(routes.models, { cache: 'no-store' })
      const body = await response.json()
      if (disposed || stamp !== revision) return
      if (!response.ok || body.ok === false) throw new Error(body.message || t('companion.model.switchFailed'))
      apply(body)
      onChange?.(executor())
    } catch (error) {
      if (!disposed && stamp === revision) {
        unavailable = true
        render()
        onChange?.(executor())
        onError?.(error.message)
      }
    }
  }
  async function change(next) {
    if (switching || disposed || readOnly || !next) return render()
    revision++
    switching = true
    render()
    onSwitchingChange?.(true)
    let error
    try {
      const response = await fetcher(routes.models, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ selection: next }),
      })
      const body = await response.json()
      if (!response.ok || body.ok === false) throw new Error(body?.message || body?.error || t('companion.model.switchFailed'))
      if (!disposed) apply(body)
    } catch (e) { error = e }
    finally {
      switching = false
      if (!disposed) {
        render()
        if (error) onError?.(error.message)
        else onChange?.(executor())
        onSwitchingChange?.(false)
      }
    }
  }
  const pick = () => change(targets.get(select.value))
  const effort = () => change({ ...selection, effort: effortSelect.value })
  select?.addEventListener('change', pick)
  select?.addEventListener('cf-dropdown-open', load)
  effortSelect?.addEventListener('change', effort)
  globalThis.addEventListener?.('focus', load)
  document.addEventListener?.('cf-models-changed', load)
  void load()
  return {
    getExecutor: executor, getSelection: () => selection, isSwitching: () => switching,
    isExecutorAvailable: available, refresh: load,
    syncExecutors() {
      const key = JSON.stringify(getExecutors())
      if (key === lastExecutorsKey) return
      if (lastExecutorsKey && executor() === 'codex') void load()
      lastExecutorsKey = key
    },
    dispose() {
      disposed = true
      select?.removeEventListener('change', pick)
      select?.removeEventListener('cf-dropdown-open', load)
      effortSelect?.removeEventListener('change', effort)
      globalThis.removeEventListener?.('focus', load)
      document.removeEventListener?.('cf-models-changed', load)
    },
  }
}
