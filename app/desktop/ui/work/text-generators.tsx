import React, { useState, useSyncExternalStore, type FormEvent } from 'react'
import { Check, Globe, RefreshCw, Trash2 } from 'lucide-react'
import { connectionNames, type CatalogEdit, type CatalogModel } from '../../providers/algorithms/catalog.ts'
import { drivers, providerNames } from '../../work/drivers.ts'
import { t } from '../i18n.ts'
import { Dropdown } from './dropdown.tsx'
import { ProviderModels, Switch, Tool } from './provider-models.tsx'

export interface ProviderImpactLike {
  readonly threads?: number
  readonly companion?: boolean
  readonly roles?: number
}

export interface GeneratorRow {
  readonly id: string
  readonly name: string
  readonly displayName?: string
  readonly kind: string
  readonly endpoint: string
  readonly hasKey: boolean
  readonly enabled: boolean
  readonly chat?: boolean
  readonly legacyHttp?: boolean
  readonly revision: string
  readonly generation: string
  readonly contextWindow?: number
  readonly models: readonly string[]
  readonly catalog: readonly CatalogModel[]
  readonly impact?: ProviderImpactLike
}

export interface TextGeneratorSelection {
  readonly provider: string
  readonly model: string
  readonly reconfirm?: boolean
}

export interface TextGeneratorsData {
  readonly generators: readonly GeneratorRow[]
  readonly selections: Readonly<Record<string, TextGeneratorSelection | null | undefined>>
  readonly cleanup: boolean
  readonly connected?: string
}

export interface TextGeneratorsResponse extends Partial<TextGeneratorsData> {
  readonly ok?: boolean
}

export interface TextGeneratorHostProvider {
  readonly driver?: string
  readonly name?: string
  readonly displayName?: string
  readonly enabled?: boolean
  readonly available?: boolean
  readonly generation?: string
  readonly removed?: readonly string[]
  readonly models?: readonly CatalogModel[]
}

export interface TextGeneratorsWorkspace {
  providers(input: Record<string, unknown>): Promise<unknown>
}

export interface TextGeneratorsSnapshot {
  readonly data: TextGeneratorsData | null
  readonly error: string
  readonly busy: boolean
}

export interface TextGeneratorsController {
  subscribe(listener: () => void): () => void
  getSnapshot(): TextGeneratorsSnapshot
  setEnabled(enabled: boolean): void
  run(input: Record<string, unknown>): Promise<TextGeneratorsResponse | undefined>
  reload(): Promise<TextGeneratorsResponse | undefined>
  fail(message: string): void
  dispose(): void
}

export interface TextGeneratorsState extends TextGeneratorsSnapshot {
  readonly fail: (message: string) => void
  readonly run: (input: Record<string, unknown>) => Promise<TextGeneratorsResponse | undefined>
}

interface AffectedEntry {
  readonly id: string
  readonly impact?: ProviderImpactLike
}

interface PendingSelection {
  readonly name: TaskKey
  readonly text: string
  readonly input: Record<string, unknown>
}

type TaskKey = 'title' | 'git' | 'speech' | 'memory'

interface ConnectionItem {
  readonly id: string
  readonly cli?: boolean
  readonly name: string
  readonly displayName?: string
  readonly enabled: boolean
  readonly kind?: string
  readonly hasKey?: boolean
  readonly catalog: readonly CatalogModel[]
  readonly models?: readonly string[]
  readonly removed?: readonly string[]
  readonly generation?: string
}

const TASKS: readonly TaskKey[] = ['title', 'git', 'speech', 'memory']
const taskLabel = (key: TaskKey): string =>
  t(key === 'title' || key === 'memory' ? 'textGeneration.' + key : 'models.' + key)
const inherited = (selections: TextGeneratorsData['selections'], key: TaskKey): TextGeneratorSelection | null | undefined =>
  selections[key] || selections.title

function targetLabel(row: ConnectionItem, id: string, model = row.catalog.find(m => m.id === id)): string {
  return (row.displayName || row.name) + ' · ' + (model?.displayName || model?.name || id)
}

const PROVIDER_NAME_MAP = new Map<string, string>(Object.entries(providerNames))
const TEXT_DRIVERS = new Set<string>(
  Object.entries(drivers).filter(([, spec]) => 'text' in spec && spec.text).map(([id]) => id),
)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

