/** 桌面内置插件的本地管理页。页面只提交意图，原生窗口确认后由宿主保存。 */
import { DESKTOP } from '../../core/contracts/spec.ts'
import { hostI18n, type I18nApi, type PageCatalog, type PageCatalogPlugin, type PageHostContext, type PageShellHooks } from './nav.ts'
import { escapeHtml, renderPageShell, safeJsonScript } from './pages/page-shell.ts'

export interface PluginsPageCatalogPlugin extends PageCatalogPlugin {
  readonly title: string
  readonly group: string
  readonly requires: readonly string[]
  readonly permissions: readonly string[]
  readonly status: string
}

export interface PluginsPageCatalog extends PageCatalog {
  readonly plugins: readonly PluginsPageCatalogPlugin[]
}

export interface PluginsPageOptions {
  catalog: PluginsPageCatalog
  notice?: string
  hostContext?: PageHostContext | null
}

const GROUP_KEYS = new Map<string, string>(Object.entries({
  desktop: 'companion.plugins.group.desktop',
  work: 'companion.plugins.group.work',
  pet: 'companion.plugins.group.pet',
  companion: 'companion.plugins.group.companion',
  connections: 'companion.plugins.group.connections',
}))

const PERMISSION_KEYS = new Map<string, string>(Object.entries({
  'work.projects': 'companion.plugins.permission.workProjects',
  'work.drafts': 'companion.plugins.permission.workDrafts',
  'work.execute': 'companion.plugins.permission.workExecute',
  'work.read': 'companion.plugins.permission.workRead',
  'work.edit': 'companion.plugins.permission.workEdit',
  'work.notify': 'companion.plugins.permission.workNotify',
  'work.issues': 'companion.plugins.permission.workIssues',
  'work.automate': 'companion.plugins.permission.workAutomate',
  'work.handoff': 'companion.plugins.permission.workHandoff',
  'work.handoff.report': 'companion.plugins.permission.workHandoffReport',
  'schedule.manage': 'companion.plugins.permission.scheduleManage',
  routes: 'companion.plugins.permission.routes',
  'plugins.manage': 'companion.plugins.permission.pluginsManage',
  power: 'companion.plugins.permission.power',
  'config.write': 'companion.plugins.permission.configWrite',
  'models.manage': 'companion.plugins.permission.modelsManage',
  'models.use': 'companion.plugins.permission.modelsUse',
  'mcp.manage': 'companion.plugins.permission.mcpManage',
  'mcp.use': 'companion.plugins.permission.mcpUse',
  network: 'companion.plugins.permission.network',
  process: 'companion.plugins.permission.process',
  'state.write': 'companion.plugins.permission.stateWrite',
  'wallet.write': 'companion.plugins.permission.walletWrite',
  'profile.read': 'companion.plugins.permission.profileRead',
  'full-access': 'companion.plugins.permission.fullAccess',
  'session.write': 'companion.plugins.permission.sessionWrite',
  'chat.read': 'companion.plugins.permission.chatRead',
  'chat.deliver': 'companion.plugins.permission.chatDeliver',
  'chat.send': 'companion.plugins.permission.chatSend',
  timer: 'companion.plugins.permission.timer',
  tools: 'companion.plugins.permission.tools',
  'tools.inspect': 'companion.plugins.permission.toolsInspect',
  'tools.execute': 'companion.plugins.permission.toolsExecute',
  events: 'companion.plugins.permission.events',
  'skills.write': 'companion.plugins.permission.skillsWrite',
  'diary.write': 'companion.plugins.permission.diaryWrite',
  'memory.write': 'companion.plugins.permission.memoryWrite',
  perception: 'companion.plugins.permission.perception',
  migration: 'companion.plugins.permission.migration',
  onboarding: 'companion.plugins.permission.onboarding',
  microphone: 'companion.plugins.permission.microphone',
  'native.avatar': 'companion.plugins.permission.nativeAvatar',
  'native.input': 'companion.plugins.permission.nativeInput',
}))

