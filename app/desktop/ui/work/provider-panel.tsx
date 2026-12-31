// T3 Code ProviderSettingsPanel / ProviderInstanceCard, adapted to the local work plugins.
import React, { useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Check, ChevronDown, Eye, EyeOff, Globe, Laptop, Lock, Pencil, Plus, RefreshCw, Trash2, Undo2, X } from 'lucide-react'
import { connectionNames } from '../../providers/algorithms/catalog.ts'
import { authMethods, defaults, effective, providerNames, suggestInstance, type AgyAuthMethod, type ProviderConfig, type ProviderEnvEntry, type ProviderModelEntry } from '../../work/algorithms/provider-settings.ts'
import { t, useLocale } from '../i18n.ts'
import { Dropdown } from './dropdown.tsx'
import { ProviderModels, Switch, Tool, type ProviderModelsHealth, type ProviderModelsPatch } from './provider-models.tsx'
import {
  affected,
  ApiConnection,
  createTextGenerators,
  TextGenerators,
  useTextGenerators,
  type GeneratorRow,
  type ProviderImpactLike,
  type TextGeneratorHostProvider,
  type TextGeneratorsController,
  type TextGeneratorsState,
  type TextGeneratorsWorkspace,
} from './text-generators.tsx'

declare const __PROVIDER_COLOR__: string
declare const __PROVIDER_ID_LENGTH__: number
declare const __PROVIDER_REFRESH_MS__: number

type PanelTab = 'connections' | 'purposes'
type AddMethod = 'api' | 'cli'
type ProviderAction = 'read' | 'refresh' | 'add' | 'save' | 'delete' | 'scope' | 'reset' | 'login' | 'logout' | 'update' | 'cancel' | 'interval'

export interface ProviderProject {
  readonly id: string
  readonly name: string
  readonly path?: string
}

export interface ProviderUsageSummary {
  readonly primary?: number
  readonly secondary?: number
  readonly used?: number
  readonly size?: number
  readonly total?: number
}

export interface ProviderRow extends ProviderConfig {
  readonly displayName?: string
  readonly available?: boolean
  readonly authenticated?: boolean
  readonly email?: string
  readonly plan?: string
  readonly version?: string
  readonly plugin?: boolean
  readonly checkedAt?: number
  readonly checking?: boolean
  readonly operation?: string
  readonly error?: string
  readonly reason?: string
  readonly restricted?: boolean
  readonly usageEnabled?: boolean
  readonly usage?: ProviderUsageSummary
  readonly quota?: readonly number[]
  readonly overrides: Readonly<Record<string, boolean | undefined>>
  readonly impact?: ProviderImpactLike
  readonly models?: readonly ProviderModelEntry[]
  readonly modelsStatus?: string
  readonly modelError?: string
}

interface ApiConnectionRow extends GeneratorRow {
  readonly driver: 'api'
  readonly overrides: Readonly<Record<string, boolean | undefined>>
  readonly version?: string
  readonly color?: string
}

type ConnectionRow = ProviderRow | ApiConnectionRow

export interface ProviderPanelHostState {
  readonly projects: readonly ProviderProject[]
  readonly providers?: Readonly<Record<string, (ProviderModelsHealth & TextGeneratorHostProvider) | undefined>>
  readonly providerSettings?: unknown
  readonly providerRefreshSeconds?: number
  readonly textGeneration?: { readonly manage?: boolean; readonly importError?: boolean } | null | false
  readonly standalone?: boolean
  readonly deviceName?: string
}

export interface ProviderPanelRequest {
  readonly action: ProviderAction
  readonly id?: string
  readonly changes?: Partial<ProviderConfig> & { readonly apiKey?: string }
  readonly config?: Partial<ProviderConfig> & { readonly apiKey?: string }
  readonly projects?: readonly string[]
  readonly enabled?: boolean | null
  readonly seconds?: number
  readonly generation?: string
}

interface PendingConfirm {
  readonly message: string
  readonly detail: string
  readonly apply: () => void
}

export interface ProviderPanelSnapshot {
  readonly ready: boolean
  readonly state: ProviderPanelHostState | undefined
  readonly tab: PanelTab
  readonly adding: AddMethod
  readonly pending: PendingConfirm | null
  readonly form: number
  readonly rows: readonly ProviderRow[]
  readonly selected: string
  readonly projects: readonly string[]
  readonly error: string
  readonly saving: number
  readonly now: number
}

export interface ProviderPanelController {
  readonly generators: TextGeneratorsController
  subscribe(listener: () => void): () => void
  getSnapshot(): ProviderPanelSnapshot
  start(): void
  sync(ready: boolean, next: ProviderPanelHostState): void
  send(request: ProviderPanelRequest): Promise<boolean>
  setTab(tab: PanelTab): void
  setAdding(adding: AddMethod): void
  setProjects(projects: string[]): void
  setPending(pending: PendingConfirm | null): void
  fail(message: string): void
  select(id: string): void
  choose(id?: string): void
  add(): void
  confirm(entry: { readonly id: string; readonly impact?: ProviderImpactLike }, message: string, apply: () => void): false
  dispose(): void
}