const isCatalogModel = (value: unknown): value is CatalogModel =>
  isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string'

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string')

function isGeneratorRow(value: unknown): value is GeneratorRow {
  return isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.endpoint === 'string' &&
    typeof value.hasKey === 'boolean' &&
    typeof value.enabled === 'boolean' &&
    typeof value.revision === 'string' &&
    typeof value.generation === 'string' &&
    isStringArray(value.models) &&
    Array.isArray(value.catalog) &&
    value.catalog.every(isCatalogModel)
}

function isSelectionMap(value: unknown): value is TextGeneratorsData['selections'] {
  if (!isRecord(value)) return false
  for (const entry of Object.values(value)) {
    if (entry == null) continue
    if (!isRecord(entry) || typeof entry.provider !== 'string' || typeof entry.model !== 'string') return false
  }
  return true
}

function asTextGeneratorsResponse(value: unknown): TextGeneratorsResponse | undefined {
  if (!isRecord(value)) return undefined
  if ('generators' in value) {
    if (!Array.isArray(value.generators) || !value.generators.every(isGeneratorRow) || !isSelectionMap(value.selections)) {
      return undefined
    }
    return {
      generators: value.generators,
      selections: value.selections,
      cleanup: Boolean(value.cleanup),
      ...(typeof value.connected === 'string' ? { connected: value.connected } : {}),
    }
  }
  return typeof value.ok === 'boolean' ? { ok: value.ok } : {}
}

function parseChoice(raw: string): readonly [string | null, string | null] | null {
  if (!raw) return [null, null]
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return [parsed[0], parsed[1]]
    }
  } catch {
    return null
  }
  return null
}

function supportsTextDriver(driver: string | undefined): boolean {
  return Boolean(driver && TEXT_DRIVERS.has(driver))
}

export function affected(entry: AffectedEntry, data: TextGeneratorsData | null | undefined): string {
  const selections = data?.selections
  const names = selections ? TASKS.filter(key => inherited(selections, key)?.provider === entry.id).map(taskLabel) : []
  if (entry.impact?.companion) names.unshift(t('models.whisper'))
  if (entry.impact?.threads) names.push(t('models.threads', { count: entry.impact.threads }))
  if (entry.impact?.roles) names.push(t('models.roles', { count: entry.impact.roles }))
  return names.length ? t('models.affected', { names: names.join(' · ') }) : ''
}

function generatorConnections(
  data: TextGeneratorsData,
  providers: Readonly<Record<string, TextGeneratorHostProvider | undefined>> | undefined,
): ConnectionItem[] {
  const rows: ConnectionItem[] = [...data.generators]
  if (providers) {
    for (const [id, provider] of Object.entries(providers)) {
      if (!provider || !supportsTextDriver(provider.driver)) continue
      rows.push({
        id,
        cli: true,
        name: provider.name || PROVIDER_NAME_MAP.get(id) || id,
        enabled: Boolean(provider.enabled && provider.available),
        displayName: provider.displayName,
        catalog: provider.models ?? [],
        removed: provider.removed,
        generation: provider.generation,
      })
    }
  }
  return connectionNames(rows)
}