const STATUS_META = new Map<string, readonly [string, string]>([
  ['active', ['companion.plugins.status.active', 'is-ok']],
  ['disabled', ['companion.plugins.status.disabled', '']],
  ['blocked', ['companion.plugins.status.blocked', 'is-warn']],
  ['failed', ['companion.plugins.status.failed', 'is-danger']],
  ['invalid', ['companion.plugins.status.invalid', 'is-warn']],
])
const FAILED_STATUS_META: readonly [string, string] = ['companion.plugins.status.failed', 'is-danger']
const ISSUE_STATUSES = new Set<string>(['blocked', 'failed', 'invalid'])

const EXTRA_CSS = `
  .plugin-list > h2 { margin: 4px 0 9px 4px; font-size: 14px; }
  .plugin-list > h2 span { color: var(--cf-ink-tertiary); font-weight: 500; margin-left: 6px; }
  .plugin-copy { min-width: 0; overflow-wrap: anywhere; font-size: 12px; line-height: 1.6; color: var(--cf-ink-secondary); }
  .plugin-name { display: flex; flex-wrap: wrap; gap: 7px; align-items: center; margin-bottom: 3px; }
  .plugin-name strong { color: var(--cf-ink); font-size: 14px; }
  .plugin-copy .issue { color: var(--cf-danger); }
  .plugin-copy .impact { color: var(--cf-warn); }
  .plugin-copy summary { cursor: pointer; color: var(--cf-accent); width: fit-content; }
  .plugin-copy summary:focus-visible { outline: 2px solid var(--cf-accent); outline-offset: 2px; }
  .plugin-copy details { margin-top: 3px; }
  .plugin-row[hidden] { display: none; }
  .plugin-row > button { flex-shrink: 0; min-width: 62px; }
  .plugin-row > small { text-align: center; color: var(--cf-ink-secondary); min-width: 62px; }
  .plugin-filters { display: flex; align-items: center; gap: 10px; }
  .plugin-filters > .cf-dropdown, .plugin-filters > select { flex: none; width: 134px; }
  .plugin-filters input { flex: 1; min-width: 0; }
  .plugin-filters output { color: var(--cf-ink-secondary); font-size: 12px; white-space: nowrap; }
  @media (max-width: 520px) {
    .plugin-filters { flex-wrap: wrap; }
    .plugin-filters input { flex-basis: 100%; }
    .plugin-row { padding: 12px; gap: 10px; }
  }
`

const PERM_WORK_EXECUTE = 1
const PERM_WORK_NOTIFY = 2
const PERM_WORK_HANDOFF = 4
const PERM_WORK_REPORT = 8
const PERM_SCHEDULE_MANAGE = 16
const PERM_WORK_DRAFTS = 32
const PERM_FULL_ACCESS = 64

interface DependencyIndex {
  readonly plugins: readonly PluginsPageCatalogPlugin[]
  readonly byId: ReadonlyMap<string, PluginsPageCatalogPlugin>
  readonly indexById: ReadonlyMap<string, number>
  readonly escapedTitles: readonly string[]
  readonly escapedIds: readonly string[]
  readonly dependents: readonly (readonly number[])[]
  readonly stamp: Uint32Array
  readonly queue: Int32Array
  readonly hasDuplicateIds: boolean
  nextStamp: number
}

function buildDependencyIndex(plugins: readonly PluginsPageCatalogPlugin[]): DependencyIndex {
  const n = plugins.length
  const byId = new Map<string, PluginsPageCatalogPlugin>()
  const indexById = new Map<string, number>()
  const escapedTitles = new Array<string>(n)
  const escapedIds = new Array<string>(n)
  const dependents: number[][] = Array.from({ length: n }, () => [])
  let hasDuplicateIds = false
  for (let i = 0; i < n; i += 1) {
    const plugin = plugins[i]
    if (byId.has(plugin.id)) hasDuplicateIds = true
    byId.set(plugin.id, plugin)
    indexById.set(plugin.id, i)
    escapedTitles[i] = escapeHtml(plugin.title)
    escapedIds[i] = escapeHtml(plugin.id)
  }
  const byIdDependents = hasDuplicateIds ? new Map<string, number[]>() : null
  for (let i = 0; i < n; i += 1) {
    const plugin = plugins[i]
    if (!plugin.enabled) continue
    for (const req of plugin.requires) {
      if (byIdDependents) {
        const list = byIdDependents.get(req)
        if (list) list.push(i)
        else byIdDependents.set(req, [i])
      } else {
        const reqIdx = indexById.get(req)
        if (reqIdx !== undefined) dependents[reqIdx].push(i)
      }
    }
  }
  if (byIdDependents) {
    for (let i = 0; i < n; i += 1) {
      const list = byIdDependents.get(plugins[i].id)
      if (list) dependents[i] = list
    }
  }
  return {
    plugins,
    byId,
    indexById,
    escapedTitles,
    escapedIds,
    dependents,
    stamp: new Uint32Array(n),
    queue: new Int32Array(n),
    hasDuplicateIds,
    nextStamp: 1,
  }
}

