// T3 Code ProviderSettingsPanel / ProviderInstanceCard, adapted to the local work plugins.
import { affected, ApiConnection, TextGenerators, useTextGenerators } from './text-generators.jsx'
import { t, useLocale } from '../i18n.js'
import { Dropdown } from './dropdown.jsx'
import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Check, ChevronDown, Eye, EyeOff, Globe, Laptop, Lock, Pencil, Plus, RefreshCw, Trash2, Undo2, X } from 'lucide-react'
import { authMethods, defaults, effective, providerNames, suggestInstance } from '../../work/algorithms/provider-settings.js'
import { ProviderModels, Switch, Tool } from './provider-models.jsx'
import { connectionNames } from '../../providers/algorithms/catalog.js'

const label = c => c.displayName || c.name || providerNames[c.id] || c.id
const operationLabels = () => ({ check: t('models.checking'), login: t('models.signInProgress'), logout: t('models.signOutProgress'), update: t('models.updateProgress') })
function status(c) {
  if (c.driver === 'api') return t('models.apiStatus', { count: c.models.length, key: t(c.hasKey ? 'models.hasKey' : 'models.noKey') })
  if (c.restricted) return t(c.available ? 'models.restricted' : 'models.restrictedUnavailable')
  if (c.invalid) return c.reason
  if (!c.plugin) return t('models.pluginOff')
  if (c.operation) return operationLabels()[c.operation]
  if (c.error || c.reason) return c.error || c.reason
  if (c.driver === 'dsh' && c.authenticated) return t('models.prepaid')
  if (c.authenticated) return t('models.authenticated') + (c.plan ? ' · ' + c.plan : '')
  return c.authenticated === false ? t('models.unauthenticated') : t('models.unchecked')
}
function Logo({ driver }) {
  if (driver === 'api') return <Globe aria-hidden="true" />
  return <img alt={providerNames[driver]} aria-hidden="true" src={document.getElementById('sidebar-' + driver).content.firstElementChild.src} />
}
function Row({ title, hint, children }) {
  return <div className="pr-line pr-field">
    <div className="pr-grow"><strong>{title}</strong>{hint && <small>{hint}</small>}</div>
    <div className="pr-value">{children}</div>
  </div>
}

function Field({ title, hint, value, placeholder, commit, secret, saved }) {
  return <Row title={title} hint={hint}>
    <input key={value} type={secret ? 'password' : 'text'} autoComplete="off" aria-label={title} defaultValue={value}
      placeholder={saved ? t('models.replaceSecret') : placeholder}
      onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur() }}
      onBlur={async e => {
        const node = e.currentTarget, next = node.value.trim()
        if (secret) node.value = ''
        if (next !== (value || '') && !await commit(next)) node.value = value || ''
      }} />
    {saved && <Tool label={t('models.clearValue') + title} onClick={() => commit('')}><X /></Tool>}
  </Row>
}