export function createTextGenerators(workspace: TextGeneratorsWorkspace): TextGeneratorsController {
  let data: TextGeneratorsData | null = null
  let error = ''
  let busy = false
  let enabled = false
  let disposed = false
  let needsReload = false
  let epoch = 0
  let snapshot: TextGeneratorsSnapshot = { data, error, busy }
  const listeners = new Set<() => void>()

  const emit = (): void => {
    snapshot = { data, error, busy }
    for (const listener of listeners) listener()
  }

  async function run(input: Record<string, unknown>): Promise<TextGeneratorsResponse | undefined> {
    if (disposed || !enabled || busy) return undefined
    const reqEpoch = epoch
    busy = true
    error = ''
    emit()
    try {
      const raw = await workspace.providers({ action: 'textGenerators', ...input })
      if (disposed || reqEpoch !== epoch) return undefined
      const next = asTextGeneratorsResponse(raw)
      if (next && Array.isArray(next.generators) && next.selections) {
        data = {
          generators: next.generators,
          selections: next.selections,
          cleanup: Boolean(next.cleanup),
          ...(next.connected !== undefined ? { connected: next.connected } : {}),
        }
      }
      return next
    } catch (err) {
      if (disposed || reqEpoch !== epoch) return undefined
      error = err instanceof Error ? err.message : String(err)
      return undefined
    } finally {
      if (!disposed && reqEpoch === epoch) {
        busy = false
        if (needsReload && enabled) {
          needsReload = false
          emit()
          void run({ op: 'read' })
        } else {
          emit()
        }
      }
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => snapshot,
    setEnabled(next) {
      if (disposed || next === enabled) return
      enabled = next
      if (!next) {
        epoch++
        needsReload = false
        data = null
        error = ''
        busy = false
        emit()
        return
      }
      void run({ op: 'read' })
    },
    run,
    reload() {
      if (disposed || !enabled) return Promise.resolve(undefined)
      if (busy) {
        needsReload = true
        return Promise.resolve(undefined)
      }
      return run({ op: 'read' })
    },
    fail(message) {
      if (disposed || error === message) return
      error = message
      emit()
    },
    dispose() {
      if (disposed) return
      disposed = true
      enabled = false
      needsReload = false
      epoch++
      listeners.clear()
    },
  }
}

export function useTextGenerators(store: TextGeneratorsController): TextGeneratorsState {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  return { ...snapshot, fail: store.fail, run: store.run }
}

// Secret values only live in the input until submit. The host decides whether
// the original credential can be reused for this exact endpoint and protocol.
export function ApiConnection({ entry, generators, done, confirm, scoped, cancel }: {
  readonly entry?: GeneratorRow
  readonly generators: TextGeneratorsState
  readonly done: (id?: string) => void
  readonly confirm?: (entry: GeneratorRow, message: string, apply: () => void) => void
  readonly scoped?: boolean
  readonly cancel: () => void
}) {
  const { busy, run } = generators
  const [kind, setKind] = useState(entry?.kind || 'compatible')
  const [name, setName] = useState(entry?.name || '')
  const [endpoint, setEndpoint] = useState(entry?.endpoint || '')
  const [clearKey, clear] = useState(false)
  const [enabled, toggle] = useState(true)
  const [tested, testedModel] = useState('')
  const reuse = Boolean(entry?.hasKey && kind === entry.kind && endpoint === entry.endpoint && !clearKey)
  const first = entry?.catalog.find(m => !m.hidden) || entry?.catalog[0]
  const save = async (input: Record<string, unknown>): Promise<boolean> => {
    const response = await run({ op: 'connect', id: entry?.id, revision: entry?.revision, ...input })
    if (response) {
      if (input.name !== undefined) {
        setName(String(input.name).trim())
        const saved = response.generators?.find(item => item.id === response.connected)
        setEndpoint(saved?.endpoint || '')
        clear(false)
      }
      done(response.connected)
      testedModel('')
    }
    return Boolean(response)
  }
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    const form = event.currentTarget
    const fields = new FormData(form)
    const model = String(fields.get('model') ?? '').trim()
    const key = String(fields.get('key') ?? '')
    const next: Record<string, unknown> = {
      name,
      kind,
      endpoint,
      key,
      clearKey,
      contextWindow: Number(String(fields.get('contextWindow') ?? '')),
      ...(entry ? { keepModels: true } : { enabled, ...(model ? { models: [model] } : {}) }),
    }
    const keyInput = form.elements.namedItem('key')
    if (keyInput instanceof HTMLInputElement) keyInput.value = ''
    if (entry && confirm && (key || clearKey || kind !== entry.kind || endpoint !== entry.endpoint)) {
      confirm(entry, t('models.changeAccount'), () => { void save(next) })
    } else {
      void save(next)
    }
  }
  const modelEntry = entry ? { driver: 'api' as const, hidden: entry.catalog.filter(m => m.hidden).map(m => m.id) } : null
  return <div className={entry ? 'pr-detail' : ''}>
    {entry && <>
      <div className="pr-head"><Globe /><h2 className="pr-grow">{entry.displayName || entry.name}</h2>
        <Tool label={t('models.remove')} disabled={busy} onClick={() => confirm?.(entry, t('providers.deletePrompt'), () => {
          void (async () => {
            if (await run({ op: 'remove', id: entry.id, revision: entry.revision })) done()
          })()
        })}><Trash2 /></Tool>
      </div>
      {scoped && <small>{t('models.apiScope')}</small>}
      {entry.legacyHttp && <small role="alert">{t('models.legacyHttp')}</small>}
      <div className="pr-account"><strong>{t('models.status')}</strong>
        <small>{entry.enabled ? t(entry.chat ? 'models.direct' : 'models.auxOnly') : t('models.disabled')}</small>
        <div className="pr-actions">
          <button disabled={busy || !first || !entry.enabled} onClick={() => {
            if (!first) return
            testedModel('')
            void (async () => {
              if (await run({ op: 'test', provider: entry.id, model: first.id, generation: entry.generation })) testedModel(first.id)
            })()
          }}>{tested === first?.id ? <><Check />{t('textGeneration.modelReady')}</> : t('models.testConnection')}</button>
          <button disabled={busy || !entry.enabled} onClick={() => { void save({ discover: true }) }}><RefreshCw />{t('models.discover')}</button>
        </div>
      </div>
      <h3>{t('models.config')}</h3>
    </>}
    <form className="tg-form" onSubmit={submit}>
      <label>{t('models.protocol')}<Dropdown aria-label={t('models.protocol')} value={kind} onChange={e => {
        setKind(e.target.value)
        setEndpoint(e.target.value === entry?.kind ? entry.endpoint : '')
      }}>
        <option value="compatible">{t('models.compatible')}</option>
        <option value="openai">OpenAI</option><option value="anthropic">Anthropic</option>
      </Dropdown></label>
      <label>{t('models.name')}<input name="name" required value={name} onChange={e => setName(e.target.value)} /></label>
      {kind === 'compatible' && <label>{t('models.endpoint')}<input required type="url" name="endpoint" value={endpoint}
        placeholder="https://example.com/v1" onChange={e => setEndpoint(e.target.value)} /></label>}
      <label>{t('models.key')}<input key={kind + ':' + endpoint} type="password" autoComplete="off" spellCheck="false"
        name="key" required={kind !== 'compatible' && !reuse} placeholder={reuse ? t('models.savedKey') : t('models.enterKey')} /></label>
      {kind === 'compatible' && Boolean(entry?.hasKey) && <label>{t('models.clearKey')}<input type="checkbox" checked={clearKey}
        onChange={e => clear(e.target.checked)} /></label>}
      {!entry && <label>{t('models.modelId')}<input name="model" placeholder={t('models.discoveryHint')} /></label>}
      <label>{t('models.context')}<input name="contextWindow" type="number" min="1" defaultValue={entry?.contextWindow || ''}
        placeholder={t('models.optional')} /></label>
      {!entry && <label>{t('models.enable')}<Switch label={t('models.enable')} checked={enabled} onChange={toggle} /></label>}
      <small>{t('models.keyHint')}</small>
      <div className="pr-actions">
        <button type="button" onClick={cancel}>{t('providers.cancel')}</button>
        <button className="pr-primary" disabled={busy}>{t(entry ? 'models.save' : 'models.connect')}</button>
      </div>
    </form>
    {entry && modelEntry && <ProviderModels entry={modelEntry} health={{ models: entry.catalog }} editApi={(catalogEdit: CatalogEdit) =>
      catalogEdit.action === 'remove' && confirm
        ? (confirm(entry, t('models.removeModel'), () => { void save({ catalogEdit }) }), false)
        : save({ catalogEdit })} />}
  </div>
}

