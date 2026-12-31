// The native select is enhanced by the shared desktop dropdown. Each option
// captures the exact instance and generation seen when the menu was opened.
import type { CompanionFetcher } from './chat-bridge.ts'

export interface ModelSelectorModel {
  readonly id: string
  readonly name: string
  readonly displayName?: string
  readonly hidden?: boolean
  readonly efforts?: readonly string[]
  readonly defaultEffort?: string
}

export interface ModelSelectorProvider {
  readonly id: string
  readonly name: string
  readonly displayName?: string
  readonly generation?: string
  readonly executor?: string
  readonly models: readonly ModelSelectorModel[]
}

export interface ModelSelection {
  readonly provider: string
  readonly model: string
  readonly generation?: string
  readonly effort?: string
}

export interface ModelSelectorRoutes {
  readonly models?: string
}

export interface CreateModelSelectorOptions {
  readonly select?: HTMLSelectElement | null
  readonly effortSelect?: HTMLSelectElement | null
  readonly routes?: ModelSelectorRoutes
  readonly getExecutors?: () => readonly string[]
  readonly onChange?: (executor: 'pi' | 'codex') => void
  readonly onSwitchingChange?: (switching: boolean) => void
  readonly onError?: (message: string) => void
  readonly t: (key: string, params?: Readonly<Record<string, unknown>>) => string
  readonly fetcher?: CompanionFetcher
}

export interface ModelSelectorController {
  getExecutor(): 'pi' | 'codex'
  getSelection(): ModelSelection | null
  isSwitching(): boolean
  isExecutorAvailable(): boolean
  refresh(): Promise<void>
  syncExecutors(): void
  dispose(): void
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function isModelSelection(value: unknown): value is ModelSelection {
  return isRecord(value) && typeof value.provider === 'string' && typeof value.model === 'string'
}

function isModelInfo(value: unknown): value is ModelSelectorModel {
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string'
}

function isProviderInfo(value: unknown): value is ModelSelectorProvider {
  return isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    Array.isArray(value.models) &&
    value.models.every(isModelInfo)
}

function option(value: string, label: string, disabled = false): HTMLOptionElement {
  const item = document.createElement('option')
  item.value = value
  item.textContent = label
  item.disabled = disabled
  return item
}

function errorMessageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error) return error
  return fallback
}

export function createModelSelector({
  select,
  effortSelect,
  routes,
  getExecutors = () => [],
  onChange,
  onSwitchingChange,
  onError,
  t,
  fetcher = (url, init) => globalThis.fetch(url, init),
}: CreateModelSelectorOptions): ModelSelectorController {
  let providers: ModelSelectorProvider[] = []
  let selection: ModelSelection | null = null
  let unavailable = false
  let switching = false
  let disposed = false
  let revision = 0
  let lastExecutorsKey = ''
  const targets = new Map<string, ModelSelection>()
  const executor = (): 'pi' | 'codex' => (selection?.provider?.startsWith('codex') ? 'codex' : 'pi')
  const available = (): boolean => Boolean(selection) && !unavailable
  const valueOf = (id: string, model: string): string => JSON.stringify([id, model])

  function render(): void {
    if (!select || disposed) return
    targets.clear()
    const options: (HTMLOptGroupElement | HTMLOptionElement)[] = []
    const current = selection ? valueOf(selection.provider, selection.model) : null
    let levels: readonly string[] | undefined
    for (const row of providers) {
      const group = document.createElement('optgroup')
      group.label = row.displayName || row.name
      const models: readonly ModelSelectorModel[] = row.executor === 'codex'
        ? [{ id: '', name: t('models.cliDefault') }, ...row.models]
        : row.models
      for (const model of models) {
        const value = valueOf(row.id, model.id)
        if (model.hidden && current !== value) continue
        targets.set(value, { provider: row.id, model: model.id, generation: row.generation, effort: model.defaultEffort || '' })
        group.appendChild(option(value, group.label + ' · ' + (model.displayName || model.name)))
        if (current === value && !unavailable) levels = model.efforts
      }
      if (group.children.length) options.push(group)
    }
    if (!selection) {
      options.unshift(option('', t(options.length ? 'models.choose' : 'companion.model.empty'), true))
    } else if (unavailable || !current || !targets.has(current)) {
      const row = providers.find(entry => entry.id === selection?.provider)
      const name = row?.displayName || row?.name || selection.provider
      const target = name + ' · ' + (selection.model || t('models.cliDefault'))
      options.unshift(option('', unavailable ? t('models.invalid', { target }) : target, true))
    }
    select.replaceChildren(...options)
    select.value = available() && current && targets.has(current) ? current : ''
    select.disabled = switching
    if (effortSelect) {
      effortSelect.hidden = !levels?.length
      effortSelect.disabled = select.disabled
      effortSelect.replaceChildren(...(levels || []).map(id => option(id, id)))
      effortSelect.value = selection?.effort || ''
    }
  }

  function apply(body: unknown): void {
    if (!isRecord(body) || !Array.isArray(body.providers) || !body.providers.every(isProviderInfo)) {
      throw new Error(t('companion.model.switchFailed'))
    }
    providers = body.providers
    selection = isModelSelection(body.selection) ? body.selection : null
    unavailable = Boolean(body.unavailable)
    render()
  }

  async function load(): Promise<void> {
    if (!select || disposed || switching || !routes?.models) return
    const stamp = ++revision
    try {
      const response = await fetcher(routes.models, { cache: 'no-store' })
      const body = await response.json()
      if (disposed || stamp !== revision) return
      const payload = isRecord(body) ? body : null
      if (!response.ok || payload?.ok === false) {
        throw new Error(typeof payload?.message === 'string' && payload.message ? payload.message : t('companion.model.switchFailed'))
      }
      apply(payload)
      onChange?.(executor())
    } catch (error: unknown) {
      if (!disposed && stamp === revision) {
        unavailable = true
        render()
        onChange?.(executor())
        onError?.(errorMessageOf(error, t('companion.model.switchFailed')))
      }
    }
  }

  async function change(next: ModelSelection | undefined): Promise<void> {
    if (switching || disposed || !next || !routes?.models) return render()
    revision++
    switching = true
    render()
    onSwitchingChange?.(true)
    let error: unknown
    try {
      const response = await fetcher(routes.models, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ selection: next }),
      })
      const body = await response.json()
      const payload = isRecord(body) ? body : null
      if (!response.ok || payload?.ok === false) {
        const message = typeof payload?.message === 'string' && payload.message
          ? payload.message
          : typeof payload?.error === 'string' && payload.error
            ? payload.error
            : t('companion.model.switchFailed')
        throw new Error(message)
      }
      if (!disposed) apply(payload)
    } catch (caught: unknown) {
      error = caught
    } finally {
      switching = false
      if (!disposed) {
        render()
        if (error) onError?.(errorMessageOf(error, t('companion.model.switchFailed')))
        else onChange?.(executor())
        onSwitchingChange?.(false)
      }
    }
  }

  const pick = () => {
    if (select) void change(targets.get(select.value))
  }
  const effort = () => {
    if (selection && effortSelect) void change({ ...selection, effort: effortSelect.value })
  }
  select?.addEventListener('change', pick)
  select?.addEventListener('cf-dropdown-open', load)
  effortSelect?.addEventListener('change', effort)
  globalThis.addEventListener?.('focus', load)
  document.addEventListener?.('cf-models-changed', load)
  void load()

  return {
    getExecutor: executor,
    getSelection: () => selection,
    isSwitching: () => switching,
    isExecutorAvailable: available,
    refresh: load,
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
