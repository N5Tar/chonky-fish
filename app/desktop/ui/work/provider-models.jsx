import { t } from '../i18n.js'
// Adapted from T3 Code's ProviderModelsSection (MIT, see T3-LICENSE.txt).
import { Dropdown } from './dropdown.jsx'
import React, { useState } from 'react'
import { ArrowDown, ArrowUp, Pencil, Plus, Star, Trash2 } from 'lucide-react'
import { effortLabel } from './model-options.js'

export function Switch({ label, checked, onChange, disabled }) {
  return <button type="button" className="pr-switch" role="switch" aria-label={label} aria-checked={checked}
    disabled={disabled} onClick={() => onChange(!checked)} />
}

export function Tool({ label, children, ...props }) {
  return <button type="button" className="tool-icon" title={label} aria-label={label} {...props}>{children}</button>
}

function ModelForm({ model, codex, api, save, cancel }) {
  const [levels, setLevels] = useState(model?.efforts ?? [])
  const [initial, setInitial] = useState(model?.defaultEffort || '')
  return <form className="pr-box" onSubmit={async e => {
    e.preventDefault()
    const fields = new FormData(e.currentTarget)
    const id = fields.get('slug').trim()
    await save({ id, name: fields.get('label').trim() || id, ...(levels.length && {
      efforts: levels, defaultEffort: levels.includes(initial) ? initial : levels[0],
    }) })
  }}>
    <label>{t('models.modelId')}<input name="slug" readOnly={!!model?.id} required defaultValue={model?.id} placeholder={t(api ? 'models.apiIdHint' : 'models.idHint')} /></label>
    <label>{t('models.name')}<input name="label" defaultValue={model?.name} placeholder={t('models.labelHint')} /></label>
    {codex && <>
      <div>{t('models.effort')}</div>
      <div className="pr-actions">{['none','minimal','low','medium','high','xhigh','max'].map(level =>
        <label key={level}><input type="checkbox" checked={levels.includes(level)} onChange={e =>
          setLevels(e.target.checked ? [...levels,level] : levels.filter(l => l !== level))} />{effortLabel(level)}</label>)}</div>
      {!!levels.length && <label>{t('models.defaultEffort')}<Dropdown aria-label={t('models.defaultEffort')} value={levels.includes(initial) ? initial : levels[0]} onChange={e => setInitial(e.target.value)}>
        {levels.map(l => <option key={l} value={l}>{effortLabel(l)}</option>)}</Dropdown></label>}
    </>}
    <div className="pr-actions"><button type="button" onClick={cancel}>{t('providers.cancel')}</button><button>{t('models.saveModel')}</button></div>
  </form>
}

export function ProviderModels({ entry, health, patch, editApi }) {
  const [filter, setFilter] = useState('')
  const [editing, edit] = useState(null)
  const [error, issue] = useState('')
  const { hidden, favorites, customModels, modelOrder } = entry
  const models = health?.models || []
  const builtins = models.filter(m => !m.custom).map(m => m.id)
  const allHidden = builtins.every(id => hidden.includes(id))
  const rows = models.filter(m => (m.name + ' ' + m.id).toLowerCase().includes(filter.trim().toLowerCase()))
  const favorite = id => favorites.includes(id) ? favorites.filter(v => v !== id) : [...favorites,id]
  const visibility = (id, show) => {
    if (editApi) return editApi({ action: id ? show ? 'show' : 'hide' : show ? 'showAll' : 'hideAll', id })
    const ids = id ? [id] : builtins
    return patch({ hidden: show ? hidden.filter(item => !ids.includes(item)) : [...new Set([...hidden, ...ids])] })
  }
  const move = (id, direction) => {
    if (editApi) return editApi({ action: 'move', id, offset: direction })
    const items = models.map(m => m.id), index = items.indexOf(id)
    items.splice(index, 1)
    items.splice(index + direction, 0, id)
    patch({ modelOrder: items })
  }
  const save = async model => {
    const id = editing.id
    if (model && model.id !== id && models.some(m => m.id === model.id)) return issue(t('models.duplicateModel'))
    let saved
    if (editApi) saved = await editApi({ action: id ? 'rename' : 'add', id: model.id, name: model.name })
    else if (id && !editing.custom) {
      const labels = { ...entry.labels, [id]: model.name }
      if (model.name === id) delete labels[id]
      saved = await patch({ labels })
    } else saved = await patch({ customModels: id ? customModels.map(m => m.id === id ? model : m) : [...customModels, model] })
    if (saved) edit(null)
  }
  return <section className="pr-models">
    <h3>{t('settings.section.providers')} <small>{t('models.modelCount', { count: models.length, hidden: models.filter(m => m.hidden).length })}</small></h3>
    <div className="pr-actions">
      <input type="search" value={filter} onChange={e => setFilter(e.target.value)} placeholder={t('models.filter')} aria-label={t('models.filter')} />
      <button disabled={!builtins.length} onClick={() => visibility(null, allHidden)}>{allHidden ? t('models.showAll') : t('models.hideAll')}</button>
      <button onClick={() => { issue(''); edit({}) }}><Plus />{t('models.addModel')}</button>
    </div>
    {editing && <ModelForm key={editing.id || 'new'} model={editing} api={!!editApi}
      codex={entry.driver === 'codex' && (!editing.id || editing.custom)} save={save} cancel={() => edit(null)} />}
    {editing && error && <small role="alert">{error}</small>}
    {health?.modelError && <small>{health.modelError}</small>}
    {!rows.length && <small>{filter ? t('models.noMatches') : health?.modelsStatus === 'loading' ? t('models.loading') : t('models.notLoaded')}</small>}
    {[t('models.favorites'),t('models.available'),t('models.hidden')].map((title, index) => {
      const group = rows.filter(m => (m.favorite ? 0 : m.hidden ? 2 : 1) === index)
      return !!group.length && <React.Fragment key={title}><h4>{title}</h4>
        {group.map((m, i) => <div className="pr-line" key={m.id}>
          <Tool label={(m.favorite ? t('models.unstar') : t('models.star')) + m.name} onClick={() =>
            editApi ? editApi({ action: m.favorite ? 'unstar' : 'star', id: m.id }) : patch({ favorites: favorite(m.id) })}>
            <Star className={m.favorite ? 'pr-starred' : ''} />
          </Tool>
          <div className="pr-grow">{m.name}<small>{[m.id !== m.name && m.id,m.custom && t('models.custom'),m.efforts?.map(effortLabel).join(' · ')].filter(Boolean).join(' · ')}</small></div>
          {!filter.trim() && group.length > 1 && <>
            <Tool label={t('models.moveUp') + m.name} disabled={i === 0} onClick={() => move(m.id, -1)}><ArrowUp /></Tool>
            <Tool label={t('models.moveDown') + m.name} disabled={i === group.length - 1} onClick={() => move(m.id, 1)}><ArrowDown /></Tool>
          </>}
          <Tool label={t('models.edit') + m.name} onClick={() => { issue(''); edit(m) }}><Pencil /></Tool>
          {(m.custom || editApi) && <>
            <Tool label={t('models.delete') + m.name} onClick={() => editApi ? editApi({ action: 'remove', id: m.id }) :
              patch({ customModels: customModels.filter(v => v.id !== m.id),
              modelOrder: modelOrder.filter(v => v !== m.id), favorites: favorites.filter(v => v !== m.id) })}><Trash2 /></Tool>
          </>}
          {!m.custom && <Switch label={t('models.showModel') + m.name} checked={!m.hidden} onChange={on => visibility(m.id, on)} />}
        </div>)}
      </React.Fragment>
    })}
  </section>
}