export interface ProviderPanelHandle {
  show(active: boolean, requested?: string): void
  sync(ready: boolean, next: ProviderPanelHostState): void
}

const TABS: readonly PanelTab[] = ['connections', 'purposes']
const ACCOUNT_KEYS = new Set(['binaryPath', 'homePath', 'launchArgs', 'environment', 'authMethod', 'gcpProject', 'gcpLocation', 'apiKey'])
const POLL_MS = 600
const PROVIDER_NAME_MAP = new Map<string, string>(Object.entries(providerNames))
const AUTH_METHOD_SET = new Set<string>(Object.keys(authMethods))

const isAgyAuthMethod = (value: string): value is AgyAuthMethod => AUTH_METHOD_SET.has(value)
const driverLabel = (id: string): string => PROVIDER_NAME_MAP.get(id) ?? id
const label = (c: { readonly id: string; readonly name?: string; readonly displayName?: string }): string =>
  c.displayName || c.name || driverLabel(c.id)
const scrollActive = (node: HTMLElement | null): void => {
  node?.scrollIntoView({ block: 'nearest' })
}

function operationLabel(op: string): string {
  switch (op) {
    case 'check': return t('models.checking')
    case 'login': return t('models.signInProgress')
    case 'logout': return t('models.signOutProgress')
    case 'update': return t('models.updateProgress')
    default: return ''
  }
}

function status(c: ConnectionRow): string {
  if (c.driver === 'api') return t('models.apiStatus', { count: c.models.length, key: t(c.hasKey ? 'models.hasKey' : 'models.noKey') })
  if (c.restricted) return t(c.available ? 'models.restricted' : 'models.restrictedUnavailable')
  if (c.invalid) return c.reason || ''
  if (!c.plugin) return t('models.pluginOff')
  if (c.operation) return operationLabel(c.operation)
  if (c.error || c.reason) return c.error || c.reason || ''
  if (c.driver === 'dsh' && c.authenticated) return t('models.prepaid')
  if (c.authenticated) return t('models.authenticated') + (c.plan ? ' · ' + c.plan : '')
  return c.authenticated === false ? t('models.unauthenticated') : t('models.unchecked')
}

function pickProviderConfig(row: ProviderRow): ProviderConfig {
  return {
    id: row.id,
    driver: row.driver,
    enabled: row.enabled,
    usageAccess: row.usageAccess,
    name: row.name,
    color: row.color,
    binaryPath: row.binaryPath,
    homePath: row.homePath,
    launchArgs: row.launchArgs,
    authMethod: row.authMethod,
    gcpProject: row.gcpProject,
    gcpLocation: row.gcpLocation,
    environment: row.environment,
    customModels: row.customModels,
    labels: row.labels,
    hidden: row.hidden,
    favorites: row.favorites,
    modelOrder: row.modelOrder,
  }
}

function isProviderRowArray(value: unknown): value is ProviderRow[] {
  return Array.isArray(value)
}

function buildProviderPayload(
  request: ProviderPanelRequest,
  previous: ProviderRow | undefined,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { action: request.action }
  if (request.id !== undefined) payload.id = request.id
  if (request.changes && request.id && previous) {
    payload.config = { ...pickProviderConfig(previous), ...request.changes }
  } else if (request.config !== undefined) {
    payload.config = request.config
  }
  if (request.projects !== undefined) payload.projects = request.projects
  if (request.enabled !== undefined) payload.enabled = request.enabled
  if (request.seconds !== undefined) payload.seconds = request.seconds
  if (previous && request.action !== 'cancel') {
    payload.generation = previous.generation || ''
  }
  return payload
}

function Logo({ driver }: { readonly driver: string }) {
  if (driver === 'api') return <Globe aria-hidden="true" />
  const template = document.getElementById('sidebar-' + driver)
  const first = template instanceof HTMLTemplateElement ? template.content.firstElementChild : null
  const src = first instanceof HTMLImageElement ? first.src : ''
  return <img alt={driverLabel(driver)} aria-hidden="true" src={src} />
}

function Row({ title, hint, children }: { readonly title: string; readonly hint?: string; readonly children: ReactNode }) {
  return <div className="pr-line pr-field">
    <div className="pr-grow"><strong>{title}</strong>{hint && <small>{hint}</small>}</div>
    <div className="pr-value">{children}</div>
  </div>
}

