import React, { useEffect, useState } from 'react'
import { Check, Globe, RefreshCw, Trash2 } from 'lucide-react'
import { Dropdown } from './dropdown.jsx'
import { ProviderModels, Switch, Tool } from './provider-models.jsx'
import { drivers, providerNames } from '../../work/drivers.js'
import { t } from '../i18n.js'
import { connectionNames } from '../../providers/algorithms/catalog.js'

const tasks = ['title','git','speech','memory']
const taskLabel = key => t(['title','memory'].includes(key) ? 'textGeneration.' + key : 'models.' + key)
const inherited = (selections, key) => selections[key] || selections.title
function targetLabel(row, id, model = row.catalog?.find(m => m.id === id)) {
  return (row.displayName || row.name) + ' · ' + (model?.displayName || model?.name || id)
}

export function affected(entry, data) {
  const selections = data?.selections
  const names = selections ? tasks.filter(key => inherited(selections,key)?.provider === entry.id).map(taskLabel) : []
  if (entry.impact?.companion) names.unshift(t('models.whisper'))
  if (entry.impact?.threads) names.push(t('models.threads', { count: entry.impact.threads }))
  if (entry.impact?.roles) names.push(t('models.roles', { count: entry.impact.roles }))
  return names.length ? t('models.affected', { names: names.join(' · ') }) : ''
}

function generatorConnections(data, providers) {
  return connectionNames([
    ...data.generators,
    ...Object.entries(providers || {}).filter(([, provider]) => drivers[provider.driver]?.text)
      .map(([id, provider]) => ({ id, cli: true, name: provider.name || providerNames[id] || id,
        enabled: provider.enabled && provider.available, displayName: provider.displayName,
        catalog: provider.models || [], removed: provider.removed, generation: provider.generation })),
  ])
}