// 只标出已选择启用的依赖方；用整数反向邻接表与戳记数组避免重复扫描和分配。
function formatAffectedNames(index: DependencyIndex, rootIdx: number, sep: string): string {
  if (!index.dependents[rootIdx].length) return ''
  const n = index.plugins.length
  const stamp = index.stamp
  const mark = (index.nextStamp += 1)
  if (index.hasDuplicateIds) {
    const rootId = index.plugins[rootIdx].id
    const visitedIds = new Set<string>([rootId])
    const pending: string[] = [rootId]
    for (let head = 0; head < pending.length; head += 1) {
      const key = pending[head]
      for (const item of index.plugins) {
        if (item.enabled && !visitedIds.has(item.id) && item.requires.includes(key)) {
          visitedIds.add(item.id)
          pending.push(item.id)
        }
      }
    }
    let out = ''
    for (let i = 0; i < n; i += 1) {
      const id = index.plugins[i].id
      if (id === rootId || !visitedIds.has(id)) continue
      const titleIdx = index.indexById.get(id) ?? i
      out += (out ? sep : '') + index.escapedTitles[titleIdx]
    }
    return out
  }
  const queue = index.queue
  queue[0] = rootIdx
  stamp[rootIdx] = mark
  let tail = 1
  for (let head = 0; head < tail; head += 1) {
    const edges = index.dependents[queue[head]]
    for (let e = 0; e < edges.length; e += 1) {
      const next = edges[e]
      if (stamp[next] === mark) continue
      stamp[next] = mark
      queue[tail] = next
      tail += 1
    }
  }
  if (tail === 1) return ''
  let out = ''
  for (let i = 0; i < n; i += 1) {
    if (i === rootIdx || stamp[i] !== mark) continue
    out += (out ? sep : '') + index.escapedTitles[i]
  }
  return out
}

function formatNames(index: DependencyIndex, keys: readonly string[], sep: string): string {
  let out = ''
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    const idx = index.indexById.get(key)
    out += (i ? sep : '') + (idx !== undefined ? index.escapedTitles[idx] : escapeHtml(key))
  }
  return out
}

function permissionLabel(key: string, shell: PageShellHooks | undefined, i18n: I18nApi): string {
  const customEn = i18n.locale === 'en' && shell?.permissionLabelsEn && Object.hasOwn(shell.permissionLabelsEn, key)
    ? shell.permissionLabelsEn[key]
    : undefined
  if (customEn) return customEn
  const custom = shell?.permissionLabels && Object.hasOwn(shell.permissionLabels, key) ? shell.permissionLabels[key] : undefined
  if (custom) return custom
  const permKey = PERMISSION_KEYS.get(key)
  if (permKey) return i18n.t(permKey)
  return key
}

interface RowLabels {
  readonly sep: string
  readonly permissionsPrefix: string
  readonly noExtraPermissions: string
  readonly includesPrefix: string
  readonly requiresPrefix: string
  readonly affectedPrefix: string
  readonly detailsSummary: string
  readonly idPrefix: string
  readonly depsPrefix: string
  readonly depsNone: string
  readonly permIdsPrefix: string
  readonly required: string
  readonly actionUndo: string
  readonly actionDisable: string
  readonly actionEnable: string
  readonly pendingEnable: string
  readonly pendingDisable: string
  readonly impactWorkExecute: string
  readonly impactWorkNotify: string
  readonly impactWorkHandoff: string
  readonly impactWorkHandoffReport: string
  readonly impactScheduleManage: string
  readonly impactWorkDrafts: string
  readonly impactFullAccess: string
  readonly codexNotice: string
}