function Variables({ entries, patch }) {
  const [index, setIndex] = useState(-1)
  const [sensitive, protect] = useState(false)
  const old = entries[index]
  const open = i => { setIndex(i); protect(entries[i]?.sensitive ?? true) }
  return <section>
    <h3>{t('models.environment')}</h3>
    <Row title={t('models.variables')} hint={t('models.variableHint')}>
      <button onClick={() => open(entries.length)}><Plus />{t('models.addVariable')}</button>
    </Row>
    {entries.map((v,i) => <div className="pr-line" key={v.name}>
      <div className="pr-grow">{v.name}<small>{v.sensitive ? t('models.secretSaved') : v.value}</small></div>
      <Tool label={t('models.editVariable') + v.name} onClick={() => open(i)}><Pencil /></Tool>
      <Tool label={t('models.removeVariable') + v.name} onClick={() => { setIndex(-1); patch({ environment: entries.filter((_, j) => i !== j) }) }}><Trash2 /></Tool>
    </div>)}
    {index >= 0 && <form className="pr-box" key={index} onSubmit={async e => {
      e.preventDefault()
      const fields = new FormData(e.currentTarget)
      const name = fields.get('name').trim(), value = fields.get('value')
      const environment = [...entries]
      environment[index] = { name, sensitive, ...(value || !sensitive || name !== old?.name ? { value } : {}) }
      if (await patch({ environment })) setIndex(-1)
    }}>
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

function Accent({ color, change }) {
  return <div className="pr-accent">
    <label style={{ color: color || undefined }} title={t('models.color')}>
      {color ? <i style={{ background: color }} /> : <Plus size={16} />}
      <input aria-label={t('models.color')} type="color" value={color || __PROVIDER_COLOR__} onChange={e => change(e.target.value)} />
    </label>
    {color && <Tool label={t('models.clearColor')} onClick={() => change('')}><X /></Tool>}
  </div>
}

function AddProvider({ rows, send, cancel }) {
  const [driver, setDriver] = useState('codex')
  const [color, change] = useState('')
  const [pending, wait] = useState(false)
  const [name, rename] = useState('')
  const [custom, identify] = useState(null)
  const suggested = suggestInstance(driver, name, rows, __PROVIDER_ID_LENGTH__)
  const [enabled, toggle] = useState(true)
  return <form className="pr-add" onSubmit={async e => {
    e.preventDefault()
    const fields = new FormData(e.currentTarget)
    const id = driver + '.' + fields.get('key').trim()
    wait(true)
    await send({ action: 'add', id, config: { ...defaults(id), enabled, color, name: fields.get('name').trim(),
      binaryPath: fields.get('path').trim(), homePath: fields.get('home')?.trim() || '' } })
    wait(false)
  }}>

    <div className="pr-actions">{Object.entries(providerNames).filter(([id]) => rows.some(row => row.id === id)).map(([id,name]) =>
      <button type="button" key={id} aria-pressed={id === driver} onClick={() => setDriver(id)}><Logo driver={id} />{name}</button>)}</div>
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

function Usage({ entry, patch }) {
  const { usage, quota, usageAccess, driver } = entry
  const limits = quota?.length ? quota : [usage?.primary, usage?.secondary].filter(Number.isFinite)
  const values = [
    limits.length && t('models.quotaUsed') + limits.map(n => n + '%').join(' · '),
    usage?.size && t('models.contextUsed') + usage.used + ' / ' + usage.size,
    usage?.total && usage.total.toLocaleString() + ' tokens',
  ].filter(Boolean)
  const hint = driver === 'cursor' ? t('models.cursorUsage') : t(driver === 'dsh' ? 'models.dshUsage' : 'models.usageHelp')
  return <Row title={t('models.usage')} hint={usageAccess && values.length ? values.join(' · ') : hint}>
    <Switch label={t('models.usage')} checked={!!usageAccess} onChange={usageAccess => patch({ usageAccess })} />
  </Row>
}

function Editor({ entry: c, health, send, scoped, generators, requestConfirm }) {
  useLocale()
  const [reveal, show] = useState(false)
  const [confirm, ask] = useState('')
  const patch = changes => {
    const apply = () => send({ action: 'save', id: c.id, changes })
    if (changes.customModels?.length < c.customModels.length) return requestConfirm(c, t('models.removeModel'), apply)
    const account = ['binaryPath','homePath','launchArgs','environment','authMethod','gcpProject','gcpLocation','apiKey']
    return Object.keys(changes).some(key => account.includes(key)) && (c.impact?.threads || c.impact?.companion || affected(c, generators?.data))
      ? requestConfirm(c, t('models.changeAccount'), apply) : apply()
  }
  const action = action => send({ action, id: c.id })
  const codex = c.driver === 'codex'
  const cloud = ['agent-platform','oauth-business'].includes(c.authMethod)
  const keyAuth = ['gemini-api-key','agent-platform'].includes(c.authMethod)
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
      {confirm === 'delete' && !!c.impact?.roles && <div>{t('models.unbindRoles')}</div>}
      {['login','logout'].includes(confirm) && <div>{t('models.loginImpact')}</div>}
      {warning && <div className="pr-grow">{warning}</div>}
      <div className="pr-actions">
        <button onClick={() => ask('')}>{t('providers.cancel')}</button>
        <button disabled={confirm === 'delete' && generators?.busy} onClick={() => { action(confirm); ask('') }}>{t('providers.confirm')}</button>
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
          {!keyAuth && <button disabled={!!c.operation} onClick={() => ask('login')}>{c.authenticated ? t('models.switchAccount') : t('models.login')}</button>}
          {!keyAuth && c.authenticated && <button disabled={!!c.operation} onClick={() => ask('logout')}>{t('models.logout')}</button>}
          <button disabled={!!c.operation} onClick={() => { ask('update'); document.querySelector('.pr-detail').scrollTop = 0 }}>{t('models.update')}</button>
        </>}
      </div>}
    </div>
    <Row title={t('models.name')}>
      <Accent color={c.color} change={color => patch({ color })} />
      <input aria-label={t('models.name')} key={c.name} defaultValue={c.name} placeholder={providerNames[c.driver]}
        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur() }}
        onBlur={async e => {
          const input = e.currentTarget, name = input.value.trim()
          if (name !== c.name && !await patch({ name })) input.value = c.name
        }} />
    </Row>
    {c.usageEnabled && <Usage entry={c} patch={patch} />}
    <section>
      <h3>{t('models.runtime')}</h3>
      {c.driver === 'agy' && <Row title={t('models.authMethod')} hint={t('models.authHint')}>
        <Dropdown aria-label={t('models.authMethod')} value={c.authMethod} onChange={e => patch({ authMethod: e.target.value })}>
          {Object.entries(authMethods).map(([id,name]) => <option key={id} value={id}>{id === 'oauth-personal' ? t('models.google') : id === 'gemini-api-key' ? t('models.geminiKey') : name}</option>)}
        </Dropdown>
      </Row>}
      {keyAuth && <Field title={t('models.key')} hint={t('models.keyLocal')} secret saved={c.hasKey} commit={apiKey => patch({ apiKey })} />}
      {cloud && <>
        <Field title={t('models.gcpProject')} placeholder="my-project-id" value={c.gcpProject} commit={gcpProject => patch({ gcpProject })} />
        <Field title={t('models.gcpRegion')} placeholder="us-central1" value={c.gcpLocation} commit={gcpLocation => patch({ gcpLocation })} />
      </>}
      <Field title={t('models.binary')} hint={t('models.binaryHint', { driver: providerNames[c.driver] })}
        value={c.binaryPath} placeholder={c.driver === 'cursor' ? 'cursor-agent' : c.driver} commit={binaryPath => patch({ binaryPath })} />
      {codex && <Field title={t('models.homePath')} hint={t('models.defaultHome')}
        value={c.homePath} placeholder="~/.codex" commit={homePath => patch({ homePath })} />}
      {!c.restricted && c.driver !== 'dsh' && <Field title={t('models.arguments')} hint={t('models.argumentsHint', { command: codex ? 'codex app-server' : c.driver === 'agy' ? 'agy acp' : c.driver === 'cursor' ? 'cursor-agent acp' : 'grok agent stdio' })}
        value={c.launchArgs} commit={launchArgs => patch({ launchArgs })} />}
    </section>
    {!c.restricted && <Variables entries={c.environment} patch={patch} />}
    {codex && (c.launchArgs || c.environment.length > 0) && <small>{t('models.unsafeCli')}</small>}
    <ProviderModels entry={c} patch={patch} health={health} />
  </div>
}