function Field({ title, hint, value, placeholder, commit, secret, saved }: {
  readonly title: string
  readonly hint?: string
  readonly value?: string
  readonly placeholder?: string
  readonly commit: (next: string) => Promise<boolean> | boolean
  readonly secret?: boolean
  readonly saved?: boolean
}) {
  return <Row title={title} hint={hint}>
    <input key={value} type={secret ? 'password' : 'text'} autoComplete="off" aria-label={title} defaultValue={value}
      placeholder={saved ? t('models.replaceSecret') : placeholder}
      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur() }}
      onBlur={async e => {
        const node = e.currentTarget
        const next = node.value.trim()
        if (secret) node.value = ''
        if (next !== (value || '') && !(await commit(next))) node.value = value || ''
      }} />
    {saved && <Tool label={t('models.clearValue') + title} onClick={() => { void commit('') }}><X /></Tool>}
  </Row>
}

function Variables({ entries, patch }: {
  readonly entries: readonly ProviderEnvEntry[]
  readonly patch: (changes: Partial<ProviderConfig>) => Promise<boolean> | boolean
}) {
  const [index, setIndex] = useState(-1)
  const [sensitive, protect] = useState(false)
  const old = index >= 0 ? entries[index] : undefined
  const open = (i: number) => { setIndex(i); protect(entries[i]?.sensitive ?? true) }
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const name = String(fields.get('name') ?? '').trim()
    const value = String(fields.get('value') ?? '')
    const environment = [...entries]
    environment[index] = { name, sensitive, ...(value || !sensitive || name !== old?.name ? { value } : {}) }
    if (await patch({ environment })) setIndex(-1)
  }
  return <section>
    <h3>{t('models.environment')}</h3>
    <Row title={t('models.variables')} hint={t('models.variableHint')}>
      <button onClick={() => open(entries.length)}><Plus />{t('models.addVariable')}</button>
    </Row>
    {entries.map((v, i) => <div className="pr-line" key={v.name}>
      <div className="pr-grow">{v.name}<small>{v.sensitive ? t('models.secretSaved') : v.value}</small></div>
      <Tool label={t('models.editVariable') + v.name} onClick={() => open(i)}><Pencil /></Tool>
      <Tool label={t('models.removeVariable') + v.name} onClick={() => { setIndex(-1); void patch({ environment: entries.filter((_, j) => i !== j) }) }}><Trash2 /></Tool>
    </div>)}
    {index >= 0 && <form className="pr-box" key={index} onSubmit={event => { void submit(event) }}>
      <label>{t('models.variableName')}<input required name="name" defaultValue={old?.name} placeholder="NAME" /></label>
      <label>{t('models.variableValue')}<input required={!old?.sensitive || !sensitive} type={sensitive ? 'password' : 'text'} autoComplete="off" name="value"
        defaultValue={old?.value} placeholder={old?.sensitive ? t('models.keepValue') : t('models.value')} /></label>
      <div className="pr-actions"><label className="pr-grow"><input type="checkbox" checked={sensitive}
        onChange={e => protect(e.target.checked)} /><Lock size={13} />{t('models.protectValue')}</label>
        <button type="button" onClick={() => setIndex(-1)}>{t('providers.cancel')}</button><button>{t('models.saveVariable')}</button>
      </div>
    </form>}
  </section>
}

function Accent({ color, change }: { readonly color: string; readonly change: (color: string) => void }) {
  return <div className="pr-accent">
    <label style={{ color: color || undefined }} title={t('models.color')}>
      {color ? <i style={{ background: color }} /> : <Plus size={16} />}
      <input aria-label={t('models.color')} type="color" value={color || __PROVIDER_COLOR__} onChange={e => change(e.target.value)} />
    </label>
    {color && <Tool label={t('models.clearColor')} onClick={() => change('')}><X /></Tool>}
  </div>
}

