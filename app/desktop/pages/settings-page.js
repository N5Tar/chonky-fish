/**
 * 旧桌面设置页（/desktop/settings）薄兼容入口：自动打开统一设置对应分区并提供重开按钮。
 */
import { hostI18n, isPluginActive } from '../nav.js'
import { renderDesktopDocument } from '../ui/shell.js'
import { escapeHtml, safeJsonScript } from './page-shell.js'

const FEATURE_PLUGINS = ['proactive', 'diary', 'skills', 'perception', 'memory']

const SECTION_ALIASES = {
  general: 'general',
  language: 'general',
  locale: 'general',
  'desktop-locale-card': 'general',
  'desktop-locale-select': 'general',
  'desktop-sleep-card': 'general',
  'desktop-sleep-switch': 'general',
  'keep-awake': 'general',
  sleep: 'general',
  storage: 'storage',
  disk: 'storage',
  'desktop-storage-section': 'storage',
  'desktop-storage-refresh': 'storage',
  'desktop-storage-clean': 'storage',
  companionfeatures: 'companionFeatures',
  features: 'companionFeatures',
  switches: 'companionFeatures',
  'config-switches': 'companionFeatures',
  config: 'companionFeatures',
  companionvoice: 'companionVoice',
  voice: 'companionVoice',
  'tab-btn-voice': 'companionVoice',
  'panel-voice': 'companionVoice',
  companiontransfer: 'companionTransfer',
  transfer: 'companionTransfer',
  migration: 'companionTransfer',
  'tab-btn-transfer': 'companionTransfer',
  'panel-transfer': 'companionTransfer',
}

export function settingsPageHtml({ notice, hostContext }) {
  const { t } = hostI18n(hostContext)
  const active = id => isPluginActive(hostContext, id)
  const labels = {
    general: t('settings.section.general'),
    ...(active('desktop.preferences') ? { storage: t('settings.section.storage') } : {}),
    ...(FEATURE_PLUGINS.some(key => active('companion.' + key)) ? { companionFeatures: t('settings.section.companionFeatures') } : {}),
    ...(active('companion.voice') ? { companionVoice: t('settings.section.companionVoice') } : {}),
    ...(active('desktop.migration') ? { companionTransfer: t('settings.section.companionTransfer') } : {}),
  }
  const title = t('companion.settings.title')
  const lead = t('companion.settings.lead')
  const bodyHtml = `<main class="cf-page" style="margin:auto;max-width:560px;display:grid;gap:12px;justify-items:center;text-align:center">
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(lead)}</p>
  <button type="button" class="cf-btn is-secondary" id="open-settings-compat" data-open-settings="general">${escapeHtml(title)} → ${escapeHtml(labels.general)}</button>
</main>`
  const tailHtml = `<script>
(function () {
  var ALIASES = ${safeJsonScript(SECTION_ALIASES)}
  var LABELS = ${safeJsonScript(labels)}
  var TITLE = ${safeJsonScript(title)}
  var btn = document.getElementById('open-settings-compat')
  if (!btn) return
  var hasOwn = Object.prototype.hasOwnProperty
  function resolveSection() {
    var raw = ''
    try {
      var params = typeof URLSearchParams === 'function' ? new URLSearchParams(location.search || '') : null
      raw = (params && (params.get('section') || params.get('tab'))) || String(location.hash || '').replace(/^#/, '')
    } catch (_) { raw = '' }
    var key = String(raw || '').trim().toLowerCase()
    var target = hasOwn.call(ALIASES, key) ? ALIASES[key] : ''
    return target && hasOwn.call(LABELS, target) ? target : 'general'
  }
  function apply(openNow) {
    var section = resolveSection()
    btn.setAttribute('data-open-settings', section)
    btn.textContent = TITLE + ' → ' + LABELS[section]
    if (openNow && typeof btn.click === 'function') btn.click()
  }
  apply(false)
  if (typeof window === 'object' && typeof window.addEventListener === 'function') {
    window.addEventListener('hashchange', function () { apply(true) })
  }
})()
</script>`

  return renderDesktopDocument({
    activeId: 'preferences',
    title,
    notice,
    hostContext,
    bodyHtml,
    tailHtml,
  })
}