function Panel({ state, workspace, initialTab }) {
  useLocale()
  const [tab, setTab] = useState(initialTab)
  const [adding, setAdding] = useState('api')
  const [pending, setPending] = useState(null)
  const [form, resetForm] = useState(0)
  const generators = useTextGenerators(workspace, !!state.textGeneration)
  const [rows, setRows] = useState([])
  const [selected, select] = useState(state.standalone ? '' : 'codex')
  const [projects, scope] = useState([])
  const [error, fail] = useState('')
  const [saving, mark] = useState(0)
  const [now, tick] = useState(Date.now())
  const ref = useRef({ queue: Promise.resolve(), rows: [] }).current
  ref.background = state.providerRefreshSeconds
  const checked = Math.max(0,...rows.map(row => row.checkedAt || 0))
  const checking = rows.some(row => row.operation || row.checking)
  const apiRows = (generators.data?.generators || []).map(row => ({ ...row, driver: 'api', overrides: {} }))
  const connections = connectionNames([...rows, ...apiRows])
  const c = selected === 'new' ? null : connections.find(r => r.id === selected) || connections[0]
  const list = useRef(null)
  useEffect(() => {
    list.current?.querySelector('[data-active=true]')?.scrollIntoView({ block: 'nearest' })
  }, [c?.id, tab])
  const manage = state.textGeneration && state.textGeneration.manage !== false
  const choose = id => { select(id || ''); fail(''); setPending(null); generators.fail(''); resetForm(n => n + 1) }
  const add = () => { choose('new'); setAdding(manage ? 'api' : 'cli') }
  function confirm(entry, message, apply) {
    setPending({ message, detail: affected(entry, generators.data), apply })
    return false
  }
  function toggle(row, enabled) {
    const project = scoped && row.driver !== 'api'
    const apply = () => row.driver === 'api'
      ? generators.run({ op: 'connect', id: row.id, revision: row.revision, enabled, keepModels: true })
      : send(project ? { action: 'scope', id: row.id, projects, enabled } : { action: 'save', id: row.id, changes: { enabled } })
    if (project) setPending({ message: t(enabled ? 'models.enableProject' : 'models.disableProject',
      { name: label(row), projects: projectNames.join('、') }), apply })
    else confirm(row, t(enabled ? 'models.enablePrompt' : row.driver === 'api' ? 'models.disableApi' : 'models.disable',
      { name: label(row) }), apply)
  }
  const scoped = projects.length > 0
  function send(request) {
    const { action, id, changes } = request
    if (action !== 'read') { mark(n => n + 1); fail('') }
    ref.queue = ref.queue.then(async () => {
      if (changes) {
        const row = ref.rows.find(v => v.id === id)
        if (!row) return false
        const config = Object.fromEntries(Object.keys(defaults(id)).map(key => [key, row[key]]))
        request = { action, id, config: { ...config, ...changes } }
      }
      const previous = ref.rows.find(row => row.id === id)
      if (previous && action !== 'cancel') request.generation = previous.generation || ''
      const data = await workspace.providers(request)
      ref.rows = data
      setRows(data)
      tick(Date.now())
      if (action === 'add') select(id)
      if (action === 'delete') select('codex')
      if (state.textGeneration && (action === 'delete' || (previous && previous.generation !== data.find(row => row.id === id)?.generation))) {
        await generators.run({ op:'read' })
      }
      return true
    }).catch(e => { fail(e.message); return false }).finally(() => {
      if (action !== 'read') mark(n => n - 1)
    })
    return ref.queue
  }
  useEffect(() => {
    send({ action: 'read' })
    const timer = setInterval(() => {
      tick(Date.now())
      if (ref.background) send({ action: 'read' })
    }, __PROVIDER_REFRESH_MS__)
    return () => clearInterval(timer)
  }, [])
  useEffect(() => {
    if (!checking) return
    const timer = setTimeout(() => send({ action: 'read' }), 600)
    return () => clearTimeout(timer)
  }, [rows, checking])
  const minutes = Math.max(0, Math.floor((now - checked) / 60000))
  const projectNames = state.projects.filter(p => projects.includes(p.id)).map(p => p.name)
  return <div className="pr-wrap">
    <div className="pr-scope">{t('models.scope')}
      <details data-prefs-menu><summary>{scoped ? projectNames.join('、') : t('models.allProjects')}<ChevronDown /></summary>
        <div className="pr-scope-menu">
          <button onClick={e => { scope([]); e.currentTarget.closest('details').open = false }}>{!scoped && <Check />}{t('models.allProjects')}</button>
          {state.projects.map(p => <label key={p.id} title={p.path}><input type="checkbox" checked={projects.includes(p.id)}
            onChange={e => scope(e.target.checked ? [...projects,p.id] : projects.filter(id => id !== p.id))} />{p.name}</label>)}
        </div>
      </details>{t('models.on')}<span><Laptop />{state.deviceName || t('models.device')}</span>
    </div>
    <div className="pr-shared-bar">
      <p className="pr-shared-note">{t('models.shared')}</p>
      {state.textGeneration && <div className="pr-seg" role="tablist" aria-label={t('settings.section.providers')}>
        {['connections','purposes'].map(key => <button key={key} role="tab" aria-selected={tab === key}
          onClick={() => { setTab(key); fail(''); generators.fail(''); setPending(null) }}>{t('models.' + key)}</button>)}
      </div>}
    </div>
    {state.textGeneration?.importError && <div className="pr-error" role="alert">{t('models.error.import')}</div>}
    {(error || generators.error) && <div role="alert" className="pr-error">{error || generators.error}
      <Tool label={t('models.dismiss')} onClick={() => { fail(''); generators.fail('') }}><X /></Tool></div>}
    {tab === 'purposes' ? <TextGenerators generators={generators} providers={state.providers}/> : <>
    <div className="pr-head"><h2>{t('models.heading')}</h2>
      <Tool label={t('models.add')} onClick={add}><Plus /></Tool>
      <button className="pr-refresh" disabled={checking} aria-label={t('models.refresh')} onClick={() => {
        send({ action: 'refresh' })
        if (manage) generators.run({ op: 'read' })
      }}>
        <RefreshCw />{checking ? t('models.checking') : saving ? t('models.saving') : !checked ? t('models.refresh') : minutes ? t('models.minutes', { minutes }) : t('models.justChecked')}
      </button>
    </div>
    {pending && <div role="alert" className="pr-box pr-confirm">{pending.message} {pending.detail}
      <div className="pr-actions"><button onClick={() => setPending(null)}>{t('providers.cancel')}</button>
        <button className="pr-primary" onClick={() => { setPending(null); pending.apply() }}>{t('providers.confirm')}</button>
      </div></div>}
    <div className="pr-grid">
      <aside ref={list}>{connections.map(row => {
        const on = scoped ? projects.every(p => effective(row,p)) : row.enabled
        const mixed = scoped && !on && projects.some(p => effective(row,p))
        const overridden = projects.some(id => row.overrides[id] !== undefined)
        return <div className="pr-item" data-active={c?.id === row.id} key={row.id}>
          <button className="pr-select" title={label(row)} aria-pressed={c?.id === row.id} onClick={() => choose(row.id)}>
            <Logo driver={row.driver} /><span className="pr-grow"><span style={{ color: row.color || undefined }}>{label(row)}</span>
              {row.version && <code> v{row.version}</code>}
              <small>{mixed ? t('models.partial') : !on ? t('models.disabled') : status(row)}</small>
            </span>
          </button>
          {overridden && <Tool label={t('models.restore')} onClick={() => send({ action: 'scope', id: row.id, projects, enabled: null })}><Undo2 /></Tool>}
          <Switch label={t('models.toggle', { name: label(row) })} checked={on} disabled={!!pending || generators.busy}
            onChange={enabled => toggle(row, enabled)} />
        </div>
      })}
      <button className="pr-new" onClick={add}><Plus />{t('models.add')}</button></aside>
      {selected === 'new' || (!c && manage && generators.data) ? <div className="pr-detail" key={form}>
        <h2>{t('models.add')}</h2>
        <div className="pr-actions pr-method">
          {manage && <button aria-pressed={adding === 'api'} onClick={() => setAdding('api')}>{t('models.api')}</button>}
          {(!state.standalone || rows.some(row => row.restricted)) && <button aria-pressed={adding === 'cli'} onClick={() => setAdding('cli')}>{t('models.cli')}</button>}
        </div>
        {adding === 'api' && manage ? <ApiConnection generators={generators} done={choose} cancel={() => choose()} />
          : <AddProvider rows={rows} send={send} cancel={() => choose()} />}
      </div> : c?.driver === 'api' ?
        <ApiConnection key={c.id + ':' + form} entry={c} scoped={scoped} generators={generators} confirm={confirm}
          done={id => { if (!id) choose(); else select(id) }} cancel={() => choose(c.id)} />
        : c && <Editor key={c.id} entry={c} send={send} scoped={scoped} health={c.restricted ? c : state.providers?.[c.id]}
          generators={state.textGeneration && generators} requestConfirm={confirm} />}
    </div>
    {!state.standalone && <details className="pr-advanced">
      <summary>{t('models.advanced')}</summary>
      <Field title={t('models.interval')} value={String(state.providerRefreshSeconds || 0)}
        hint={t('models.intervalHelp')}
        commit={value => send({ action: 'interval', seconds: Number(value) })} />
    </details>}
    </>}
  </div>
}

export function providerPanel(pane, workspace) {
  let root, state, initialTab, opening = 0
  function render() { root?.render(<Panel key={opening} initialTab={initialTab} workspace={workspace} state={state} />) }
  return {
    show(active, requested) {
      if (!active) { root?.unmount(); root = null; return }
      opening++
      initialTab = requested === 'textGenerators' ? 'purposes' : 'connections'
      root ??= createRoot(pane)
      render()
    },
    sync(ready, next) {
      pane.dataset.available = String(!!next.providerSettings && ready)
      if (state !== next) { state = next; render() }
    },
  }
}