function AddProvider({ rows, send, cancel }: {
  readonly rows: readonly ProviderRow[]
  readonly send: (request: ProviderPanelRequest) => Promise<boolean>
  readonly cancel: () => void
}) {
  const [driver, setDriver] = useState('codex')
  const [color, change] = useState('')
  const [pending, wait] = useState(false)
  const [name, rename] = useState('')
  const [custom, identify] = useState<string | null>(null)
  const [enabled, toggle] = useState(true)
  const suggested = suggestInstance(driver, name, rows, __PROVIDER_ID_LENGTH__)
  const rowIds = new Set(rows.map(row => row.id))
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const id = driver + '.' + String(fields.get('key') ?? '').trim()
    wait(true)
    try {
      await send({
        action: 'add',
        id,
        config: {
          ...defaults(id),
          enabled,
          color,
          name: String(fields.get('name') ?? '').trim(),
          binaryPath: String(fields.get('path') ?? '').trim(),
          homePath: String(fields.get('home') ?? '').trim(),
        },
      })
    } finally {
      wait(false)
    }
  }
  return <form className="pr-add" onSubmit={event => { void submit(event) }}>
    <div className="pr-actions">{Object.entries(providerNames).filter(([id]) => rowIds.has(id)).map(([id, text]) =>
      <button type="button" key={id} aria-pressed={id === driver} onClick={() => setDriver(id)}><Logo driver={id} />{text}</button>)}</div>
    <Row title={t('models.name')}><Accent color={color} change={change} /><input required aria-label={t('models.name')} name="name"
      onChange={e => rename(e.target.value)} placeholder={t('models.example')} /></Row>
    <Row title={t('models.instance')} hint={t('models.instanceHint')}>
      <span>{driver}.</span><input required name="key" aria-label={t('models.instance')} maxLength={__PROVIDER_ID_LENGTH__ - driver.length - 1}
        value={custom ?? suggested} onChange={e => identify(e.target.value)} pattern="[a-zA-Z0-9_\-]+" placeholder="work" />
    </Row>
    <Row title={t('models.binary')}><input name="path" aria-label={t('models.binary')} placeholder={driver} /></Row>
    {driver === 'codex' && <Row title={t('models.homePath')} hint={t('models.homeHint')}>
      <input name="home" aria-label={t('models.homePath')} placeholder="~/.codex" />
    </Row>}
    <Row title={t('models.enabledLabel')} hint={t('models.enabledHint')}>
      <Switch label={t('models.enableInstance')} checked={enabled} onChange={toggle} />
    </Row>
    <div className="pr-actions"><button type="button" onClick={cancel}>{t('providers.cancel')}</button><button className="pr-primary" disabled={pending}>{t('models.addInstance')}</button></div>
  </form>
}

function Usage({ entry, patch }: {
  readonly entry: ProviderRow
  readonly patch: (changes: Partial<ProviderConfig>) => Promise<boolean> | boolean
}) {
  const { usage, quota, usageAccess, driver } = entry
  const limits = quota?.length ? quota : [usage?.primary, usage?.secondary].filter((n): n is number => Number.isFinite(n))
  const values = [
    limits.length ? t('models.quotaUsed') + limits.map(n => n + '%').join(' · ') : '',
    usage?.size ? t('models.contextUsed') + usage.used + ' / ' + usage.size : '',
    usage?.total ? usage.total.toLocaleString() + ' tokens' : '',
  ].filter(Boolean)
  const hint = driver === 'cursor' ? t('models.cursorUsage') : t(driver === 'dsh' ? 'models.dshUsage' : 'models.usageHelp')
  return <Row title={t('models.usage')} hint={usageAccess && values.length ? values.join(' · ') : hint}>
    <Switch label={t('models.usage')} checked={Boolean(usageAccess)} onChange={next => { void patch({ usageAccess: next }) }} />
  </Row>
}

