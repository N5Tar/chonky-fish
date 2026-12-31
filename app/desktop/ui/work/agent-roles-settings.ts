import { onLocaleChange, t } from '../i18n.ts'
import { AGENT_AVATAR_IDS, normalizeAgentAvatarId, type AgentAvatarId } from './algorithms/agent-persona.ts'
import { element } from './timeline.ts'

export interface AgentRoleLimits {
  readonly maxRoles: number
  readonly minConcurrent: number
  readonly maxConcurrent: number
}

// esbuild replaces this exact globalThis property in the desktop bundle.
declare const globalThis: {
  readonly __AGENT_ROLES_LIMITS__: AgentRoleLimits
}

export interface AgentRoleEntry {
  readonly id: string
  readonly title?: string
  readonly providerId?: string
  readonly model?: string
  readonly effort?: string
  readonly whenToUse?: string
  readonly avatarId?: string
}

export interface AgentRoleModelOption {
  readonly id: string
  readonly name?: string
  readonly efforts?: readonly (string | { readonly id: string })[]
  readonly defaultEffort?: string
}

export interface AgentRoleProvider {
  readonly id: string
  readonly driver?: string
  readonly name?: string
  readonly enabled?: boolean
  readonly available?: boolean
  readonly models?: readonly AgentRoleModelOption[]
}

export interface AgentRoleSnapshot {
  readonly roles: readonly AgentRoleEntry[]
  readonly providers: readonly AgentRoleProvider[]
  readonly maxRoles: number
  readonly maxConcurrent: number
  readonly minConcurrent: number
  readonly maxConcurrentLimit: number
}

export type AgentRoleRequest =
  | { readonly action: 'read' }
  | { readonly action: 'reset' }
  | { readonly action: 'delete'; readonly id: string }
  | { readonly action: 'setMaxConcurrent'; readonly maxConcurrent: number }
  | {
    readonly action: 'save'
    readonly role: {
      readonly id: string
      readonly title: string
      readonly providerId: string
      readonly model: string
      readonly effort: string
      readonly whenToUse: string
      readonly avatarId: AgentAvatarId | ''
    }
  }

export interface AgentRolesWorkspace {
  agentRoles(input: AgentRoleRequest): Promise<unknown>
}

export interface AgentRolesHandle {
  show(visible: boolean): void
  refresh(): Promise<void>
  dispose(): void
}

type DropdownHandle = NonNullable<ReturnType<NonNullable<Window['ChonkyFishUI']>['enhanceSelect']>>

interface RouteDraftRow {
  avatarId: AgentAvatarId | ''
  providerId: string
  model: string
  effort: string
  readonly modelSelect: HTMLSelectElement
  readonly effortSelect: HTMLSelectElement
  readonly modelRow: HTMLDivElement
  readonly effortRow: HTMLDivElement
  readonly logoSlot: HTMLSpanElement
  modelDropdown: DropdownHandle | null
  effortDropdown: DropdownHandle | null
}

interface LiveControls {
  readonly concurrencyCard: HTMLElement
  readonly concurrencySelect: HTMLSelectElement
  readonly concurrencyDropdown: DropdownHandle | null
  readonly concurrencyErrorEl: HTMLDivElement
  readonly reset: HTMLButtonElement
  readonly add: HTMLButtonElement
  readonly asideAdd: HTMLButtonElement | null
  readonly proceed: HTMLButtonElement | null
  readonly remove: HTMLButtonElement | null
  readonly syncAvatar: (() => void) | null
  readonly syncDirty: (() => void) | null
}

interface AvatarKeyNav {
  readonly picker: HTMLDivElement
  onKey(event: KeyboardEvent, optionBtn: HTMLButtonElement): void
}

type SvgShape = readonly [string, Readonly<Record<string, string>>]

const BUILTIN = new Set(['coding', 'ui', 'review', 'fast'])
const PROVIDERS: Readonly<Record<string, string>> = {
  codex: 'Codex',
  agy: 'Antigravity',
  cursor: 'Cursor',
  grok: 'Grok',
  dsh: 'DeepSeek',
}
const EFFORTS: readonly string[] = ['minimal', 'low', 'medium', 'high', 'xhigh']
const DIGITS_RE = /^\d+$/
const agentRoleLimits = globalThis.__AGENT_ROLES_LIMITS__
const SVG_NS = 'http://www.w3.org/2000/svg'

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = '',
  className = '',
): HTMLElementTagNameMap[K] => element(tag, text, className)

const CUSTOM_ROLE_ICON: readonly SvgShape[] = [
  ['rect', { x: '4', y: '6', width: '16', height: '12', rx: '3' }],
  ['path', { d: 'M9 11h.01M15 11h.01M9.5 15h5M12 2v4' }],
]

const ROLE_ICONS: Readonly<Record<string, readonly SvgShape[]>> = {
  coding: [['path', { d: 'm8 9-4 3 4 3m8-6 4 3-4 3m-5 4 2-14' }]],
  ui: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M12 3a9 9 0 0 0 0 18 2.5 2.5 0 0 0 2.5-2.5c0-.6-.2-1.1-.6-1.5a1.5 1.5 0 0 1 1.1-2.5H17a4 4 0 0 0 4-4' }],
    ['circle', { cx: '8.5', cy: '10', r: '1' }],
    ['circle', { cx: '12', cy: '7.5', r: '1' }],
    ['circle', { cx: '15.5', cy: '10', r: '1' }],
  ],
  review: [
    ['path', { d: 'M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6Z' }],
    ['path', { d: 'm9.5 12 1.8 1.8 3.5-3.6' }],
  ],
  fast: [['path', { d: 'M13 2 4 14h7l-1 8 9-12h-7Z' }]],
  custom: CUSTOM_ROLE_ICON,
}

