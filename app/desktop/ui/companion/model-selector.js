/**
 * Companion model & executor selector.
 * - Direct vendors are fetched/updated via ROUTES.models and sent with executor: 'pi'.
 * - CLI Codex option appears only when the host snapshot's executors array includes 'codex'.
 * - If Codex disappears while selected, keep it honestly marked unavailable instead of silently swapping.
 * - Switching happens explicitly in-page; never creates a workbench session or silently changes models.
 */
const MANAGE_VALUE = '__manage__'
const CODEX_VALUE = '__executor:codex__'

function makeOption(value, label, { disabled = false } = {}) {
  const opt = document.createElement('option')
  opt.value = value
  opt.textContent = label
  if (disabled) opt.disabled = true
  return opt
}

export function createModelSelector({
  select,
  routes,
  readOnly = false,
  getExecutors = () => [],
  onChange,
  onSwitchingChange,
  onError,
  t,
  fetcher = (...args) => globalThis.fetch(...args),
  navigate = url => { globalThis.location.href = url },
} = {}) {
  let providers = []
  let activeId = ''
  let executor = 'pi'
  let switching = false
  let disposed = false
  let lastExecutorsKey = ''

  function hasCodex() {
    return getExecutors().includes('codex')
  }

  function render() {
    if (!select || disposed) return
    const codexAvailable = hasCodex()
    const options = []
    if (!providers.length) {
      options.push(makeOption('', t('companion.model.empty')))
    } else {
      for (const p of providers) {
        const name = p.name || p.id
        const model = p.model || ''
        const label = model
          ? t('companion.model.directItem', { name, model })
          : t('companion.model.directItemNoModel', { name })
        options.push(makeOption(String(p.id), label))
      }
    }
    if (codexAvailable) {
      options.push(makeOption(CODEX_VALUE, t('companion.model.codex')))
    } else if (executor === 'codex') {
      options.push(makeOption(CODEX_VALUE, t('companion.model.codexLost'), { disabled: true }))
    }
    options.push(makeOption(MANAGE_VALUE, providers.length ? t('companion.model.manage') : t('companion.model.configure')))
    select.replaceChildren(...options)
    if (executor === 'codex') {
      select.value = CODEX_VALUE
    } else if (providers.length) {
      select.value = activeId && providers.some(p => String(p.id) === activeId) ? activeId : String(providers[0].id)
    } else {
      select.value = ''
    }
    select.disabled = Boolean(readOnly || switching)
  }

  async function load() {
    if (!select || disposed || !routes?.models) return
    try {
      const response = await fetcher(routes.models, { cache: 'no-store' })
      const body = await response.json().catch(() => null)
      if (disposed || !body) return
      providers = Array.isArray(body.providers) ? body.providers : []
      activeId = body.activeId ? String(body.activeId) : (providers[0] ? String(providers[0].id) : '')
      render()
    } catch {
      if (!disposed) render()
    }
  }

  function syncExecutors() {
    const key = JSON.stringify(getExecutors())
    if (key === lastExecutorsKey) return
    lastExecutorsKey = key
    render()
    onChange?.(executor)
  }

  async function handleChange() {
    if (switching || disposed) return
    const value = select.value
    if (value === MANAGE_VALUE) {
      render()
      if (routes?.modelsPage) navigate(routes.modelsPage)
      return
    }
    if (!value || readOnly) {
      render()
      return
    }
    if (value === CODEX_VALUE) {
      if (!hasCodex()) {
        render()
        onError?.(t('companion.model.codexUnavailable'))
        return
      }
      executor = 'codex'
      render()
      onChange?.(executor)
      return
    }
    const previousExecutor = executor
    const previousActive = activeId
    switching = true
    render()
    onSwitchingChange?.(true)
    let succeeded = false
    let switchError = null
    try {
      const response = await fetcher(routes.models, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ activeId: value }),
      })
      const body = await response.json().catch(() => null)
      if (!response.ok || body?.ok === false) {
        throw new Error(body?.message || body?.error || t('companion.model.switchFailed'))
      }
      executor = 'pi'
      activeId = value
      await load()
      succeeded = true
    } catch (error) {
      executor = previousExecutor
      activeId = previousActive
      switchError = error
    } finally {
      switching = false
      render()
      if (!disposed) {
        if (succeeded) onChange?.(executor)
        if (switchError) onError?.(switchError?.message || t('companion.model.switchFailed'))
        onSwitchingChange?.(false)
      }
    }
  }

  if (select) select.addEventListener('change', handleChange)
  void load()

  return {
    getExecutor: () => executor,
    isSwitching: () => switching,
    isExecutorAvailable: () => executor === 'pi' || hasCodex(),
    refresh: load,
    syncExecutors,
    dispose() {
      disposed = true
      if (select) select.removeEventListener('change', handleChange)
    },
  }
}