// Secret values only live in the input until submit. The host decides whether
// the original credential can be reused for this exact endpoint and protocol.
export function ApiConnection({ entry, generators, done, confirm, scoped, cancel }) {
  const { busy, run } = generators
  const [kind, setKind] = useState(entry?.kind || 'compatible')
  const [name, setName] = useState(entry?.name || '')
  const [endpoint, setEndpoint] = useState(entry?.endpoint || '')
  const [clearKey, clear] = useState(false)
  const [enabled, toggle] = useState(true)
  const [tested, testedModel] = useState('')
  const reuse = entry?.hasKey && kind === entry.kind && endpoint === entry.endpoint && !clearKey
  const first = entry?.catalog.find(m => !m.hidden) || entry?.catalog[0]
  const save = async input => {
    const response = await run({ op: 'connect', id: entry?.id, revision: entry?.revision, ...input })
    if (response) {
      if (input.name !== undefined) {
        setName(input.name.trim())
        setEndpoint(response.generators.find(item => item.id === response.connected)?.endpoint || '')
        clear(false)
      }
      done(response.connected)
      testedModel('')
    }
    return !!response
  }
  function submit(e) {
    e.preventDefault()
    const form = e.currentTarget
    const fields = new FormData(form)
    const model = fields.get('model')?.trim()
    const key = fields.get('key')
    const next = { name, kind, endpoint, key, clearKey, contextWindow: Number(fields.get('contextWindow')),
      ...(entry ? { keepModels: true } : { enabled, ...(model && { models: [model] }) }) }
    form.elements.key.value = ''
    if (entry && (key || clearKey || kind !== entry.kind || endpoint !== entry.endpoint)) {
      confirm(entry, t('models.changeAccount'), () => save(next))
    } else void save(next)
  }
  const modelEntry = entry && { driver: 'api', hidden: entry.catalog.filter(m => m.hidden).map(m => m.id) }
  return <div className={entry ? 'pr-detail' : ''}>
    {entry && <>
      <div className="pr-head"><Globe /><h2 className="pr-grow">{entry.displayName || entry.name}</h2>
        <Tool label={t('models.remove')} disabled={busy} onClick={() => confirm(entry, t('providers.deletePrompt'), async () => {
          if (await run({ op: 'remove', id: entry.id, revision: entry.revision })) done()
        })}><Trash2 /></Tool>
      </div>
      {scoped && <small>{t('models.apiScope')}</small>}
      {entry.legacyHttp && <small role="alert">{t('models.legacyHttp')}</small>}
      <div className="pr-account"><strong>{t('models.status')}</strong>
        <small>{entry.enabled ? t(entry.chat ? 'models.direct' : 'models.auxOnly') : t('models.disabled')}</small>
        <div className="pr-actions">
          <button disabled={busy || !first || !entry.enabled} onClick={async () => {
            testedModel('')
            if (await run({ op: 'test', provider: entry.id, model: first.id, generation: entry.generation })) testedModel(first.id)
          }}>{tested === first?.id ? <><Check />{t('textGeneration.modelReady')}</> : t('models.testConnection')}</button>
          <button disabled={busy || !entry.enabled} onClick={() => save({ discover: true })}><RefreshCw />{t('models.discover')}</button>
        </div>
      </div>
      <h3>{t('models.config')}</h3>
    </>}
    <form className="tg-form" onSubmit={submit}>
      <label>{t('models.protocol')}<Dropdown aria-label={t('models.protocol')} value={kind} onChange={e => {
        setKind(e.target.value); setEndpoint(e.target.value === entry?.kind ? entry.endpoint : '')
      }}>
        <option value="compatible">{t('models.compatible')}</option>
        <option value="openai">OpenAI</option><option value="anthropic">Anthropic</option>
      </Dropdown></label>
      <label>{t('models.name')}<input name="name" required value={name} onChange={e => setName(e.target.value)} /></label>
      {kind === 'compatible' && <label>{t('models.endpoint')}<input required type="url" name="endpoint" value={endpoint}
        placeholder="https://example.com/v1" onChange={e => setEndpoint(e.target.value)} /></label>}
      <label>{t('models.key')}<input key={kind + ':' + endpoint} type="password" autoComplete="off" spellCheck="false"
        name="key" required={kind !== 'compatible' && !reuse} placeholder={reuse ? t('models.savedKey') : t('models.enterKey')} /></label>
      {kind === 'compatible' && !!entry?.hasKey && <label>{t('models.clearKey')}<input type="checkbox" checked={clearKey} onChange={e => clear(e.target.checked)} /></label>}
      {!entry && <label>{t('models.modelId')}<input name="model" placeholder={t('models.discoveryHint')} /></label>}
      <label>{t('models.context')}<input name="contextWindow" type="number" min="1" defaultValue={entry?.contextWindow || ''} placeholder={t('models.optional')} /></label>
      {!entry && <label>{t('models.enable')}<Switch label={t('models.enable')} checked={enabled} onChange={toggle} /></label>}
      <small>{t('models.keyHint')}</small>
      <div className="pr-actions">
        <button type="button" onClick={cancel}>{t('providers.cancel')}</button>
        <button className="pr-primary" disabled={busy}>{t(entry ? 'models.save' : 'models.connect')}</button>
      </div>
    </form>
    {entry && <ProviderModels entry={modelEntry} health={{ models: entry.catalog }} editApi={catalogEdit =>
      catalogEdit.action === 'remove' ? confirm(entry, t('models.removeModel'), () => save({ catalogEdit })) : save({ catalogEdit })} />}
  </div>
}