function Editor({ entry: c, health, send, scoped, generators, requestConfirm }: {
  readonly entry: ProviderRow
  readonly health?: ProviderModelsHealth
  readonly send: (request: ProviderPanelRequest) => Promise<boolean>
  readonly scoped: boolean
  readonly generators?: TextGeneratorsState | null
  readonly requestConfirm: ProviderPanelController['confirm']
}) {
  useLocale()
  const [reveal, show] = useState(false)
  const [confirm, ask] = useState<'' | 'reset' | 'delete' | 'login' | 'logout' | 'update'>('')
  const patch = (changes: Partial<ProviderConfig> & { readonly apiKey?: string }): Promise<boolean> | boolean => {
    const apply = () => send({ action: 'save', id: c.id, changes })
    if (changes.customModels && changes.customModels.length < c.customModels.length) {
      return requestConfirm(c, t('models.removeModel'), () => { void apply() })
    }
    return Object.keys(changes).some(key => ACCOUNT_KEYS.has(key)) && (c.impact?.threads || c.impact?.companion || affected(c, generators?.data))
      ? requestConfirm(c, t('models.changeAccount'), () => { void apply() })
      : apply()
  }
  const action = (name: ProviderAction) => { void send({ action: name, id: c.id }) }
  const codex = c.driver === 'codex'
  const cloud = c.authMethod === 'agent-platform' || c.authMethod === 'oauth-business'
  const keyAuth = c.authMethod === 'gemini-api-key' || c.authMethod === 'agent-platform'
  const title = label(c)
  const warning = affected(c, generators?.data)
  const prompts = {
    reset: t('models.resetPrompt'),
    delete: t('providers.deletePrompt'),
    logout: t('models.logoutPrompt'),
    login: t('models.loginPrompt'),
    update: t('models.updatePrompt'),
  }
  return <div className="pr-detail">
    <div className="pr-head"><Logo driver={c.driver} /><h2 className="pr-grow">{title}</h2>
      <code>{c.version ? 'v' + c.version : ''}</code>
      {!c.restricted && <Tool label={t('models.reset')} onClick={() => ask('reset')}><Undo2 /></Tool>}
      {c.id.includes('.') && <Tool label={t('providers.delete')} onClick={() => ask('delete')}><Trash2 /></Tool>}
    </div>
    {confirm && <div className="pr-box" role="alert">
      {prompts[confirm]}
      {confirm === 'delete' && Boolean(c.impact?.roles) && <div>{t('models.unbindRoles')}</div>}
      {(confirm === 'login' || confirm === 'logout') && <div>{t('models.loginImpact')}</div>}
      {warning && <div className="pr-grow">{warning}</div>}
      <div className="pr-actions">
        <button onClick={() => ask('')}>{t('providers.cancel')}</button>
        <button disabled={confirm === 'delete' && Boolean(generators?.busy)} onClick={() => { action(confirm); ask('') }}>{t('providers.confirm')}</button>
      </div>
    </div>}
    {scoped && <small>{t('models.projectHint')}</small>}
    <div className="pr-account">
      <strong>{t('models.status')}</strong>
      <div>{c.authenticated && c.email && !c.operation ? <>
        {t('models.signedIn')} <button className="pr-email" aria-label={reveal ? t('models.hideAccount') : t('models.showAccount')} onClick={() => show(!reveal)}>
          {reveal ? c.email : '••••••••••••••'}{reveal ? <EyeOff /> : <Eye />}</button> · {c.plan}
      </> : status(c)}</div>
      {!c.plugin && <small>{c.reason}</small>}
      {!c.restricted && c.driver !== 'dsh' && c.plugin && c.available && <div className="pr-actions">
        {c.operation && c.operation !== 'check' ? <button onClick={() => action('cancel')}>{t('models.cancelAction')}</button> : <>
          {!keyAuth && <button disabled={Boolean(c.operation)} onClick={() => ask('login')}>{c.authenticated ? t('models.switchAccount') : t('models.login')}</button>}
          {!keyAuth && c.authenticated && <button disabled={Boolean(c.operation)} onClick={() => ask('logout')}>{t('models.logout')}</button>}
          <button disabled={Boolean(c.operation)} onClick={() => {
            ask('update')
            const detail = document.querySelector('.pr-detail')
            if (detail) detail.scrollTop = 0
          }}>{t('models.update')}</button>
        </>}
      </div>}
    </div>
    <Row title={t('models.name')}>
      <Accent color={c.color} change={color => { void patch({ color }) }} />
      <input aria-label={t('models.name')} key={c.name} defaultValue={c.name} placeholder={driverLabel(c.driver)}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur() }}
        onBlur={async e => {
          const input = e.currentTarget
          const name = input.value.trim()
          if (name !== c.name && !(await patch({ name }))) input.value = c.name
        }} />
    </Row>
    {c.usageEnabled && <Usage entry={c} patch={patch} />}
    <section>
      <h3>{t('models.runtime')}</h3>
      {c.driver === 'agy' && <Row title={t('models.authMethod')} hint={t('models.authHint')}>
        <Dropdown aria-label={t('models.authMethod')} value={c.authMethod} onChange={e => {
          const next = e.target.value
          if (isAgyAuthMethod(next)) void patch({ authMethod: next })
        }}>
          {Object.entries(authMethods).map(([id, text]) => <option key={id} value={id}>
            {id === 'oauth-personal' ? t('models.google') : id === 'gemini-api-key' ? t('models.geminiKey') : text}</option>)}
        </Dropdown>
      </Row>}
      {keyAuth && <Field title={t('models.key')} hint={t('models.keyLocal')} secret saved={c.hasKey} commit={apiKey => patch({ apiKey })} />}
      {cloud && <>
        <Field title={t('models.gcpProject')} placeholder="my-project-id" value={c.gcpProject} commit={gcpProject => patch({ gcpProject })} />
        <Field title={t('models.gcpRegion')} placeholder="us-central1" value={c.gcpLocation} commit={gcpLocation => patch({ gcpLocation })} />
      </>}
      <Field title={t('models.binary')} hint={t('models.binaryHint', { driver: driverLabel(c.driver) })}
        value={c.binaryPath} placeholder={c.driver === 'cursor' ? 'cursor-agent' : c.driver} commit={binaryPath => patch({ binaryPath })} />
      {codex && <Field title={t('models.homePath')} hint={t('models.defaultHome')}
        value={c.homePath} placeholder="~/.codex" commit={homePath => patch({ homePath })} />}
      {!c.restricted && c.driver !== 'dsh' && <Field title={t('models.arguments')} hint={t('models.argumentsHint', {
        command: codex ? 'codex app-server' : c.driver === 'agy' ? 'agy acp' : c.driver === 'cursor' ? 'cursor-agent acp' : 'grok agent stdio',
      })} value={c.launchArgs} commit={launchArgs => patch({ launchArgs })} />}
    </section>
    {!c.restricted && <Variables entries={c.environment} patch={patch} />}
    {codex && (c.launchArgs || c.environment.length > 0) && <small>{t('models.unsafeCli')}</small>}
    <ProviderModels entry={c} patch={(changes: ProviderModelsPatch) => patch(changes)} health={health} />
  </div>
}