const GLYPH_ICONS: Readonly<Record<'reset' | 'plus' | 'warn' | 'auto' | 'check', readonly SvgShape[]>> = {
  reset: [['path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5' }]],
  plus: [['path', { d: 'M12 5v14M5 12h14' }]],
  warn: [['path', { d: 'M12 9v4m0 4h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z' }]],
  auto: [
    ['path', { d: 'M12 3.5 13.9 9.1 19.5 11l-5.6 1.9L12 18.5l-1.9-5.6L4.5 11l5.6-1.9Z' }],
    ['path', { d: 'M19 3.5v3M17.5 5h3' }],
  ],
  check: [['path', { d: 'm5.5 12.5 4.2 4.2L18.5 8' }]],
}

function svgIcon(shapes: readonly SvgShape[], className = ''): SVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.setAttribute('class', className)
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG_NS, tag)
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
    svg.append(node)
  }
  return svg
}

function providerLogo(driver: string): HTMLSpanElement | null {
  if (!driver) return null
  const tpl = document.getElementById('sidebar-' + driver)
  if (!(tpl instanceof HTMLTemplateElement)) return null
  const wrap = el('span', '', 'ar-provider-logo')
  wrap.setAttribute('aria-hidden', 'true')
  wrap.append(tpl.content.cloneNode(true))
  return wrap
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isAgentRoleModelOption(value: unknown): value is AgentRoleModelOption {
  if (!isRecord(value) || typeof value.id !== 'string') return false
  if (value.name !== undefined && typeof value.name !== 'string') return false
  if (value.defaultEffort !== undefined && typeof value.defaultEffort !== 'string') return false
  if (value.efforts !== undefined && (!Array.isArray(value.efforts) || !value.efforts.every(item =>
    typeof item === 'string' || (isRecord(item) && typeof item.id === 'string')))) {
    return false
  }
  return true
}

function isAgentRoleProvider(value: unknown): value is AgentRoleProvider {
  if (!isRecord(value) || typeof value.id !== 'string') return false
  if (value.models !== undefined && (!Array.isArray(value.models) || !value.models.every(isAgentRoleModelOption))) {
    return false
  }
  return (value.driver === undefined || typeof value.driver === 'string') &&
    (value.name === undefined || typeof value.name === 'string') &&
    (value.enabled === undefined || typeof value.enabled === 'boolean') &&
    (value.available === undefined || typeof value.available === 'boolean')
}

function isAgentRoleEntry(value: unknown): value is AgentRoleEntry {
  if (!isRecord(value) || typeof value.id !== 'string') return false
  return ['title', 'providerId', 'model', 'effort', 'whenToUse', 'avatarId'].every(
    key => value[key] === undefined || typeof value[key] === 'string',
  )
}

function parseAgentRoleSnapshot(raw: unknown): (Partial<AgentRoleSnapshot> & { readonly roles: readonly AgentRoleEntry[] }) | null {
  if (!isRecord(raw) || !Array.isArray(raw.roles) || !raw.roles.every(isAgentRoleEntry)) return null
  const providers = Array.isArray(raw.providers) && raw.providers.every(isAgentRoleProvider) ? raw.providers : undefined
  return {
    roles: raw.roles,
    ...(providers ? { providers } : {}),
    ...(typeof raw.maxRoles === 'number' ? { maxRoles: raw.maxRoles } : {}),
    ...(typeof raw.maxConcurrent === 'number' ? { maxConcurrent: raw.maxConcurrent } : {}),
    ...(typeof raw.minConcurrent === 'number' ? { minConcurrent: raw.minConcurrent } : {}),
    ...(typeof raw.maxConcurrentLimit === 'number' ? { maxConcurrentLimit: raw.maxConcurrentLimit } : {}),
  }
}

function errorMessage(cause: unknown): string {
  return typeof cause === 'object' && cause !== null && 'message' in cause && typeof cause.message === 'string'
    ? cause.message
    : ''
}

function providerName(provider: AgentRoleProvider | null): string {
  if (!provider) return ''
  const driver = provider.driver ?? ''
  return provider.name || (Object.hasOwn(PROVIDERS, driver) ? PROVIDERS[driver] : undefined) || driver || provider.id || ''
}

function concurrencyBounds(data: Partial<AgentRoleSnapshot> | null | undefined): {
  minConcurrent: number
  maxConcurrentLimit: number
  maxConcurrent: number
} {
  const minConcurrent = typeof data?.minConcurrent === 'number' && Number.isSafeInteger(data.minConcurrent) && data.minConcurrent >= 1
    ? data.minConcurrent
    : agentRoleLimits.minConcurrent
  const maxConcurrentLimit = typeof data?.maxConcurrentLimit === 'number' && Number.isSafeInteger(data.maxConcurrentLimit) && data.maxConcurrentLimit >= minConcurrent
    ? data.maxConcurrentLimit
    : Math.max(minConcurrent, agentRoleLimits.maxConcurrent)
  const maxConcurrent = typeof data?.maxConcurrent === 'number' && Number.isSafeInteger(data.maxConcurrent)
    ? Math.min(maxConcurrentLimit, Math.max(minConcurrent, data.maxConcurrent))
    : maxConcurrentLimit
  return { minConcurrent, maxConcurrentLimit, maxConcurrent }
}

function createOption(value: string, label: string): HTMLOptionElement {
  const item = document.createElement('option')
  item.value = value
  item.textContent = label
  return item
}

function avatarLabel(avatarId: string | undefined): string {
  const normalized = normalizeAgentAvatarId(avatarId)
  if (!normalized) return t('agentRoles.avatarAuto')
  const key = 'agentRoles.avatar.' + normalized
  const label = t(key)
  return label === key ? normalized : label
}

function avatarThumb(avatarId: AgentAvatarId, className = ''): HTMLSpanElement {
  const wrap = el('span', '', className ? 'ar-avatar-thumb ' + className : 'ar-avatar-thumb')
  wrap.dataset.character = avatarId
  wrap.setAttribute('aria-hidden', 'true')
  wrap.append(el('span', '', 'agent-avatar-art'))
  return wrap
}

function roleBadgeIcon(id: string): HTMLSpanElement {
  const icon = el('span', '', 'ar-role-icon')
  icon.dataset.role = BUILTIN.has(id) ? id : 'custom'
  const shapes = (Object.hasOwn(ROLE_ICONS, id) ? ROLE_ICONS[id] : undefined) ?? CUSTOM_ROLE_ICON
  icon.append(svgIcon(shapes))
  return icon
}

function roleLeadingVisual(roleId: string, avatarId: string | undefined, className = ''): HTMLSpanElement {
  const normalized = normalizeAgentAvatarId(avatarId)
  return normalized ? avatarThumb(normalized, className) : roleBadgeIcon(roleId)
}

export function mountAgentRolesSettings(root: HTMLElement | null, workspace: AgentRolesWorkspace): AgentRolesHandle {
  if (!root) throw new Error('Missing agent roles container')
  const container: HTMLElement = root
  let snapshot: AgentRoleSnapshot = {
    roles: [],
    providers: [],
    maxRoles: agentRoleLimits.maxRoles,
    maxConcurrent: agentRoleLimits.maxConcurrent,
    minConcurrent: agentRoleLimits.minConcurrent,
    maxConcurrentLimit: agentRoleLimits.maxConcurrent,
  }
  let selectedId = ''
  let pending = false
  let concurrencyPending = false
  let pendingMaxConcurrent: number | null = null
  let error = ''
  let concurrencyError: { readonly message: string } | null = null
  let confirmReset = false
  let focusTitleNext = false
  let dropdowns: DropdownHandle[] = []
  let liveControls: LiveControls | null = null
  let avatarKeyNav: AvatarKeyNav | null = null
  let disposed = false

  function handleAvatarKeyDown(event: KeyboardEvent): void {
    if (disposed || pending || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
    const nav = avatarKeyNav
    if (!nav || !nav.picker.isConnected) return
    const optionBtn = event.target instanceof Element ? event.target.closest('.ar-avatar-option') : null
    if (!(optionBtn instanceof HTMLButtonElement) || optionBtn.disabled || !nav.picker.contains(optionBtn)) return
    nav.onKey(event, optionBtn)
  }
  // Settings shell captures document keydown and calls stopImmediatePropagation().
  // Handle picker arrow/activation keys on window capture phase so keyboard radio nav works.
  window.addEventListener('keydown', handleAvatarKeyDown, true)

  function applySnapshot(result: Partial<AgentRoleSnapshot> & { readonly roles: readonly AgentRoleEntry[] }): void {
    snapshot = {
      roles: result.roles,
      providers: Array.isArray(result.providers) ? result.providers : snapshot.providers,
      maxRoles: typeof result.maxRoles === 'number' && Number.isSafeInteger(result.maxRoles) && result.maxRoles >= 0
        ? result.maxRoles
        : snapshot.maxRoles,
      ...concurrencyBounds(result),
    }
  }

  function syncConcurrencyOptions(select: HTMLSelectElement): void {
    const min = snapshot.minConcurrent
    const max = snapshot.maxConcurrentLimit
    const count = max - min + 1
    if (select.options.length === count &&
        Array.from(select.options, (item, index) => item.value === String(min + index)).every(Boolean)) {
      return
    }
    const items: HTMLOptionElement[] = []
    for (let value = min; value <= max; value += 1) {
      items.push(createOption(String(value), t('agentRoles.maxConcurrentOption', { count: value })))
    }
    select.replaceChildren(...items)
  }

  function syncConcurrencyControl(): void {
    if (!liveControls) return
    const { concurrencyCard, concurrencySelect, concurrencyDropdown, concurrencyErrorEl } = liveControls
    syncConcurrencyOptions(concurrencySelect)
    concurrencySelect.value = String(pendingMaxConcurrent ?? snapshot.maxConcurrent)
    concurrencySelect.disabled = pending
    concurrencyCard.setAttribute('aria-busy', String(concurrencyPending))
    if (concurrencyError) {
      concurrencyErrorEl.hidden = false
      concurrencyErrorEl.textContent = concurrencyError.message || t('agentRoles.maxConcurrentFailed')
    } else {
      concurrencyErrorEl.hidden = true
      concurrencyErrorEl.textContent = ''
    }
    concurrencyDropdown?.sync?.()
  }

  function syncControls(): void {
    if (disposed || !liveControls) return
    syncConcurrencyControl()
    liveControls.reset.disabled = pending
    liveControls.add.disabled = pending || snapshot.roles.length >= snapshot.maxRoles
    if (liveControls.asideAdd) liveControls.asideAdd.disabled = pending
    if (liveControls.proceed) liveControls.proceed.disabled = pending
    if (liveControls.remove) liveControls.remove.disabled = pending
    liveControls.syncAvatar?.()
    liveControls.syncDirty?.()
  }

  function destroyDropdowns(): void {
    for (const handle of dropdowns) handle.destroy?.()
    dropdowns = []
  }

  function enhance(select: HTMLSelectElement): DropdownHandle | null {
    const api = window.ChonkyFishUI?.enhanceSelect
    if (typeof api !== 'function') return null
    const handle = api(select)
    if (handle) dropdowns.push(handle)
    return handle
  }

  function findProvider(providerId: string): AgentRoleProvider | null {
    return snapshot.providers.find(item => item.id === providerId) || null
  }

  function routeSummary(role: AgentRoleEntry): { driver: string; text: string; unavailable: boolean } {
    if (!role.providerId) return { driver: '', text: t('agentRoles.defaultProvider'), unavailable: false }
    const provider = findProvider(role.providerId)
    const driver = provider?.driver || role.providerId.split('.')[0] || ''
    const unavailable = !provider || !provider.enabled || !provider.available
    const parts = [provider ? providerName(provider) : role.providerId]
    if (role.model) {
      const found = provider?.models?.find(item => item.id === role.model)
      parts.push(found?.name || role.model)
    }
    if (role.effort && driver === 'codex' && role.model) parts.push(role.effort)
    return { driver, text: parts.join(' · '), unavailable }
  }

  function updateProvider(row: RouteDraftRow, providerId: string, preserveUnknown = false): void {
    row.providerId = providerId
    const provider = findProvider(providerId)
    const modelSelect = row.modelSelect
    const models = provider?.models || []
    const previous = row.model
    const hasPrevious = Boolean(previous) && models.some(model => model.id === previous)
    modelSelect.replaceChildren(
      createOption('', t('agentRoles.defaultModel')),
      ...models.map(model => createOption(model.id, model.name || model.id)),
    )
    if (previous && !hasPrevious && preserveUnknown) {
      modelSelect.append(createOption(previous, previous + ' · ' + t('agentRoles.unavailable')))
      row.model = previous
    } else {
      row.model = hasPrevious ? previous : ''
    }
    modelSelect.value = row.model
    modelSelect.disabled = pending || !providerId

    row.effortSelect.replaceChildren(createOption('', t('agentRoles.defaultEffort')))
    const model = models.find(item => item.id === row.model)
    const efforts = Array.isArray(model?.efforts)
      ? model.efforts.map(value => (typeof value === 'string' ? value : value.id)).filter(Boolean)
      : EFFORTS
    const isCodex = provider?.driver === 'codex' || (!provider && providerId.startsWith('codex'))
    const effortEnabled = isCodex && Boolean(row.model)
    if (effortEnabled) {
      row.effortSelect.append(...efforts.map(value => createOption(value, value)))
      if (model?.defaultEffort && !efforts.includes(model.defaultEffort)) {
        row.effortSelect.append(createOption(model.defaultEffort, model.defaultEffort))
      }
      if (preserveUnknown && row.effort && !efforts.includes(row.effort) && row.effort !== model?.defaultEffort) {
        row.effortSelect.append(createOption(row.effort, row.effort))
      }
    }
    row.effort = effortEnabled && (efforts.includes(row.effort) || (preserveUnknown && Boolean(row.effort))) ? row.effort : ''
    row.effortSelect.value = row.effort
    row.effortSelect.disabled = pending || !effortEnabled
    row.effortRow.classList.toggle('is-muted', !effortEnabled)
    row.modelRow.classList.toggle('is-muted', !providerId)
    const logo = providerLogo(provider?.driver || (providerId ? providerId.split('.')[0] || '' : ''))
    row.logoSlot.replaceChildren(...(logo ? [logo] : []))
    row.logoSlot.hidden = !logo
    row.modelDropdown?.sync?.()
    row.effortDropdown?.sync?.()
  }

  function ensureSelection(): AgentRoleEntry | null {
    const first = snapshot.roles[0]
    if (!first) {
      selectedId = ''
      return null
    }
    const hit = snapshot.roles.find(item => item.id === selectedId)
    if (hit) return hit
    selectedId = first.id
    return first
  }

  async function saveMaxConcurrent(rawValue: string): Promise<void> {
    if (disposed || pending || concurrencyPending) {
      syncConcurrencyControl()
      return
    }
    const next = DIGITS_RE.test(rawValue) ? Number(rawValue) : NaN
    if (!Number.isSafeInteger(next) || next < snapshot.minConcurrent || next > snapshot.maxConcurrentLimit) {
      syncConcurrencyControl()
      return
    }
    if (next === snapshot.maxConcurrent) {
      concurrencyError = null
      syncConcurrencyControl()
      return
    }
    pending = true
    concurrencyPending = true
    pendingMaxConcurrent = next
    concurrencyError = null
    syncControls()
    try {
      const result = parseAgentRoleSnapshot(await workspace.agentRoles({ action: 'setMaxConcurrent', maxConcurrent: next }))
      if (!result || !Number.isSafeInteger(result.maxConcurrent)) {
        throw new Error(t('agentRoles.maxConcurrentFailed'))
      }
      applySnapshot(result)
    } catch (cause) {
      concurrencyError = { message: errorMessage(cause).trim() }
    } finally {
      pending = false
      concurrencyPending = false
      pendingMaxConcurrent = null
      syncControls()
    }
  }

  async function request(input: AgentRoleRequest, { silent = false, selectId = '' } = {}): Promise<void> {
    if (disposed || pending) return
    pending = true
    error = ''
    if (!silent) render()
    else syncControls()
    try {
      const result = parseAgentRoleSnapshot(await workspace.agentRoles(input))
      if (result) {
        applySnapshot(result)
        if (input.action === 'read' || input.action === 'reset') concurrencyError = null
        if (selectId && result.roles.some(item => item.id === selectId)) selectedId = selectId
      }
    } catch (cause) {
      error = errorMessage(cause) || t('agentRoles.failed')
    }
    pending = false
    if (!disposed) render()
  }

  function buildConcurrencyCard(): { card: HTMLElement; select: HTMLSelectElement; errorEl: HTMLDivElement } {
    const card = el('section', '', 'ar-card ar-concurrency')
    card.setAttribute('aria-label', t('agentRoles.maxConcurrentLabel'))
    const row = el('div', '', 'ar-concurrency-row')
    const copy = el('div', '', 'ar-concurrency-copy')
    const label = el('label', t('agentRoles.maxConcurrentLabel'), 'ar-row-label')
    label.htmlFor = 'agentRoleMaxConcurrent'
    const help = el('p', t('agentRoles.maxConcurrentHelp'), 'ar-concurrency-help')
    help.id = 'agentRoleMaxConcurrentHelp'
    copy.append(label, help)
    const control = el('div', '', 'ar-control ar-concurrency-control')
    const select = document.createElement('select')
    select.id = 'agentRoleMaxConcurrent'
    select.setAttribute('aria-label', t('agentRoles.maxConcurrentLabel'))
    select.setAttribute('aria-describedby', 'agentRoleMaxConcurrentHelp')
    syncConcurrencyOptions(select)
    select.value = String(pendingMaxConcurrent ?? snapshot.maxConcurrent)
    select.disabled = pending
    control.append(select)
    row.append(copy, control)
    const errorEl = el('div', '', 'ar-concurrency-error')
    errorEl.setAttribute('role', 'alert')
    card.append(row, errorEl)
    select.addEventListener('change', () => { void saveMaxConcurrent(select.value) })
    return { card, select, errorEl }
  }

  function addRole(): void {
    const id = 'role-' + Math.random().toString(36).slice(2, 8)
    focusTitleNext = true
    confirmReset = false
    void request({ action: 'save', role: { id, title: t('agentRoles.newRole'), providerId: '', model: '', effort: '', whenToUse: '', avatarId: '' } }, { selectId: id })
  }

  function render(): void {
    if (disposed) return
    destroyDropdowns()
    liveControls = null
    avatarKeyNav = null
    const current = ensureSelection()
    const pane = el('div', '', 'agent-roles')

    const header = el('header', '', 'agent-roles-head')
    const heading = el('div', '', 'ar-head-copy')
    const titleRow = el('div', '', 'ar-head-title')
    titleRow.append(el('h2', t('agentRoles.title')),
      el('span', t('agentRoles.roleCount', { count: snapshot.roles.length, max: snapshot.maxRoles }), 'ar-count'))
    heading.append(titleRow, el('p', t('agentRoles.help')))

    const actions = el('div', '', 'agent-role-actions')
    const reset = el('button', '', 'cf-btn is-ghost is-sm ar-action-btn')
    reset.type = 'button'
    reset.disabled = pending
    reset.append(svgIcon(GLYPH_ICONS.reset), el('span', t('agentRoles.reset')))
    reset.addEventListener('click', () => { confirmReset = !confirmReset; render() })

    const add = el('button', '', 'cf-btn is-sm ar-action-btn ar-add-btn')
    add.type = 'button'
    add.disabled = pending || snapshot.roles.length >= snapshot.maxRoles
    add.append(svgIcon(GLYPH_ICONS.plus), el('span', t('agentRoles.add')))
    add.addEventListener('click', addRole)
    actions.append(reset, add)
    header.append(heading, actions)
    pane.append(header)

    let proceed: HTMLButtonElement | null = null
    if (confirmReset) {
      const confirm = el('div', '', 'agent-role-confirm')
      confirm.setAttribute('role', 'alert')
      confirm.append(svgIcon(GLYPH_ICONS.warn, 'ar-warn-icon'),
        el('span', t('agentRoles.confirmReset')))
      const confirmActions = el('div', '', 'ar-confirm-actions')
      const cancel = el('button', t('agentRoles.cancel'), 'cf-btn is-ghost is-sm')
      cancel.type = 'button'
      cancel.addEventListener('click', () => { confirmReset = false; render() })
      proceed = el('button', t('agentRoles.reset'), 'cf-btn is-primary is-sm')
      proceed.type = 'button'
      proceed.disabled = pending
      proceed.addEventListener('click', () => { confirmReset = false; void request({ action: 'reset' }) })
      confirmActions.append(cancel, proceed)
      confirm.append(confirmActions)
      pane.append(confirm)
    }

    if (error) {
      const err = el('div', error, 'agent-role-error')
      err.setAttribute('role', 'alert')
      pane.append(err)
    }

    const concurrency = buildConcurrencyCard()
    pane.append(concurrency.card)

    if (!snapshot.roles.length) {
      const empty = el('div', '', 'agent-role-empty')
      empty.append(svgIcon(CUSTOM_ROLE_ICON), el('p', t('agentRoles.empty')))
      pane.append(empty)
      container.replaceChildren(pane)
      liveControls = {
        concurrencyCard: concurrency.card,
        concurrencySelect: concurrency.select,
        concurrencyDropdown: enhance(concurrency.select),
        concurrencyErrorEl: concurrency.errorEl,
        reset,
        add,
        asideAdd: null,
        proceed,
        remove: null,
        syncAvatar: null,
        syncDirty: null,
      }
      syncConcurrencyControl()
      return
    }
    if (!current) return
    const activeRole: AgentRoleEntry = current

    const grid = el('div', '', 'ar-grid')
    const aside = el('aside', '', 'ar-list')
    aside.setAttribute('aria-label', t('agentRoles.title'))
    const navList = el('div', '', 'ar-list-items')

    for (const role of snapshot.roles) {
      const active = activeRole.id === role.id
      const roleAvatarId = normalizeAgentAvatarId(role.avatarId)
      const item = el('button', '', 'ar-item')
      item.type = 'button'
      item.dataset.active = String(active)
      item.dataset.avatar = roleAvatarId || 'auto'
      item.setAttribute('aria-current', active ? 'true' : 'false')
      item.addEventListener('click', () => {
        if (selectedId === role.id) return
        selectedId = role.id
        render()
      })

      const copy = el('div', '', 'ar-item-copy')
      const head = el('div', '', 'ar-item-head')
      head.append(el('strong', role.title || role.id, 'truncate'))
      if (!roleAvatarId) {
        head.append(el('span', t('agentRoles.avatarAuto'), 'ar-avatar-tag is-auto'))
      } else {
        head.append(el('span', ' · ' + t('agentRoles.avatarOptionLabel', { name: avatarLabel(roleAvatarId) }), 'ar-visually-hidden'))
      }

      const summary = routeSummary(role)
      const subLine = el('div', '', 'ar-item-sub' + (summary.unavailable ? ' is-warn' : ''))
      const logo = providerLogo(summary.driver)
      if (logo) subLine.append(logo)
      subLine.append(el('span', summary.text, 'truncate'))
      item.title = [role.title || role.id, t('agentRoles.avatarOptionLabel', { name: avatarLabel(roleAvatarId) }), summary.text].filter(Boolean).join(' · ')

      copy.append(head, subLine)
      item.append(roleLeadingVisual(role.id, roleAvatarId, 'ar-item-avatar'), copy)
      navList.append(item)
    }

    aside.append(navList)

    let asideAdd: HTMLButtonElement | null = null
    if (snapshot.roles.length < snapshot.maxRoles) {
      asideAdd = el('button', '', 'ar-aside-add')
      asideAdd.type = 'button'
      asideAdd.disabled = pending
      asideAdd.append(svgIcon(GLYPH_ICONS.plus), el('span', t('agentRoles.add')))
      asideAdd.addEventListener('click', addRole)
      aside.append(asideAdd)
    }

    const initialAvatarId = normalizeAgentAvatarId(activeRole.avatarId)
    const detail = el('form', '', 'ar-detail')
    const detailHead = el('div', '', 'ar-detail-head')
    const detailIdentity = el('div', '', 'ar-detail-identity')
    const detailAvatarSlot = el('div', '', 'ar-detail-avatar-slot')
    const detailMeta = el('div', '', 'ar-detail-meta')
    const titlePreview = el('h3', activeRole.title || activeRole.id, 'truncate')
    const detailBadges = el('div', '', 'ar-detail-badges')
    const detailAvatarTag = el('span', avatarLabel(initialAvatarId), 'ar-avatar-tag')
    detailBadges.append(el('code', activeRole.id), detailAvatarTag)
    detailMeta.append(titlePreview, detailBadges)
    detailIdentity.append(detailAvatarSlot, detailMeta)
    detailHead.append(detailIdentity)

    // Group 1: Basic info
    const infoSection = el('section', '', 'ar-section')
    const infoCard = el('div', '', 'ar-card')

    const nameRow = el('label', '', 'ar-row')
    nameRow.append(el('span', t('agentRoles.name'), 'ar-row-label'))
    const name = document.createElement('input')
    name.className = 'ar-input'
    name.value = activeRole.title || ''
    name.maxLength = 80
    name.setAttribute('aria-label', t('agentRoles.name'))
    name.placeholder = t('agentRoles.name')
    name.required = true
    nameRow.append(name)

    const descRow = el('label', '', 'ar-row ar-row-stack')
    descRow.append(el('span', t('agentRoles.whenToUse'), 'ar-row-label'))
    const description = document.createElement('textarea')
    description.className = 'ar-textarea'
    description.value = activeRole.whenToUse || ''
    description.maxLength = 500
    description.rows = 2
    description.setAttribute('aria-label', t('agentRoles.whenToUse'))
    description.placeholder = t('agentRoles.whenToUse')
    descRow.append(description)

    infoCard.append(nameRow, descRow)
    infoSection.append(infoCard)

    // Group 2: Avatar selection (auto or fixed portrait)
    const avatarSection = el('section', '', 'ar-section')
    const avatarHeading = el('h4', t('agentRoles.avatar'))
    avatarHeading.id = 'agentRoleAvatarLabel'
    const avatarCard = el('div', '', 'ar-card ar-avatar-card')
    const avatarPicker = el('div', '', 'ar-avatar-picker')
    avatarPicker.setAttribute('role', 'radiogroup')
    avatarPicker.setAttribute('aria-labelledby', avatarHeading.id)
    avatarPicker.setAttribute('aria-describedby', 'agentRoleAvatarHelp')
    const avatarChoices: readonly (AgentAvatarId | '')[] = ['', ...AGENT_AVATAR_IDS]
    const avatarButtons = avatarChoices.map(avatarId => {
      const isAuto = avatarId === ''
      const labelText = avatarLabel(avatarId)
      const btn = el('button', '', 'ar-avatar-option' + (isAuto ? ' is-auto' : ''))
      btn.type = 'button'
      btn.dataset.avatar = avatarId
      btn.setAttribute('role', 'radio')
      btn.setAttribute('aria-label', t('agentRoles.avatarOptionLabel', { name: labelText }))
      btn.title = labelText
      const preview = isAuto
        ? (() => {
          const badge = el('span', '', 'ar-avatar-auto-badge')
          badge.setAttribute('aria-hidden', 'true')
          badge.append(svgIcon(GLYPH_ICONS.auto))
          return badge
        })()
        : avatarThumb(avatarId, 'ar-picker-avatar')
      const check = el('span', '', 'ar-avatar-check')
      check.setAttribute('aria-hidden', 'true')
      check.append(svgIcon(GLYPH_ICONS.check))
      btn.append(preview, el('span', labelText, 'ar-avatar-name'), check)
      btn.addEventListener('click', () => {
        if (pending) return
        data.avatarId = avatarId
        syncAvatar()
        syncDirty()
      })
      avatarPicker.append(btn)
      return btn
    })
    avatarKeyNav = {
      picker: avatarPicker,
      onKey(event, optionBtn) {
        const currentIndex = avatarButtons.indexOf(optionBtn)
        if (currentIndex < 0) return
        let nextIndex = -1
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % avatarButtons.length
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + avatarButtons.length) % avatarButtons.length
        else if (event.key === 'Home') nextIndex = 0
        else if (event.key === 'End') nextIndex = avatarButtons.length - 1
        else if (event.key === ' ' || event.key === 'Enter') nextIndex = currentIndex
        if (nextIndex < 0) return
        event.preventDefault()
        event.stopPropagation()
        const target = avatarButtons[nextIndex]
        if (!target) return
        data.avatarId = normalizeAgentAvatarId(target.dataset.avatar)
        syncAvatar()
        syncDirty()
        target.focus()
      },
    }
    const avatarHelp = el('p', t('agentRoles.avatarHelp'), 'ar-avatar-help')
    avatarHelp.id = 'agentRoleAvatarHelp'
    avatarCard.append(avatarPicker, avatarHelp)
    avatarSection.append(avatarHeading, avatarCard)

    // Group 3: Model routing
    const routeSection = el('section', '', 'ar-section')
    routeSection.append(el('h4', t('agentRoles.provider') + ' · ' + t('agentRoles.model')))
    const routeCard = el('div', '', 'ar-card agent-role-route')

    const providerSelect = document.createElement('select')
    providerSelect.setAttribute('aria-label', t('agentRoles.provider'))
    providerSelect.append(createOption('', t('agentRoles.defaultProvider')))
    const available = snapshot.providers.filter(provider => provider.enabled && provider.available)
    providerSelect.append(...available.map(provider => createOption(provider.id, providerName(provider))))
    if (activeRole.providerId && !available.some(provider => provider.id === activeRole.providerId)) {
      providerSelect.append(createOption(activeRole.providerId, activeRole.providerId + ' · ' + t('agentRoles.unavailable')))
    }
    providerSelect.value = activeRole.providerId || ''

    const modelSelect = document.createElement('select')
    modelSelect.setAttribute('aria-label', t('agentRoles.model'))

    const effortSelect = document.createElement('select')
    effortSelect.setAttribute('aria-label', t('agentRoles.effort'))

    const providerRow = el('div', '', 'ar-row')
    providerRow.append(el('span', t('agentRoles.provider'), 'ar-row-label'))
    const providerControl = el('div', '', 'ar-control')
    const logoSlot = el('span', '', 'ar-control-logo')
    providerControl.append(logoSlot, providerSelect)
    providerRow.append(providerControl)

    const modelRow = el('div', '', 'ar-row')
    modelRow.append(el('span', t('agentRoles.model'), 'ar-row-label'))
    const modelControl = el('div', '', 'ar-control')
    modelControl.append(modelSelect)
    modelRow.append(modelControl)

    const effortRow = el('div', '', 'ar-row')
    effortRow.append(el('span', t('agentRoles.effort'), 'ar-row-label'))
    const effortControl = el('div', '', 'ar-control')
    effortControl.append(effortSelect)
    effortRow.append(effortControl)

    routeCard.append(providerRow, modelRow, effortRow)
    routeSection.append(routeCard)

    const data: RouteDraftRow = {
      avatarId: initialAvatarId,
      providerId: activeRole.providerId || '',
      model: activeRole.model || '',
      effort: activeRole.effort || '',
      modelSelect,
      effortSelect,
      modelRow,
      effortRow,
      logoSlot,
      modelDropdown: null,
      effortDropdown: null,
    }

    function syncAvatar(): void {
      const selected = normalizeAgentAvatarId(data.avatarId)
      data.avatarId = selected
      detailAvatarSlot.replaceChildren(roleLeadingVisual(activeRole.id, selected, 'ar-detail-avatar'))
      detailAvatarTag.textContent = avatarLabel(selected)
      detailAvatarTag.classList.toggle('is-auto', !selected)
      detailAvatarTag.dataset.avatar = selected || 'auto'
      for (const btn of avatarButtons) {
        const checked = (btn.dataset.avatar || '') === selected
        btn.setAttribute('aria-checked', String(checked))
        btn.tabIndex = checked ? 0 : -1
        btn.classList.toggle('is-selected', checked)
        btn.disabled = pending
      }
    }

    const save = el('button', t('agentRoles.save'), 'cf-btn is-primary is-sm ar-save-btn')
    save.type = 'submit'

    function isDirty(): boolean {
      return name.value.trim() !== (activeRole.title || '') ||
        description.value.trim() !== (activeRole.whenToUse || '') ||
        data.avatarId !== initialAvatarId ||
        data.providerId !== (activeRole.providerId || '') ||
        data.model !== (activeRole.model || '') ||
        data.effort !== (activeRole.effort || '')
    }

    function syncDirty(): void {
      const dirty = isDirty()
      titlePreview.textContent = name.value.trim() || activeRole.id
      save.disabled = pending || !dirty
      save.classList.toggle('is-dirty', dirty)
    }

    const footer = el('div', '', 'ar-detail-footer')

    const remove = el('button', t('agentRoles.delete'), 'cf-btn is-ghost is-sm ar-delete-btn')
    remove.type = 'button'
    remove.disabled = pending
    remove.addEventListener('click', () => { void request({ action: 'delete', id: activeRole.id }) })
    footer.append(remove, save)

    detail.append(detailHead, infoSection, avatarSection, routeSection, footer)
    grid.append(aside, detail)
    pane.append(grid)
    container.replaceChildren(pane)

    // Enhance selects after mounting into DOM so measurements & menus work cleanly.
    const concurrencyDropdown = enhance(concurrency.select)
    const providerDropdown = enhance(providerSelect)
    data.modelDropdown = enhance(modelSelect)
    data.effortDropdown = enhance(effortSelect)
    liveControls = {
      concurrencyCard: concurrency.card,
      concurrencySelect: concurrency.select,
      concurrencyDropdown,
      concurrencyErrorEl: concurrency.errorEl,
      reset,
      add,
      asideAdd,
      proceed,
      remove,
      syncAvatar,
      syncDirty,
    }
    syncConcurrencyControl()
    updateProvider(data, data.providerId, true)
    providerDropdown?.sync?.()
    syncAvatar()
    syncDirty()

    name.addEventListener('input', syncDirty)
    description.addEventListener('input', syncDirty)
    providerSelect.addEventListener('change', () => {
      data.model = ''
      data.effort = ''
      updateProvider(data, providerSelect.value)
      syncDirty()
    })
    modelSelect.addEventListener('change', () => {
      data.model = modelSelect.value
      data.effort = ''
      updateProvider(data, data.providerId)
      syncDirty()
    })
    effortSelect.addEventListener('change', () => {
      data.effort = effortSelect.value
      syncDirty()
    })
    detail.addEventListener('submit', event => {
      event.preventDefault()
      void request({ action: 'save', role: {
        id: activeRole.id,
        title: name.value.trim(),
        providerId: data.providerId,
        model: data.model,
        effort: data.effort,
        whenToUse: description.value.trim(),
        avatarId: data.avatarId,
      } })
    })

    if (focusTitleNext) {
      focusTitleNext = false
      name.focus()
      name.select()
    }
  }

  render()
  const unlisten = onLocaleChange(() => render())
  return {
    show(visible) {
      if (visible && !pending) void request({ action: 'read' }, { silent: snapshot.roles.length > 0 })
    },
    refresh() { return request({ action: 'read' }) },
    dispose() {
      disposed = true
      liveControls = null
      avatarKeyNav = null
      window.removeEventListener('keydown', handleAvatarKeyDown, true)
      destroyDropdowns()
      unlisten()
    },
  }
}
