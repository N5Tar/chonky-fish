import React, { useState, type ComponentPropsWithoutRef, type FormEvent, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Pencil, Plus, Star, Trash2 } from 'lucide-react'
import type { CatalogEdit, CatalogModel } from '../../providers/algorithms/catalog.ts'
import type { ProviderConfig, ProviderModelEntry } from '../../work/algorithms/provider-settings.ts'
import { t } from '../i18n.ts'
import { Dropdown } from './dropdown.tsx'
import { effortLabel } from './model-options.ts'

// Adapted from T3 Code's ProviderModelsSection (MIT, see T3-LICENSE.txt).
const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

type ModelRow = ProviderModelEntry | CatalogModel

interface EditableModel {
  readonly id?: string
  readonly name?: string
  readonly custom?: boolean
  readonly efforts?: readonly string[]
  readonly defaultEffort?: string
}

interface SavedModelInput {
  readonly id: string
  readonly name: string
  readonly efforts?: string[]
  readonly defaultEffort?: string
}

export interface SwitchProps {
  readonly label: string
  readonly checked: boolean
  readonly onChange: (checked: boolean) => void
  readonly disabled?: boolean
}

export interface ToolProps extends ComponentPropsWithoutRef<'button'> {
  readonly label: string
  readonly children: ReactNode
}

export interface ProviderModelsHealth {
  readonly models?: readonly ModelRow[]
  readonly modelError?: string
  readonly modelsStatus?: string
}

export type ProviderModelsPatch = Partial<Pick<ProviderConfig, 'hidden' | 'favorites' | 'customModels' | 'modelOrder' | 'labels'>>

export type ProviderModelsProps =
  | {
      readonly entry: Pick<ProviderConfig, 'driver' | 'hidden' | 'favorites' | 'customModels' | 'modelOrder' | 'labels'>
      readonly health?: ProviderModelsHealth
      readonly patch: (changes: ProviderModelsPatch) => Promise<boolean> | boolean
      readonly editApi?: undefined
    }
  | {
      readonly entry: { readonly driver: 'api'; readonly hidden: readonly string[] }
      readonly health?: ProviderModelsHealth
      readonly patch?: undefined
      readonly editApi: (edit: CatalogEdit) => Promise<boolean> | boolean
    }

const isCustomModel = (model: ModelRow | EditableModel): boolean => 'custom' in model && Boolean(model.custom)
const effortsOf = (model: ModelRow | EditableModel): readonly string[] | undefined =>
  'efforts' in model ? model.efforts : undefined
const defaultEffortOf = (model: EditableModel): string => 'defaultEffort' in model ? model.defaultEffort || '' : ''

export function Switch({ label, checked, onChange, disabled }: SwitchProps) {
  return <button type="button" className="pr-switch" role="switch" aria-label={label} aria-checked={checked}
    disabled={disabled} onClick={() => onChange(!checked)} />
}

export function Tool({ label, children, ...props }: ToolProps) {
  return <button type="button" className="tool-icon" title={label} aria-label={label} {...props}>{children}</button>
}

function ModelForm({ model, codex, api, save, cancel }: {
  readonly model: EditableModel
  readonly codex: boolean
  readonly api: boolean
  readonly save: (model: SavedModelInput) => Promise<void>
  readonly cancel: () => void
}) {
  const [levels, setLevels] = useState<string[]>(() => model.efforts ? [...model.efforts] : [])
  const [initial, setInitial] = useState<string>(() => defaultEffortOf(model))
  const defaultEffort = levels.includes(initial) ? initial : (levels[0] ?? '')
  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const id = String(fields.get('slug') ?? '').trim()
    const name = String(fields.get('label') ?? '').trim() || id
    await save({ id, name, ...(levels.length ? { efforts: levels, defaultEffort } : {}) })
  }
  return <form className="pr-box" onSubmit={event => { void onSubmit(event) }}>
    <label>{t('models.modelId')}<input name="slug" readOnly={Boolean(model.id)} required defaultValue={model.id}
      placeholder={t(api ? 'models.apiIdHint' : 'models.idHint')} /></label>
    <label>{t('models.name')}<input name="label" defaultValue={model.name} placeholder={t('models.labelHint')} /></label>
    {codex && <>
      <div>{t('models.effort')}</div>
      <div className="pr-actions">{EFFORT_LEVELS.map(level =>
        <label key={level}><input type="checkbox" checked={levels.includes(level)} onChange={e =>
          setLevels(e.target.checked ? [...levels, level] : levels.filter(l => l !== level))} />{effortLabel(level)}</label>)}</div>
      {levels.length > 0 && <label>{t('models.defaultEffort')}<Dropdown aria-label={t('models.defaultEffort')} value={defaultEffort}
        onChange={e => setInitial(e.target.value)}>
        {levels.map(l => <option key={l} value={l}>{effortLabel(l)}</option>)}</Dropdown></label>}
    </>}
    <div className="pr-actions"><button type="button" onClick={cancel}>{t('providers.cancel')}</button><button>{t('models.saveModel')}</button></div>
  </form>
}