export function createProviderPanelController(
  workspace: TextGeneratorsWorkspace,
  initialReady: boolean,
  initialState: ProviderPanelHostState | undefined,
  initialTab: PanelTab,
): ProviderPanelController {
  const generators = createTextGenerators(workspace)
  let ready = initialReady
  let state = initialState
  let tab: PanelTab = initialTab
  let adding: AddMethod = 'api'
  let pending: PendingConfirm | null = null
  let form = 0
  let rows: readonly ProviderRow[] = []
  let selected = initialState?.standalone ? '' : 'codex'
  let projects: string[] = []
  let error = ''
  let saving = 0
  let now = Date.now()
  let queue: Promise<boolean> = Promise.resolve(true)
  let disposed = false
  let initialLoaded = false
  let epoch = 0
  let refreshTimer: ReturnType<typeof setInterval> | null = null
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let snapshot: ProviderPanelSnapshot = {
    ready, state, tab, adding, pending, form, rows, selected, projects, error, saving, now,
  }
  const listeners = new Set<() => void>()

  const isAuthorized = (): boolean => Boolean(ready && state?.providerSettings)
  const emit = (): void => {
    snapshot = { ready, state, tab, adding, pending, form, rows, selected, projects, error, saving, now }
    for (const listener of listeners) listener()
  }
  const clearPollTimer = (): void => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }
  const syncPollTimer = (): void => {
    clearPollTimer()
    if (disposed || !isAuthorized() || !rows.some(row => row.operation || row.checking)) return
    const reqEpoch = epoch
    pollTimer = setTimeout(() => {
      pollTimer = null
      if (!disposed && reqEpoch === epoch && isAuthorized()) void send({ action: 'read' })
    }, POLL_MS)
  }

  function send(request: ProviderPanelRequest): Promise<boolean> {
    const { action, id, changes } = request
    if (disposed || !isAuthorized()) return Promise.resolve(false)
    const reqEpoch = epoch
    if (action !== 'read') {
      saving++
      error = ''
      emit()
    }
    queue = queue.then(async () => {
      if (disposed || reqEpoch !== epoch || !isAuthorized()) return false
      const previous = id ? rows.find(row => row.id === id) : undefined
      if (changes && (!id || !previous)) return false
      const payload = buildProviderPayload(request, previous)
      const data = await workspace.providers(payload)
      if (disposed || reqEpoch !== epoch) return false
      if (!isProviderRowArray(data)) return false
      rows = data
      now = Date.now()
      syncPollTimer()
      if (action === 'add' && id) selected = id
      if (action === 'delete') selected = 'codex'
      if (state?.textGeneration && (action === 'delete' || (previous && previous.generation !== data.find(row => row.id === id)?.generation))) {
        await generators.reload()
      }
      return true
    }).catch(err => {
      if (disposed || reqEpoch !== epoch) return false
      error = err instanceof Error ? err.message : String(err)
      return false
    }).finally(() => {
      if (disposed || reqEpoch !== epoch) return
      if (action !== 'read' && saving > 0) saving--
      emit()
    })
    return queue
  }

  const choose = (id = ''): void => {
    selected = id
    error = ''
    pending = null
    generators.fail('')
    form++
    emit()
  }

  const controller: ProviderPanelController = {
    generators,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => snapshot,
    start() {
      if (disposed) return
      if (isAuthorized() && !initialLoaded) {
        initialLoaded = true
        void send({ action: 'read' })
        generators.setEnabled(Boolean(state?.textGeneration))
      }
      if (refreshTimer === null) {
        refreshTimer = setInterval(() => {
          if (disposed) return
          now = Date.now()
          emit()
          if (state?.providerRefreshSeconds && isAuthorized()) void send({ action: 'read' })
        }, __PROVIDER_REFRESH_MS__)
      }
    },
    sync(nextReady, nextState) {
      if (disposed || (nextReady === ready && nextState === state)) return
      const wasAuthorized = isAuthorized()
      ready = nextReady
      state = nextState
      const nowAuthorized = isAuthorized()
      if (wasAuthorized && !nowAuthorized) {
        epoch++
        clearPollTimer()
        rows = []
        pending = null
        saving = 0
        initialLoaded = false
        generators.setEnabled(false)
        emit()
        return
      }
      if (nowAuthorized) {
        if (!initialLoaded) {
          initialLoaded = true
          void send({ action: 'read' })
        }
        generators.setEnabled(Boolean(nextState.textGeneration))
      }
      emit()
    },
    send,
    setTab(next) {
      tab = next
      error = ''
      generators.fail('')
      pending = null
      emit()
    },
    setAdding(next) {
      adding = next
      emit()
    },
    setProjects(next) {
      projects = next
      emit()
    },
    setPending(next) {
      pending = next
      emit()
    },
    fail(message) {
      error = message
      emit()
    },
    select(id) {
      selected = id
      emit()
    },
    choose,
    add() {
      const manage = Boolean(state?.textGeneration && state.textGeneration.manage !== false)
      adding = manage ? 'api' : 'cli'
      choose('new')
    },
    confirm(entry, message, apply) {
      pending = { message, detail: affected(entry, generators.getSnapshot().data), apply }
      emit()
      return false
    },
    dispose() {
      if (disposed) return
      disposed = true
      epoch++
      if (refreshTimer !== null) {
        clearInterval(refreshTimer)
        refreshTimer = null
      }
      clearPollTimer()
      generators.dispose()
      listeners.clear()
    },
  }
  return controller
}