function ModelRow({ name, data, choices, connections, run, busy, pending, setPending }: {
  readonly name: TaskKey
  readonly data: TextGeneratorsData
  readonly choices: readonly ConnectionItem[]
  readonly connections: readonly ConnectionItem[]
  readonly run: TextGeneratorsState['run']
  readonly busy: boolean
  readonly pending: PendingSelection | null
  readonly setPending: (next: PendingSelection | null) => void
}) {
  const label = taskLabel(name)
  const selected = data.selections[name]
  const value = selected ? JSON.stringify([selected.provider, selected.model]) : ''
  const effective = inherited(data.selections, name)
  const automatic = name === 'title' ? t('textGeneration.autoCurrentCli') :
    name === 'memory' && !data.selections.title ? t('textGeneration.autoLocalDefault') : t('textGeneration.followTitle')
  const [tested, setTested] = useState('')
  const current = choices.find(c => c.id === effective?.provider)
  const listed = !effective || Boolean(current?.catalog.some(m => m.id === effective.model && !m.hidden))
  const valid = !effective || Boolean(current && !effective.reconfirm &&
    (current.cli ? !current.removed?.includes(effective.model) : current.models?.includes(effective.model)))
  const known = connections.find(c => c.id === effective?.provider)
  const caption = effective ? (known ? targetLabel(known, effective.model) : effective.provider + ' · ' + effective.model) : ''
  const disabled = busy || (name === 'speech' && !data.cleanup)
  const token = JSON.stringify([effective, current?.generation])
  function change(raw: string): void {
    const parsed = parseChoice(raw)
    if (!parsed) return
    const [provider, model] = parsed
    const row = provider !== null ? choices.find(c => c.id === provider) : undefined
    const target = row && model !== null ? targetLabel(row, model) : automatic
    const followers = TASKS.slice(1).filter(key => !data.selections[key]).map(taskLabel)
    const text = name === 'memory' ? t('models.confirmMemory', { target })
      : name === 'title' && followers.length ? t('models.confirmFollowers', { target, names: followers.join(' · ') }) : ''
    const input = { op: 'select', name, provider, model, generation: row?.generation }
    setTested('')
    setPending(text ? { name, text, input } : null)
    if (!text) void run(input)
  }
  return <>
    <div className="pr-line">
      <div className="pr-grow"><strong>{label}</strong><small>{t(name === 'title' || name === 'memory' ? 'textGeneration.' + name + 'Help' : 'models.' + name + 'Help')}</small>
        {!valid ? <small className="pr-warning">{t('models.invalid', { target: caption })}</small> :
          !selected && effective && <small>{caption}</small>}
      </div>
      <div className="pr-value">
        <Dropdown aria-label={t('textGeneration.modelPicker', { label })} value={selected?.reconfirm ? 'stale' : value}
          disabled={disabled} onChange={e => change(e.target.value)}>
          <option value="">{automatic}</option>
          {selected && (!listed || !valid) && <option value={selected.reconfirm ? 'stale' : value} disabled={!valid}>
            {caption}{!valid && ' · ' + t('textGeneration.unavailable')}</option>}
          {choices.map(c => <optgroup key={c.id} label={c.displayName || c.name}>{c.catalog.filter(m => !m.hidden).map(model =>
            <option key={model.id} value={JSON.stringify([c.id, model.id])}>{targetLabel(c, model.id, model)}</option>)}</optgroup>)}
        </Dropdown>
        {effective && <button disabled={disabled || !valid} aria-label={t('textGeneration.testModel', { label })} onClick={() => {
          if (!effective || !current) return
          setTested('')
          void (async () => {
            if (await run({ op: 'test', name, provider: effective.provider, model: effective.model, generation: current.generation })) {
              setTested(token)
            }
          })()
        }}>{tested === token ? <><Check />{t('textGeneration.modelReady')}</> : t('textGeneration.test')}</button>}
      </div>
    </div>
    {pending?.name === name && <div className="pr-box" role="alert">{pending.text}
      <div className="pr-actions"><button onClick={() => setPending(null)}>{t('providers.cancel')}</button>
        <button className="pr-primary" disabled={busy} onClick={() => { void run(pending.input); setPending(null) }}>{t('providers.confirm')}</button>
      </div></div>}
  </>
}

export function TextGenerators({ providers, generators }: {
  readonly providers?: Readonly<Record<string, TextGeneratorHostProvider | undefined>>
  readonly generators: TextGeneratorsState
}) {
  const { data, busy, run } = generators
  const [pending, setPending] = useState<PendingSelection | null>(null)
  if (!data) return <small>{t('textGeneration.loading')}</small>
  const connections = generatorConnections(data, providers)
  const choices = connections.filter(row => row.enabled && (row.cli || row.kind === 'compatible' || row.hasKey))
  return <section className="tg">
    <div className="tg-card">
      {TASKS.map(name => <ModelRow key={name} name={name} data={data} choices={choices} connections={connections}
        run={run} busy={busy} pending={pending} setPending={setPending} />)}
      <div className="pr-line"><div className="pr-grow"><strong>{t('models.cleanup')}</strong>
        <small>{t('models.cleanupHelp')}</small></div>
        <Switch label={t('models.cleanup')} checked={data.cleanup} disabled={busy}
          onChange={enabled => { void run({ op: 'cleanup', enabled }) }} /></div>
    </div>
    <small>{t('textGeneration.dataSharing')}</small>
  </section>
}