export function ProviderModels(props: ProviderModelsProps) {
  const { entry, health, editApi } = props
  const [filter, setFilter] = useState('')
  const [editing, edit] = useState<EditableModel | null>(null)
  const [error, issue] = useState('')
  const models = health?.models ?? []
  const hiddenSet = new Set(entry.hidden)
  const builtins: string[] = []
  let hiddenCount = 0
  let allHidden = true
  for (const model of models) {
    if (model.hidden) hiddenCount++
    if (!isCustomModel(model)) {
      builtins.push(model.id)
      if (!hiddenSet.has(model.id)) allHidden = false
    }
  }
  const query = filter.trim().toLowerCase()
  const favRows: ModelRow[] = []
  const availRows: ModelRow[] = []
  const hiddenRows: ModelRow[] = []
  let matchCount = 0
  for (const model of models) {
    const name = model.name ?? ''
    if (query && !(name + ' ' + model.id).toLowerCase().includes(query)) continue
    matchCount++
    if (model.favorite) favRows.push(model)
    else if (model.hidden) hiddenRows.push(model)
    else availRows.push(model)
  }
  const sections: readonly (readonly [string, readonly ModelRow[]])[] = [
    [t('models.favorites'), favRows],
    [t('models.available'), availRows],
    [t('models.hidden'), hiddenRows],
  ]
  const visibility = (id: string | null, show: boolean) => {
    if (editApi) {
      const action = id ? (show ? 'show' : 'hide') : (show ? 'showAll' : 'hideAll')
      return editApi(id ? { action, id } : { action })
    }
    const ids = id ? [id] : builtins
    const idSet = new Set(ids)
    return props.patch({
      hidden: show ? entry.hidden.filter(item => !idSet.has(item)) : [...new Set([...entry.hidden, ...ids])],
    })
  }
  const move = (id: string, direction: -1 | 1) => {
    if (editApi) return editApi({ action: 'move', id, offset: direction })
    const items = models.map(m => m.id)
    const index = items.indexOf(id)
    if (index < 0 || index + direction < 0 || index + direction >= items.length) return
    items.splice(index, 1)
    items.splice(index + direction, 0, id)
    return props.patch({ modelOrder: items })
  }
  const save = async (model: SavedModelInput): Promise<void> => {
    if (!editing) return
    const id = editing.id
    if (model.id !== id && models.some(m => m.id === model.id)) {
      issue(t('models.duplicateModel'))
      return
    }
    let saved: boolean
    if (editApi) {
      saved = Boolean(await editApi({ action: id ? 'rename' : 'add', id: model.id, name: model.name }))
    } else if (id && !editing.custom) {
      const labels: Record<string, string> = { ...props.entry.labels }
      if (model.name === id) delete labels[id]
      else Object.defineProperty(labels, id, { value: model.name, enumerable: true, writable: true, configurable: true })
      saved = Boolean(await props.patch({ labels }))
    } else {
      const customModels = props.entry.customModels
      saved = Boolean(await props.patch({
        customModels: id ? customModels.map(m => m.id === id ? model : m) : [...customModels, model],
      }))
    }
    if (saved) edit(null)
  }
  return <section className="pr-models">
    <h3>{t('settings.section.providers')} <small>{t('models.modelCount', { count: models.length, hidden: hiddenCount })}</small></h3>
    <div className="pr-actions">
      <input type="search" value={filter} onChange={e => setFilter(e.target.value)} placeholder={t('models.filter')} aria-label={t('models.filter')} />
      <button disabled={!builtins.length} onClick={() => { void visibility(null, allHidden) }}>{allHidden ? t('models.showAll') : t('models.hideAll')}</button>
      <button onClick={() => { issue(''); edit({}) }}><Plus />{t('models.addModel')}</button>
    </div>
    {editing && <ModelForm key={editing.id || 'new'} model={editing} api={Boolean(editApi)}
      codex={entry.driver === 'codex' && (!editing.id || Boolean(editing.custom))} save={save} cancel={() => edit(null)} />}
    {editing && error && <small role="alert">{error}</small>}
    {health?.modelError && <small>{health.modelError}</small>}
    {!matchCount && <small>{filter ? t('models.noMatches') : health?.modelsStatus === 'loading' ? t('models.loading') : t('models.notLoaded')}</small>}
    {sections.map(([title, group]) => {
      return group.length > 0 && <React.Fragment key={title}><h4>{title}</h4>
        {group.map((m, i) => {
          const name = m.name ?? m.id
          const custom = isCustomModel(m)
          const efforts = effortsOf(m)
          return <div className="pr-line" key={m.id}>
            <Tool label={(m.favorite ? t('models.unstar') : t('models.star')) + name} onClick={() => {
              if (editApi) { void editApi({ action: m.favorite ? 'unstar' : 'star', id: m.id }); return }
              const favorites = props.entry.favorites
              void props.patch({ favorites: favorites.includes(m.id) ? favorites.filter(v => v !== m.id) : [...favorites, m.id] })
            }}>
              <Star className={m.favorite ? 'pr-starred' : ''} />
            </Tool>
            <div className="pr-grow">{name}<small>{[m.id !== name && m.id, custom && t('models.custom'), efforts?.map(effortLabel).join(' · ')].filter(Boolean).join(' · ')}</small></div>
            {!query && group.length > 1 && <>
              <Tool label={t('models.moveUp') + name} disabled={i === 0} onClick={() => { void move(m.id, -1) }}><ArrowUp /></Tool>
              <Tool label={t('models.moveDown') + name} disabled={i === group.length - 1} onClick={() => { void move(m.id, 1) }}><ArrowDown /></Tool>
            </>}
            <Tool label={t('models.edit') + name} onClick={() => { issue(''); edit({ ...m, custom }) }}><Pencil /></Tool>
            {(custom || Boolean(editApi)) && <Tool label={t('models.delete') + name} onClick={() => {
              if (editApi) { void editApi({ action: 'remove', id: m.id }); return }
              void props.patch({
                customModels: props.entry.customModels.filter(v => v.id !== m.id),
                modelOrder: props.entry.modelOrder.filter(v => v !== m.id),
                favorites: props.entry.favorites.filter(v => v !== m.id),
              })
            }}><Trash2 /></Tool>}
            {!custom && <Switch label={t('models.showModel') + name} checked={!m.hidden} onChange={on => { void visibility(m.id, on) }} />}
          </div>
        })}
      </React.Fragment>
    })}
  </section>
}