function Panel({ controller }: { readonly controller: ProviderPanelController }) {
  useLocale()
  const snap = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const generators = useTextGenerators(controller.generators)
  const { state, tab, adding, pending, form, rows, selected, projects, error, saving, now } = snap
  if (!state) return null
  let checked = 0
  let checking = false
  for (const row of rows) {
    if (row.checkedAt && row.checkedAt > checked) checked = row.checkedAt
    if (row.operation || row.checking) checking = true
  }
  const apiRows: ApiConnectionRow[] = (generators.data?.generators ?? []).map(row => ({ ...row, driver: 'api', overrides: {} }))
  const connections: ConnectionRow[] = connectionNames<ConnectionRow>([...rows, ...apiRows])
  const c = selected === 'new' ? undefined : connections.find(r => r.id === selected) || connections[0]
  const manage = Boolean(state.textGeneration && state.textGeneration.manage !== false)
  const scoped = projects.length > 0
  const effectiveTab: PanelTab = state.textGeneration ? tab : 'connections'
  const projectNames = scoped ? state.projects.filter(p => projects.includes(p.id)).map(p => p.name) : []
  const minutes = Math.max(0, Math.floor((now - checked) / 60000))
  function toggle(row: ConnectionRow, enabled: boolean): void {
    const project = scoped && row.driver !== 'api'
    const apply = () => {
      if (row.driver === 'api') {
        void generators.run({ op: 'connect', id: row.id, revision: row.revision, enabled, keepModels: true })
      } else {
        void controller.send(project
          ? { action: 'scope', id: row.id, projects, enabled }
          : { action: 'save', id: row.id, changes: { enabled } })
      }
    }
    if (project) {
      controller.setPending({
        message: t(enabled ? 'models.enableProject' : 'models.disableProject', { name: label(row), projects: projectNames.join('、') }),
        detail: '',
        apply,
      })
    } else {
      controller.confirm(row, t(enabled ? 'models.enablePrompt' : row.driver === 'api' ? 'models.disableApi' : 'models.disable', {
        name: label(row),
      }), apply)
    }
  }
  return <div className="pr-wrap">
    <div className="pr-scope">{t('models.scope')}
      <details data-prefs-menu><summary>{scoped ? projectNames.join('、') : t('models.allProjects')}<ChevronDown /></summary>
        <div className="pr-scope-menu">
          <button onClick={e => {
            controller.setProjects([])
            const details = e.currentTarget.closest('details')
            if (details) details.open = false
          }}>{!scoped && <Check />}{t('models.allProjects')}</button>
          {state.projects.map(p => <label key={p.id} title={p.path}><input type="checkbox" checked={projects.includes(p.id)}
            onChange={e => controller.setProjects(e.target.checked ? [...projects, p.id] : projects.filter(id => id !== p.id))} />{p.name}</label>)}
        </div>
      </details>{t('models.on')}<span><Laptop />{state.deviceName || t('models.device')}</span>
    </div>
    <div className="pr-shared-bar">
      <p className="pr-shared-note">{t('models.shared')}</p>
      {state.textGeneration && <div className="pr-seg" role="tablist" aria-label={t('settings.section.providers')}>
        {TABS.map(key => <button key={key} role="tab" aria-selected={effectiveTab === key}
          onClick={() => controller.setTab(key)}>{t('models.' + key)}</button>)}
      </div>}
    </div>
    {state.textGeneration && state.textGeneration.importError && <div className="pr-error" role="alert">{t('models.error.import')}</div>}
    {(error || generators.error) && <div role="alert" className="pr-error">{error || generators.error}
      <Tool label={t('models.dismiss')} onClick={() => { controller.fail(''); generators.fail('') }}><X /></Tool></div>}
    {effectiveTab === 'purposes' ? <TextGenerators generators={generators} providers={state.providers} /> : <>
      <div className="pr-head"><h2>{t('models.heading')}</h2>
        <Tool label={t('models.add')} onClick={() => controller.add()}><Plus /></Tool>
        <button className="pr-refresh" disabled={checking} aria-label={t('models.refresh')} onClick={() => {
          void controller.send({ action: 'refresh' })
          if (manage) void generators.run({ op: 'read' })
        }}>
          <RefreshCw />{checking ? t('models.checking') : saving ? t('models.saving') : !checked ? t('models.refresh') : minutes ? t('models.minutes', { minutes }) : t('models.justChecked')}
        </button>
      </div>
      {pending && <div role="alert" className="pr-box pr-confirm">{pending.message} {pending.detail}
        <div className="pr-actions"><button onClick={() => controller.setPending(null)}>{t('providers.cancel')}</button>
          <button className="pr-primary" onClick={() => { const apply = pending.apply; controller.setPending(null); apply() }}>{t('providers.confirm')}</button>
        </div></div>}
      <div className="pr-grid">
        <aside>{connections.map(row => {
          const scopeInfo = { enabled: row.enabled, overrides: row.overrides }
          const on = scoped ? projects.every(p => effective(scopeInfo, p)) : row.enabled
          const mixed = scoped && !on && projects.some(p => effective(scopeInfo, p))
          const overridden = projects.some(id => row.overrides[id] !== undefined)
          const active = c?.id === row.id
          return <div className="pr-item" data-active={active} key={row.id} ref={active ? scrollActive : undefined}>
            <button className="pr-select" title={label(row)} aria-pressed={active} onClick={() => controller.choose(row.id)}>
              <Logo driver={row.driver} /><span className="pr-grow"><span style={{ color: row.color || undefined }}>{label(row)}</span>
                {row.version && <code> v{row.version}</code>}
                <small>{mixed ? t('models.partial') : !on ? t('models.disabled') : status(row)}</small>
              </span>
            </button>
            {overridden && <Tool label={t('models.restore')} onClick={() => { void controller.send({ action: 'scope', id: row.id, projects, enabled: null }) }}><Undo2 /></Tool>}
            <Switch label={t('models.toggle', { name: label(row) })} checked={on} disabled={Boolean(pending) || generators.busy}
              onChange={enabled => toggle(row, enabled)} />
          </div>
        })}
          <button className="pr-new" onClick={() => controller.add()}><Plus />{t('models.add')}</button></aside>
        {selected === 'new' || (!c && manage && generators.data) ? <div className="pr-detail" key={form}>
          <h2>{t('models.add')}</h2>
          <div className="pr-actions pr-method">
            {manage && <button aria-pressed={adding === 'api'} onClick={() => controller.setAdding('api')}>{t('models.api')}</button>}
            {(!state.standalone || rows.some(row => row.restricted)) && <button aria-pressed={adding === 'cli'} onClick={() => controller.setAdding('cli')}>{t('models.cli')}</button>}
          </div>
          {adding === 'api' && manage ? <ApiConnection generators={generators} done={controller.choose} cancel={() => controller.choose()} />
            : <AddProvider rows={rows} send={controller.send} cancel={() => controller.choose()} />}
        </div> : c?.driver === 'api' ?
          <ApiConnection key={c.id + ':' + form} entry={c} scoped={scoped} generators={generators} confirm={controller.confirm}
            done={id => { if (!id) controller.choose(); else controller.select(id) }} cancel={() => controller.choose(c.id)} />
          : c && <Editor key={c.id} entry={c} send={controller.send} scoped={scoped} health={c.restricted ? c : state.providers?.[c.id]}
            generators={state.textGeneration ? generators : null} requestConfirm={controller.confirm} />}
      </div>
      {!state.standalone && <details className="pr-advanced">
        <summary>{t('models.advanced')}</summary>
        <Field title={t('models.interval')} value={String(state.providerRefreshSeconds || 0)}
          hint={t('models.intervalHelp')}
          commit={value => controller.send({ action: 'interval', seconds: Number(value) })} />
      </details>}
    </>}
  </div>
}

export function providerPanel(pane: HTMLElement, workspace: TextGeneratorsWorkspace): ProviderPanelHandle {
  let root: Root | null = null
  let controller: ProviderPanelController | null = null
  let ready = false
  let state: ProviderPanelHostState | undefined
  let opening = 0
  return {
    show(active, requested) {
      controller?.dispose()
      controller = null
      if (!active) {
        root?.unmount()
        root = null
        return
      }
      opening++
      const initialTab: PanelTab = requested === 'textGenerators' ? 'purposes' : 'connections'
      controller = createProviderPanelController(workspace, ready, state, initialTab)
      controller.start()
      root ??= createRoot(pane)
      root.render(<Panel key={opening} controller={controller} />)
    },
    sync(nextReady, nextState) {
      pane.dataset.available = String(Boolean(nextState.providerSettings && nextReady))
      if (ready === nextReady && state === nextState) return
      ready = nextReady
      state = nextState
      controller?.sync(nextReady, nextState)
    },
  }
}