function pluginRow(
  plugin: PluginsPageCatalogPlugin,
  pluginIdx: number,
  index: DependencyIndex,
  shell: PageShellHooks | undefined,
  labels: RowLabels,
  i18n: I18nApi,
): string {
  const { t } = i18n
  const name = index.escapedTitles[pluginIdx]
  const idEsc = index.escapedIds[pluginIdx]
  const sep = labels.sep
  const affected = plugin.enabled && !plugin.required ? formatAffectedNames(index, pluginIdx, sep) : ''
  let missingText = ''
  for (let i = 0; i < plugin.requires.length; i += 1) {
    const key = plugin.requires[i]
    const dep = index.byId.get(key)
    if (dep?.enabled) continue
    const depIdx = index.indexById.get(key)
    missingText += (missingText ? sep : '') + (depIdx !== undefined ? index.escapedTitles[depIdx] : escapeHtml(key))
  }
  const canChange = Boolean(plugin.enabled) || !missingText
  const action = plugin.pendingRestart ? labels.actionUndo : plugin.enabled ? labels.actionDisable : labels.actionEnable
  const pending = plugin.pendingRestart ? (plugin.enabled ? labels.pendingEnable : labels.pendingDisable) : ''
  const status = plugin.status === 'disabled' && plugin.error ? 'invalid' : plugin.status
  const [labelKey, tone] = STATUS_META.get(status) ?? FAILED_STATUS_META
  const statusLabel = t(labelKey)
  const filter = plugin.error || ISSUE_STATUSES.has(status) ? 'issue' : status

  let permFlags = 0
  let permText = ''
  let permIdText = ''
  for (let i = 0; i < plugin.permissions.length; i += 1) {
    const key = plugin.permissions[i]
    if (key === 'work.execute') permFlags |= PERM_WORK_EXECUTE
    else if (key === 'work.notify') permFlags |= PERM_WORK_NOTIFY
    else if (key === 'work.handoff') permFlags |= PERM_WORK_HANDOFF
    else if (key === 'work.handoff.report') permFlags |= PERM_WORK_REPORT
    else if (key === 'schedule.manage') permFlags |= PERM_SCHEDULE_MANAGE
    else if (key === 'work.drafts') permFlags |= PERM_WORK_DRAFTS
    else if (key === 'full-access') permFlags |= PERM_FULL_ACCESS
    permText += (i ? sep : '') + escapeHtml(permissionLabel(key, shell, i18n))
    permIdText += (i ? sep : '') + escapeHtml(key)
  }

  return `<div class="cf-group-row plugin-row" data-status="${escapeHtml(filter)}" data-pending="${Boolean(pending)}">
    <div class="plugin-copy">
      <div class="plugin-name">
        <strong>${name}</strong>
        <span class="cf-pill ${tone}"><span class="cf-pill-dot"></span>${escapeHtml(statusLabel)}</span>
        ${pending ? `<span class="cf-pill is-warn">${pending}</span>` : ''}
      </div>
      ${plugin.error ? `<div class="issue">${escapeHtml(plugin.error)}</div>` : ''}
      <div>${labels.permissionsPrefix}${permText || labels.noExtraPermissions}</div>
      ${plugin.includes?.length ? `<div>${labels.includesPrefix}${formatNames(index, plugin.includes.map(item => item.id), sep)}</div>` : ''}
      ${permFlags & PERM_WORK_EXECUTE ? `<div class="impact">${labels.impactWorkExecute}</div>` : ''}
      ${plugin.id === 'work.codex' ? `<div class="impact">${labels.codexNotice}</div>` : ''}
      ${permFlags & PERM_WORK_NOTIFY ? `<div>${labels.impactWorkNotify}</div>` : ''}
      ${permFlags & PERM_WORK_HANDOFF ? `<div class="impact">${labels.impactWorkHandoff}</div>` : ''}
      ${permFlags & PERM_WORK_REPORT ? `<div>${labels.impactWorkHandoffReport}</div>` : ''}
      ${permFlags & PERM_SCHEDULE_MANAGE ? `<div class="impact">${labels.impactScheduleManage}</div>` : ''}
      ${permFlags & PERM_WORK_DRAFTS ? `<div>${labels.impactWorkDrafts}</div>` : ''}
      ${permFlags & PERM_FULL_ACCESS ? `<div class="impact">${labels.impactFullAccess}</div>` : ''}
      ${missingText ? `<div class="impact">${labels.requiresPrefix}${missingText}</div>` : ''}
      ${affected ? `<div class="impact">${labels.affectedPrefix}${affected}</div>` : ''}
      <details>
        <summary>${labels.detailsSummary}</summary>
        <div>${labels.idPrefix}${idEsc}${plugin.version ? ` · v${escapeHtml(plugin.version)}` : ''}</div>
        <div>${labels.depsPrefix}${plugin.requires.length ? formatNames(index, plugin.requires, sep) : labels.depsNone}</div>
        ${permIdText ? `<div>${labels.permIdsPrefix}${permIdText}</div>` : ''}
      </details>
    </div>
    ${plugin.required ? `<small>${labels.required}</small>` : `<button type="button" class="cf-btn is-sm ${plugin.enabled ? 'is-secondary' : 'is-primary'}" disabled
      aria-label="${action}${name}" ${canChange ? `data-plugin="${idEsc}" data-enabled="${!plugin.enabled}"` : ''}>${action}</button>`}
  </div>`
}