function ModelRow({ name, data, choices, connections, run, busy, pending, setPending }) {
  const label = taskLabel(name)
  const selected = data.selections[name]
  const value = selected ? JSON.stringify([selected.provider, selected.model]) : ''
  const effective = inherited(data.selections, name)
  const automatic = name === 'title' ? t('textGeneration.autoCurrentCli') :
    name === 'memory' && !data.selections.title ? t('textGeneration.autoLocalDefault') : t('textGeneration.followTitle')
  const [tested, setTested] = useState('')
  const current = choices.find(c => c.id === effective?.provider)
  const listed = !effective || current?.catalog.some(m => m.id === effective.model && !m.hidden)
  const valid = !effective || !!current && !effective.reconfirm &&
    (current.cli ? !current.removed?.includes(effective.model) : current.models.includes(effective.model))
  const known = connections.find(c => c.id === effective?.provider)
  const caption = effective && (known ? targetLabel(known, effective.model) : effective.provider + ' · ' + effective.model)
  const disabled = busy || name === 'speech' && !data.cleanup
  const token = JSON.stringify([effective, current?.generation])
  function change(raw) {
    const [provider, model] = raw ? JSON.parse(raw) : [null,null]
    const row = choices.find(c => c.id === provider)
    const target = row ? targetLabel(row,model) : automatic
    const followers = tasks.slice(1).filter(key => !data.selections[key]).map(taskLabel)
    const text = name === 'memory' ? t('models.confirmMemory', { target })
      : name === 'title' && followers.length ? t('models.confirmFollowers', { target, names: followers.join(' · ') }) : ''
    const input = { op:'select', name, provider, model, generation: row?.generation }
    setTested('')
    setPending(text ? { name, text, input } : null)
    if (!text) run(input)
  }
  return <>
    <div className="pr-line">
      <div className="pr-grow"><strong>{label}</strong><small>{t(['title','memory'].includes(name) ? 'textGeneration.' + name + 'Help' : 'models.' + name + 'Help')}</small>
        {!valid ? <small className="pr-warning">{t('models.invalid', { target: caption })}</small> :
          !selected && effective && <small>{caption}</small>}
      </div>
      <div className="pr-value">
        <Dropdown aria-label={t('textGeneration.modelPicker', { label })} value={selected?.reconfirm ? 'stale' : value} disabled={disabled} onChange={e => change(e.target.value)}>
          <option value="">{automatic}</option>
          {selected && (!listed || !valid) && <option value={selected.reconfirm ? 'stale' : value} disabled={!valid}>{caption}{!valid && ' · ' + t('textGeneration.unavailable')}</option>}
          {choices.map(c => <optgroup key={c.id} label={c.displayName || c.name}>{c.catalog.filter(m => !m.hidden).map(model =>
            <option key={model.id} value={JSON.stringify([c.id,model.id])}>{targetLabel(c,model.id,model)}</option>)}</optgroup>)}
        </Dropdown>
        {effective && <button disabled={disabled || !valid} aria-label={t('textGeneration.testModel', { label })} onClick={async () => {
          setTested('')
          if (await run({ op:'test', name, ...effective, generation: current.generation })) setTested(token)
        }}>{tested === token ? <><Check />{t('textGeneration.modelReady')}</> : t('textGeneration.test')}</button>}
      </div>
    </div>
    {pending?.name === name && <div className="pr-box" role="alert">{pending.text}
      <div className="pr-actions"><button onClick={() => setPending(null)}>{t('providers.cancel')}</button>
        <button className="pr-primary" disabled={busy} onClick={() => { run(pending.input); setPending(null) }}>{t('providers.confirm')}</button>
      </div></div>}
  </>
}

export function useTextGenerators(workspace, enabled) {
  const [data, setData] = useState(null)
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  async function run(input) {
    if (busy) return
    setBusy(true)
    fail('')
    try {
      const next = await workspace.providers({ action:'textGenerators', ...input })
      if (next.generators) setData(next)
      return next
    } catch (e) { fail(e.message) } finally { setBusy(false) }
  }
  useEffect(() => { if (enabled) run({ op:'read' }) }, [enabled])
  return { data, error, fail, busy, run }
}

export function TextGenerators({ providers, generators }) {
  const { data, busy, run } = generators
  const [pending, setPending] = useState(null)
  if (!data) return <small>{t('textGeneration.loading')}</small>
  const connections = generatorConnections(data, providers)
  const choices = connections.filter(row => row.enabled && (row.cli || row.kind === 'compatible' || row.hasKey))
  return <section className="tg">
    <div className="tg-card">
      {tasks.map(name => <ModelRow key={name} {...{ name, data, choices, connections, run, busy, pending, setPending }} />)}
      <div className="pr-line"><div className="pr-grow"><strong>{t('models.cleanup')}</strong>
        <small>{t('models.cleanupHelp')}</small></div>
        <Switch label={t('models.cleanup')} checked={data.cleanup} disabled={busy} onChange={enabled => run({ op:'cleanup', enabled })} /></div>
    </div>
    <small>{t('textGeneration.dataSharing')}</small>
  </section>
}
