// 每次只渲染当前已启用的桌面页面。
import { createI18n, dictionaries, resolveLocale } from '../../../shared/i18n/index.ts'

export type DesktopSectionView = 'wallet' | 'settings' | 'diary' | 'social'

const SECTION_VIEW_SET = new Set<string>(['wallet', 'settings', 'diary', 'social'])

const SECTION_ICONS: Readonly<Record<DesktopSectionView, string>> = {
  wallet: '🐚',
  settings: '💙',
  diary: '📔',
  social: '💬',
}

const SECTION_EXTRA_KEYS: Readonly<Record<DesktopSectionView, readonly string[]>> = {
  wallet: ['companion.pet.shellUnit'],
  settings: [
    'companion.section.wallet.initialTitle',
    'companion.section.wallet.initialDate',
  ],
  diary: ['companion.menu.diary.title'],
  social: [
    'composer.listSeparator',
    'models.save',
    'scheduledTasks.actionEdit',
    'spellbook.insp.saving',
    'companion.plugins.depsNone',
    'companion.chat.unknownError',
  ],
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function splitPlaceholder(template: string, token: string, slotHtml: string): string {
  const idx = template.indexOf(token)
  if (idx === -1) return escapeHtml(template)
  return `${escapeHtml(template.slice(0, idx))}${slotHtml}${escapeHtml(template.slice(idx + token.length))}`
}

function assertSectionView(view: string): asserts view is DesktopSectionView {
  if (!SECTION_VIEW_SET.has(view)) throw new Error('Unknown desktop section')
}

function renderSectionBody(view: DesktopSectionView, t: (key: string) => string): { title: string; subtitle: string; html: string } {
  const e = (key: string): string => escapeHtml(t(key))
  if (view === 'wallet') {
    const unit = e('companion.pet.shellUnit')
    const rice = t('companion.pet.riceItem')
    const milkTea = t('companion.section.wallet.item.milkTea')
    const ribbon = t('companion.section.wallet.item.ribbon')
    const buy = e('companion.section.wallet.buy')
    return {
      title: e('companion.section.wallet.title'),
      subtitle: e('companion.section.wallet.subtitle'),
      html: `
      <div class="cf-balance"><span>${e('companion.section.wallet.currentBalance')}</span><b id="wallet-big">128 <i>${unit}</i></b></div>
      <div class="cf-row"><span>${e('companion.section.wallet.giveAllowance')}</span><div class="cf-btns"><button type="button" data-add="10">+10</button><button type="button" data-add="30">+30</button><button type="button" data-add="50">+50</button></div></div>
      <div class="cf-inline"><input id="custom-money" type="number" min="1" max="10000" placeholder="${e('companion.section.wallet.customPlaceholder')}"/><button class="primary" id="custom-add" type="button">${e('companion.section.wallet.customSend')}</button></div>
      <div class="cf-row"><span>${e('companion.section.wallet.shopTitle')}</span></div>
      <div class="cf-items">
        <div class="cf-item"><span>🍚 ${escapeHtml(rice)} · 12 ${unit}</span><button type="button" data-spend="12" data-item="${escapeHtml(rice)}">${buy}</button></div>
        <div class="cf-item"><span>🧋 ${escapeHtml(milkTea)} · 25 ${unit}</span><button type="button" data-spend="25" data-item="${escapeHtml(milkTea)}">${buy}</button></div>
        <div class="cf-item"><span>🎀 ${escapeHtml(ribbon)} · 40 ${unit}</span><button type="button" data-spend="40" data-item="${escapeHtml(ribbon)}">${buy}</button></div>
      </div>
      <div class="cf-ledger-head"><span>${e('companion.section.wallet.ledgerTitle')}</span><button type="button" id="clear-ledger">${e('companion.section.wallet.clearLedger')}</button></div>
      <div class="cf-ledger" id="ledger-list"></div>
      <div class="cf-note">${e('companion.section.wallet.note')}</div>`,
    }
  }
  if (view === 'settings') {
    return {
      title: e('companion.menu.settings.title'),
      subtitle: e('companion.section.settings.subtitle'),
      html: `
      <div class="cf-field"><label for="fish-name">${e('companion.section.settings.nameLabel')}</label><input id="fish-name" maxlength="18" value="大肥鱼" placeholder="${e('companion.section.settings.namePlaceholder')}"/></div>
      <div class="cf-field"><label for="fish-prompt">${e('companion.section.settings.promptLabel')}</label><textarea id="fish-prompt" rows="6" placeholder="${e('companion.section.settings.promptPlaceholder')}"></textarea><small>${e('companion.section.settings.promptHint')}</small></div>
      <div class="cf-field"><label for="fish-profile-directory">${e('companion.section.settings.profileDirLabel')}</label><input id="fish-profile-directory" maxlength="4096" placeholder="${e('companion.section.settings.profileDirPlaceholder')}" spellcheck="false" autocomplete="off"/><small id="fish-profile-directory-default">${e('companion.section.settings.profileDirDefaultTemplate')}</small></div>
      <div class="cf-field"><span>${e('companion.section.settings.overviewLabel')}</span><small>${splitPlaceholder(t('companion.section.settings.overviewDesc'), '{file}', '<code id="fish-profile-overview-file"></code>')}</small></div>
      <div class="cf-note">${e('companion.section.settings.note')}</div>
      <div class="cf-actions"><button class="cf-ghost" type="button" id="reset-persona">${e('companion.settings.ownerAvatar.reset')}</button><button class="primary" type="button" id="save-persona">${e('models.save')}</button></div>`,
    }
  }
  if (view === 'diary') {
    return {
      title: e('companion.section.diary.title'),
      subtitle: e('companion.section.diary.subtitle'),
      html: `
      <div class="cf-diary-head"><span>${splitPlaceholder(t('companion.section.diary.countLabel'), '{count}', '<b id="diary-count">0</b>')}</span><button class="cf-refresh" id="diary-refresh" type="button">${e('companion.settings.refresh')}</button></div>
      <div class="cf-diary-dates" id="diary-dates"></div>
      <h3 class="cf-diary-title" id="diary-title">${e('companion.section.diary.initialTitle')}</h3>
      <div class="cf-diary-body" id="diary-body">${e('companion.section.diary.initialBody')}</div>
      <div class="cf-note">${e('companion.section.diary.note')}</div>`,
    }
  }
  return {
    title: e('companion.section.social.title'),
    subtitle: e('companion.section.social.subtitle'),
    html: `
      <div class="cf-social-head"><span id="social-summary">${e('companion.section.social.summaryLoading')}</span><button class="cf-refresh" id="social-refresh" type="button">${e('companion.settings.refresh')}</button></div>
      <div id="social-catalog" class="cf-social-catalog" aria-label="${e('companion.section.social.catalogAria')}"></div>
      <div id="social-detail" hidden>
        <button class="cf-refresh" id="social-back" type="button">${e('companion.section.social.backToCatalog')}</button>
        <div class="cf-social-detail-head"><div><h2 id="social-detail-title" tabindex="-1">${e('companion.section.social.detailTitlePlaceholder')}</h2><p id="social-detail-description"></p></div><button class="cf-refresh" id="social-new" type="button">${e('companion.section.social.newConnection')}</button></div>
        <div class="cf-social-status" id="social-status"></div>
        <div class="cf-social-block">
          <div class="cf-social-title"><span>${e('companion.section.social.configuredConnections')}</span></div>
          <div class="cf-social-list" id="social-list"></div>
        </div>
        <div class="cf-social-block">
          <div class="cf-social-title"><span>${e('companion.section.social.pendingConversations')}</span><b id="social-unread-count">0</b></div>
          <div class="cf-social-list" id="social-notices"></div>
        </div>
        <div class="cf-note">${e('companion.section.social.detailNote')}</div>
      </div>
      <form class="cf-social-form" id="social-form" autocomplete="off" hidden>
        <button class="cf-refresh" id="social-cancel" type="button">${e('companion.section.social.backToDetail')}</button>
        <div class="cf-social-title"><span id="social-form-title">${e('companion.section.social.newConnection')}</span></div>
        <div class="cf-social-grid">
          <div class="cf-field"><label for="social-id">${e('companion.section.social.fieldId')}</label><input id="social-id" maxlength="80" placeholder="discord-main"/></div>
          <div class="cf-field"><label for="social-platform">${e('companion.section.social.fieldPlatform')}</label><select id="social-platform"><option value="dingtalk">${e('companion.section.social.platform.dingtalk')}</option><option value="discord">Discord</option></select></div>
        </div>
        <div class="cf-social-grid">
          <div class="cf-field"><label for="social-provider">${e('companion.section.social.fieldProvider')}</label><select id="social-provider"><option value="onebots-discord">${e('companion.section.social.provider.onebotsDiscord')}</option><option value="dingtalk-stream">${e('companion.section.social.provider.dingtalkStream')}</option></select></div>
          <div class="cf-field" id="social-onebot-token-field"><label for="social-token-env">${e('companion.section.social.fieldTokenEnv')}</label><input id="social-token-env" maxlength="128" placeholder="DISCORD_ONEBOT_TOKEN"/></div>
        </div>
        <div class="cf-field" id="social-onebot-endpoint-field"><label for="social-endpoint">${e('companion.section.social.fieldEndpoint')}</label><input id="social-endpoint" maxlength="2048" placeholder="ws://127.0.0.1:3001/"/></div>
        <div id="social-dingtalk-fields" hidden>
          <div class="cf-field"><label for="social-client-id">${e('companion.section.social.fieldClientId')}</label><input id="social-client-id" maxlength="256" placeholder="${e('companion.section.social.clientIdPlaceholder')}" disabled/></div>
          <div class="cf-field"><label for="social-client-secret">${e('companion.section.social.fieldClientSecret')}</label><input id="social-client-secret" type="password" maxlength="8192" autocomplete="new-password" placeholder="${e('companion.section.social.clientSecretPlaceholder')}" disabled/></div>
          <div class="cf-field"><label for="social-robot-code">${e('companion.section.social.fieldRobotCode')}</label><input id="social-robot-code" maxlength="256" placeholder="${e('companion.section.social.robotCodePlaceholder')}" required disabled/></div>
          <div class="cf-note">${e('companion.section.social.dingtalkNote')}</div>
        </div>
        <div class="cf-actions"><button class="cf-ghost" type="button" id="social-delete">${e('companion.section.social.deleteItem')}</button><button class="primary" type="button" id="social-save">${e('models.save')}</button></div>
        <div class="cf-note">${e('companion.section.social.formNote')}</div>
        <div id="social-form-error" class="cf-social-error" role="alert" hidden></div>
      </form>`,
  }
}

const sectionCache = new Map<string, string>()
const sectionMessagesCache = new Map<string, Readonly<Record<string, string>>>()

export function sectionMessages(view: string, locale: unknown = 'zh-CN'): Readonly<Record<string, string>> {
  assertSectionView(view)
  const active = resolveLocale(locale, 'zh-CN')
  const cacheKey = `${active}\0${view}`
  const cached = sectionMessagesCache.get(cacheKey)
  if (cached) return cached
  const { t } = createI18n(active)
  const prefix = `companion.section.${view}.`
  const dict: Record<string, string> = {}
  for (const key of Object.keys(dictionaries[active])) {
    if (key.startsWith(prefix)) dict[key] = t(key)
  }
  for (const key of SECTION_EXTRA_KEYS[view]) {
    dict[key] = t(key)
  }
  const frozen = Object.freeze(dict)
  sectionMessagesCache.set(cacheKey, frozen)
  return frozen
}

export function sectionHtml(view: string, locale: unknown = 'zh-CN'): string {
  assertSectionView(view)
  const active = resolveLocale(locale, 'zh-CN')
  const cacheKey = `${active}\0${view}`
  const cached = sectionCache.get(cacheKey)
  if (cached !== undefined) return cached
  const { t } = createI18n(active)
  const { title, subtitle, html } = renderSectionBody(view, t)
  const rendered = `<div id="cf-content-host" class="cf-section-view">
  <div class="cf-page"><div class="cf-page-inner">
    <header class="cf-page-head">
      <div class="cf-page-icon" aria-hidden="true">${SECTION_ICONS[view]}</div>
      <div><h1 class="cf-page-title">${title}</h1><p class="cf-page-sub">${subtitle}</p></div>
    </header>
    <main class="cf-page-body"><div class="cf-section" id="${view}-panel">${html}
    </div></main>
  </div></div>
  <div class="toast" id="toast" role="status"></div>
  <div class="dfy-confirm" id="dfy-confirm" hidden>
    <div class="dfy-confirm-card" role="dialog" aria-modal="true" aria-labelledby="dfy-confirm-text">
      <p id="dfy-confirm-text"></p>
      <div class="dfy-confirm-actions">
        <button type="button" class="ghost-btn" id="dfy-confirm-cancel">${escapeHtml(t('companion.confirm.cancel'))}</button>
        <button type="button" class="primary" id="dfy-confirm-ok">${escapeHtml(t('companion.confirm.ok'))}</button>
      </div>
    </div>
  </div>
</div>`
  sectionCache.set(cacheKey, rendered)
  return rendered
}