export function pluginsPageHtml({ catalog, notice, hostContext }: PluginsPageOptions): string {
  const i18n = hostI18n(hostContext)
  const { t, locale } = i18n
  const { plugins, revision } = catalog
  const shell = hostContext?.shell
  const index = buildDependencyIndex(plugins)
  const groups = new Map<string, number[]>()
  let pendingCount = 0
  for (let i = 0; i < plugins.length; i += 1) {
    const plugin = plugins[i]
    if (plugin.pendingRestart) pendingCount += 1
    const existing = groups.get(plugin.group)
    if (existing) existing.push(i)
    else groups.set(plugin.group, [i])
  }
  const labels: RowLabels = {
    sep: t('composer.listSeparator'),
    permissionsPrefix: escapeHtml(t('companion.plugins.permissionsPrefix')),
    noExtraPermissions: escapeHtml(t('companion.plugins.noExtraPermissions')),
    includesPrefix: escapeHtml(t('companion.plugins.includesPrefix')),
    requiresPrefix: escapeHtml(t('companion.plugins.requiresPrefix')),
    affectedPrefix: escapeHtml(t('companion.plugins.affectedPrefix')),
    detailsSummary: escapeHtml(t('companion.plugins.detailsSummary')),
    idPrefix: escapeHtml(t('companion.plugins.idPrefix')),
    depsPrefix: escapeHtml(t('companion.plugins.depsPrefix')),
    depsNone: escapeHtml(t('companion.plugins.depsNone')),
    permIdsPrefix: escapeHtml(t('companion.plugins.permIdsPrefix')),
    required: escapeHtml(t('companion.plugins.required')),
    actionUndo: escapeHtml(t('companion.plugins.action.undo')),
    actionDisable: escapeHtml(t('companion.plugins.action.disable')),
    actionEnable: escapeHtml(t('companion.plugins.action.enable')),
    pendingEnable: escapeHtml(t('companion.plugins.pendingEnable')),
    pendingDisable: escapeHtml(t('companion.plugins.pendingDisable')),
    impactWorkExecute: escapeHtml(t('companion.plugins.impact.workExecute')),
    impactWorkNotify: escapeHtml(t('companion.plugins.impact.workNotify')),
    impactWorkHandoff: escapeHtml(t('companion.plugins.impact.workHandoff', { defaultDays: DESKTOP.work.settledRetention.defaultDays, disabledValue: DESKTOP.work.settledRetention.disabledValue })),
    impactWorkHandoffReport: escapeHtml(t('companion.plugins.impact.workHandoffReport')),
    impactScheduleManage: escapeHtml(t('companion.plugins.impact.scheduleManage')),
    impactWorkDrafts: escapeHtml(t('companion.plugins.impact.workDrafts')),
    impactFullAccess: escapeHtml(t('companion.plugins.impact.fullAccess')),
    codexNotice: escapeHtml((locale === 'en' ? shell?.codexNoticeEn || shell?.codexNotice : shell?.codexNotice) || t('companion.plugins.codexNotice')),
  }
  let groupsHtml = ''
  for (const [group, indices] of groups) {
    const groupKey = GROUP_KEYS.get(group)
    let rowsHtml = ''
    for (let i = 0; i < indices.length; i += 1) {
      const idx = indices[i]
      rowsHtml += pluginRow(plugins[idx], idx, index, shell, labels, i18n)
    }
    groupsHtml += `<section class="plugin-list">
      <h2>${escapeHtml(groupKey ? t(groupKey) : group)}<span>${indices.length}</span></h2>
      <div class="cf-group">${rowsHtml}</div>
    </section>`
  }
  const webview2 = Boolean(shell?.webview2)
  const bodyHtml = `
    <div id="plugin-bridge-note" class="info-banner" role="status">${escapeHtml(t('companion.plugins.bridgeNote', { shell: shell?.name || 'macOS' }))}</div>
    ${catalog.interrupted ? `<div class="warning-banner" role="status">${escapeHtml(t('companion.plugins.interrupted'))}</div>` : ''}
    ${pendingCount ? `<div class="warning-banner" role="status">${escapeHtml(t('companion.plugins.pendingChanges', { count: pendingCount }))}</div>` : ''}
    <div class="plugin-filters">
      <input id="plugin-search" type="search" aria-label="${escapeHtml(t('companion.plugins.searchLabel'))}" placeholder="${escapeHtml(t('companion.plugins.searchPlaceholder'))}">
      <select id="plugin-filter" aria-label="${escapeHtml(t('companion.plugins.filterLabel'))}">
        <option value="">${escapeHtml(t('companion.plugins.filterAll'))}</option>
        <option value="active">${escapeHtml(t('companion.plugins.status.active'))}</option>
        <option value="disabled">${escapeHtml(t('companion.plugins.status.disabled'))}</option>
        <option value="issue">${escapeHtml(t('companion.plugins.filterIssue'))}</option>
        <option value="pending">${escapeHtml(t('companion.plugins.filterPending'))}</option>
      </select>
      <output id="plugin-count" aria-live="polite">${escapeHtml(t('companion.plugins.totalCount', { count: plugins.length }))}</output>
    </div>
    ${groupsHtml}
    <div class="empty-state" id="plugin-empty" hidden>${escapeHtml(t('companion.plugins.empty'))}</div>`

  const inlineScript = `
    const search = document.getElementById('plugin-search')
    const filter = document.getElementById('plugin-filter')
    const countTemplate = ${safeJsonScript(t('companion.plugins.totalCount'))}
    function updateList() {
      const query = search.value.trim().toLowerCase()
      let total = 0
      for (const group of document.querySelectorAll('.plugin-list')) {
        let visible = 0
        for (const row of group.querySelectorAll('.plugin-row')) {
          const matches = filter.value === 'pending' ? row.dataset.pending === 'true'
            : !filter.value || filter.value === row.dataset.status
          row.hidden = !matches || !row.textContent.toLowerCase().includes(query)
          if (!row.hidden) visible++
        }
        group.hidden = !visible
        group.querySelector('h2 span').textContent = String(visible)
        total += visible
      }
      document.getElementById('plugin-count').textContent = countTemplate.replace('{count}', String(total))
      document.getElementById('plugin-empty').hidden = !!total
    }
    search.addEventListener('input', updateList)
    filter.addEventListener('change', updateList)
    if (typeof ${webview2 ? 'window.chrome?.webview' : 'window.webkit?.messageHandlers?.desktopPlugins'}?.postMessage === 'function') {
      document.getElementById('plugin-bridge-note').hidden = true
      const revision = ${safeJsonScript(revision)}
      for (const button of document.querySelectorAll('button[data-plugin]')) {
        button.disabled = false
        button.addEventListener('click', () => {
          const id = button.dataset.plugin
          const enabled = button.dataset.enabled === 'true'
          ${webview2 ? "window.chrome.webview.postMessage({ type: 'plugins.set', id, enabled, revision })" : 'window.webkit.messageHandlers.desktopPlugins.postMessage({ id, enabled, revision })'}
        })
      }
    }
  `
  return renderPageShell({
    activeNav: 'plugins',
    title: t('companion.plugins.title'),
    eyebrow: t('companion.plugins.eyebrow'),
    heading: t('companion.plugins.title'),
    lead: t('companion.plugins.lead'),
    bodyHtml,
    inlineScript,
    extraCss: EXTRA_CSS,
    notice,
    hostContext: hostContext?.catalog === catalog ? hostContext : { ...hostContext, catalog },
  })
}
