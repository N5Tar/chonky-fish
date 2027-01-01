/** 聊天页由 companionBundle 驱动，其余独立页使用桌面 sections 脚本。 */
import { readFileSync } from 'node:fs'
import { DEFAULT_PANEL_PROMPT, DESKTOP, PERSONAL_PROFILE_OVERVIEW_FILE, ROUTES, STORAGE_KEYS } from '../../core/contracts/spec.ts'
import { activeMenus, hostI18n, hostLocale, isPluginActive, isViewActive, type PageHostContext } from './nav.ts'
import { escapeHtml, safeJsonScript } from './pages/page-shell.ts'
import { readCompanionStyles } from './pages/ui-assets.ts'
import { desktopUiHeadTags, renderDesktopDocument, renderDesktopWindow } from './pages/ui-shell.ts'
import { sectionHtml, sectionMessages, type DesktopSectionView } from './ui/sections/page.ts'

export interface EmbeddedStateBridge {
  readonly endpoint?: string
  readonly sessionEndpoint?: string
  readonly routes?: Readonly<Record<string, string | undefined>>
  readonly paths?: { readonly personalProfile?: string }
}

export interface EmbeddedPageOptions {
  view: string
  stateBridge?: EmbeddedStateBridge | null
  notice?: string
  hostContext?: PageHostContext | null
  avatarSrc?: string
  ownerAvatarSrc?: string | null
}

interface CompanionChatPageOptions {
  bridge: { endpoint?: string; sessionEndpoint?: string } | null
  notice?: string
  hostContext?: PageHostContext | null
  avatarSrc?: string
  ownerAvatarSrc?: string | null
  voice: boolean
  models: boolean
  preferences: boolean
  reportSession: boolean
  viewTitle: string
}

const SECTION_VIEWS = new Set<string>(['wallet', 'settings', 'diary', 'social'])
const SECTION_STYLE_URL = new URL('./ui/sections/sections.css', import.meta.url)
let cachedSectionStyle: string | null = null

function readSectionStyle(): string {
  if (cachedSectionStyle === null) cachedSectionStyle = readFileSync(SECTION_STYLE_URL, 'utf8')
  return cachedSectionStyle
}

function isSectionView(view: string): view is DesktopSectionView {
  return SECTION_VIEWS.has(view)
}

const DESKTOP_POLISH_STYLE = `
<style id="desktop-shell-style">
  body {
    margin: 0;
    height: 100dvh;
    overflow: hidden;
    background: var(--cf-bg-canvas);
    -webkit-font-smoothing: antialiased;
  }
  .cf-window, .cf-main {
    height: 100dvh;
    min-height: 0;
    overflow: hidden;
  }
  #cf-content-host {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  @keyframes riseIn {
    from { opacity: 0; transform: translateY(7px); }
    to { opacity: 1; transform: translateY(0); }
  }
  #cf-content-host.cf-section-view .cf-page {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
    padding: 28px 32px 56px;
    background:
      radial-gradient(60% 42% at 88% 0%, rgba(186, 224, 255, 0.34) 0%, rgba(224, 241, 255, 0.14) 44%, transparent 74%),
      linear-gradient(180deg, #fbfdff 0%, #f3f7fc 100%);
  }
  #cf-content-host.cf-section-view .cf-page-inner {
    width: min(840px, 100%);
    margin: 0 auto;
    animation: riseIn 240ms var(--cf-ease-out) both;
  }
  #cf-content-host.cf-section-view .cf-page-head {
    display: flex;
    align-items: center;
    gap: 14px;
    margin: 0 0 20px;
  }
  #cf-content-host.cf-section-view .cf-page-icon {
    flex: none;
    width: 44px;
    height: 44px;
    border-radius: 13px;
    display: grid;
    place-items: center;
    background: linear-gradient(150deg, #ebf5ff, #d6e9ff);
    box-shadow: inset 0 0 0 1px rgba(44, 109, 178, 0.12), 0 6px 16px -6px rgba(44, 109, 178, 0.22);
    font-size: 20px;
  }
  #cf-content-host.cf-section-view .cf-page-title {
    margin: 0;
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.2;
    color: var(--cf-ink);
  }
  #cf-content-host.cf-section-view .cf-page-sub {
    margin: 4px 0 0;
    font-size: 13px;
    line-height: 1.55;
    color: var(--cf-ink-secondary);
  }
  #cf-content-host.cf-section-view .cf-page-body {
    background: var(--cf-surface);
    border-radius: 20px;
    padding: 24px 26px 28px;
    box-shadow: var(--cf-specular), var(--cf-shadow-card);
  }
  #cf-content-host.cf-section-view .cf-field input,
  #cf-content-host.cf-section-view .cf-field textarea,
  #cf-content-host.cf-section-view .cf-inline input,
  #cf-content-host.cf-section-view .cf-social-form select {
    border: 1px solid var(--cf-ring-strong);
    border-radius: 10px;
    background: #ffffff;
    transition: border-color 150ms ease, box-shadow 150ms ease;
  }
  #cf-content-host.cf-section-view .cf-field input:focus,
  #cf-content-host.cf-section-view .cf-field textarea:focus,
  #cf-content-host.cf-section-view .cf-inline input:focus,
  #cf-content-host.cf-section-view .cf-social-form select:focus {
    border-color: var(--cf-accent);
    box-shadow: 0 0 0 3px var(--cf-focus-ring);
  }
  #cf-content-host.cf-section-view .cf-social-card {
    border: 0;
    box-shadow: var(--cf-shadow-card);
    transition: transform 160ms var(--cf-ease-out), box-shadow 180ms ease, background-color 150ms ease;
  }
  #cf-content-host.cf-section-view .cf-social-card:active { transform: scale(0.985); }
  @media (hover: hover) and (pointer: fine) {
    #cf-content-host.cf-section-view .cf-social-card:hover {
      transform: translateY(-2px);
      background: #f8fbff;
      box-shadow: var(--cf-shadow-card-hover);
    }
  }
  @media (max-width: 640px) {
    #cf-content-host.cf-section-view .cf-page { padding: 18px 14px 36px; }
    #cf-content-host.cf-section-view .cf-page-body { padding: 18px 16px 22px; border-radius: 16px; }
  }
  .cf-btns button, .cf-item button, .cf-refresh, .cf-ghost, .primary, .cf-diary-date, .cf-social-row button {
    transition: transform 160ms var(--cf-ease-out), background-color 150ms ease, border-color 150ms ease, box-shadow 180ms ease;
  }
  .cf-btns button:active, .cf-item button:active, .cf-refresh:active, .cf-ghost:active,
  .primary:active, .cf-diary-date:active, .cf-social-row button:active {
    transform: scale(0.97);
  }
  .toast { transition: opacity 400ms ease, transform 400ms ease; }
  @media (prefers-reduced-motion: reduce) {
    #cf-content-host.cf-section-view .cf-page-inner { animation: none; }
    #cf-content-host.cf-section-view .cf-social-card:active { transform: none !important; }
  }
</style>`

const SESSION_REPORT_SCRIPT = `fetch(${JSON.stringify(ROUTES.session)}, {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId: ${JSON.stringify(DESKTOP.sessionId)}, panelFocused: false }),
  keepalive: true,
}).catch(function () {})`

const SECTION_HEAD_SUFFIX = `</style>\n${desktopUiHeadTags()}\n${DESKTOP_POLISH_STYLE}\n</head>\n<body>\n`
const RUNTIME_SCRIPT_TAG = `\n<script src="${DESKTOP.routes.runtime}"></script>\n<script>\n`

function sectionFallbackRoute(view: DesktopSectionView): string {
  switch (view) {
    case 'wallet': return ROUTES.state
    case 'settings': return ROUTES.state
    case 'diary': return ROUTES.diary
    case 'social': return ROUTES.social
  }
}

function companionChatPageHtml({ bridge, notice, hostContext, avatarSrc, ownerAvatarSrc, voice, models, preferences, reportSession, viewTitle }: CompanionChatPageOptions): string {
  const { t } = hostI18n(hostContext)
  const resolvedLocale = hostLocale(hostContext)
  const showWallet = isViewActive(hostContext, 'wallet')
  const config = {
    view: 'chat',
    locale: hostContext?.localeState?.().locale || resolvedLocale,
    resolvedLocale,
    voiceEnabled: voice,
    modelsEnabled: models,
    reportSession,
    sessionId: DESKTOP.sessionId,
    assets: {
      avatar: avatarSrc || '',
      ...(ownerAvatarSrc !== undefined ? { ownerAvatar: ownerAvatarSrc } : {}),
    },
    routes: {
      chat: DESKTOP.routes.chat,
      chatStream: DESKTOP.routes.chatStream,
      chatSend: DESKTOP.routes.chatSend,
      chatReset: DESKTOP.routes.chatReset,
      chatStop: DESKTOP.routes.chatStop,
      ...(models && { models: ROUTES.models }),
      ...(preferences && { preferences: DESKTOP.routes.preferences }),
      state: ROUTES.state,
      ...(reportSession && { session: ROUTES.session }),
      config: ROUTES.config,
    },
    limits: {
      maxBodyBytes: DESKTOP.chat.maxBodyBytes,
      maxDraftChars: DESKTOP.work.maxDraftChars,
    },
  }
  const feedTitle = t('companion.pet.feedTitle')
  const newChatTitle = t('companion.chat.newChat')
  const toolbarControls =
    (showWallet
      ? `<button type="button" class="cf-companion-feed-tool" id="feed-button" title="${feedTitle}" aria-label="${feedTitle}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h16a8 8 0 0 1-16 0ZM8 8.5c0-1.5 1-2.5 2-2.5m4 2.5c0-1.5 1-2.5 2-2.5"/></svg><span id="top-balance">128</span></button>`
      : '') +
    `<button type="button" class="tool-icon" id="restart-button" title="${newChatTitle}" aria-label="${newChatTitle}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7M17 4a2 2 0 0 1 3 3l-8 8-4 1 1-4Z"/></svg></button>`
  const chips = [
    t('companion.chip.howAreYou'),
    t('companion.chip.whatToEat'),
    t('companion.chip.walletEnough'),
    t('companion.chip.keepCompany'),
  ].map(label => `<button class="cf-companion-chip" type="button" data-suggest="${label}">${label}</button>`).join('')
  const bodyHtml = `<main class="cf-companion-root" aria-label="${t('companion.chat.areaLabel')}">
  <div class="cf-companion-feed" id="feed" tabindex="0" aria-label="${t('companion.chat.historyLabel')}">
    <div class="cf-conv-column cf-companion-empty" id="cf-conv-empty">
      <strong id="cf-companion-empty-title">${t('companion.chat.emptyTitle', { name: t('companion.defaultName') })}</strong>
      <p>${t('companion.chat.emptyHint')}</p>
      <div class="cf-companion-chips">${chips}</div>
    </div>
    <div id="messages" class="cf-conv-column cf-conv-messages cf-companion-messages" role="log" aria-live="polite" hidden></div>
  </div>
  <div class="cf-conv-column cf-companion-composer-wrap">
    <button class="cf-btn is-ghost is-sm cf-companion-latest" id="latest" type="button" hidden>${t('empty.backToBottom')}</button>
    <div id="cf-companion-composer-mount"></div>
    <div class="cf-companion-foot" id="chat-foot" hidden></div>
  </div>
</main>`
  const tailHtml = `<div class="dfy-confirm" id="dfy-confirm" hidden>
  <div class="dfy-confirm-card" role="dialog" aria-modal="true" aria-labelledby="dfy-confirm-text">
    <p id="dfy-confirm-text"></p>
    <div class="dfy-confirm-actions">
      <button type="button" id="dfy-confirm-cancel">${t('companion.confirm.cancel')}</button>
      <button type="button" id="dfy-confirm-ok">${t('companion.confirm.ok')}</button>
    </div>
  </div>
</div>
<div class="cf-companion-toast" id="toast" role="status"></div>
<script>window.__CHONKYFISH_STATE__ = ${safeJsonScript(bridge)}; window.__CHONKYFISH_COMPANION__ = ${safeJsonScript(config)}</script>
${voice ? `<script src="${DESKTOP.routes.voiceBundle}"></script>` : ''}
<script src="${DESKTOP.routes.companionBundle}"></script>`
  return renderDesktopDocument({
    activeId: 'chat',
    title: viewTitle,
    notice,
    hostContext,
    rightExtra: toolbarControls,
    headExtra: `<style id="cf-companion-style">${readCompanionStyles()}</style>`,
    bodyClass: 'cf-companion-body',
    bodyHtml,
    tailHtml,
  })
}

export function embeddedPageHtml({ view, stateBridge, notice, hostContext = null, avatarSrc, ownerAvatarSrc }: EmbeddedPageOptions): string {
  if (!isViewActive(hostContext, view)) throw new Error('Inactive desktop view')
  const reportSession = isPluginActive(hostContext, 'companion.proactive')
  const hasState = Boolean(stateBridge && isPluginActive(hostContext, 'companion.state'))
  const viewTitle = activeMenus(hostContext).find(item => item[0] === view)?.[1] || ''
  if (view === 'chat') {
    const voice = isPluginActive(hostContext, 'companion.voice')
    const models = isViewActive(hostContext, 'models')
    const preferences = isPluginActive(hostContext, 'desktop.preferences')
    const bridge = hasState && stateBridge ? {
      endpoint: stateBridge.endpoint,
      sessionEndpoint: reportSession ? stateBridge.sessionEndpoint : undefined,
    } : null
    return companionChatPageHtml({ bridge, notice, hostContext, avatarSrc, ownerAvatarSrc, voice, models, preferences, reportSession, viewTitle })
  }
  if (!isSectionView(view)) throw new Error(`Unsupported embedded desktop view: ${view}`)

  const i18n = hostI18n(hostContext)
  const resolvedLocale = hostLocale(hostContext)
  const config: {
    view: DesktopSectionView
    locale: string
    messages: Readonly<Record<string, string>>
    endpoint?: string
    panelStateKey?: string
    defaultPanelPrompt?: string
    profileDirectory?: string
    profileOverviewFile?: string
  } = {
    view,
    locale: i18n.locale,
    messages: sectionMessages(view, i18n.locale),
  }
  if (view === 'wallet' || view === 'settings') {
    config.endpoint = hasState && stateBridge ? stateBridge.endpoint : undefined
    config.panelStateKey = STORAGE_KEYS.panelState
    config.defaultPanelPrompt = DEFAULT_PANEL_PROMPT
    config.profileDirectory = hasState && stateBridge ? stateBridge.paths?.personalProfile : undefined
    config.profileOverviewFile = PERSONAL_PROFILE_OVERVIEW_FILE
  } else if (hasState && stateBridge) {
    const routed = stateBridge.routes && Object.hasOwn(stateBridge.routes, view) ? stateBridge.routes[view] : undefined
    config.endpoint = routed || sectionFallbackRoute(view)
  }
  const pageTitle = viewTitle ? i18n.t('companion.pageTitle', { title: viewTitle }) : i18n.t('companion.appName')
  const boot = `${RUNTIME_SCRIPT_TAG}${reportSession ? SESSION_REPORT_SCRIPT : ''}\nmountDesktopSection(document.getElementById('cf-content-host'), ${safeJsonScript(config)})\n</script>`
  const bodyHtml = sectionHtml(view, i18n.locale)
  return `<!doctype html>\n<html lang="${escapeHtml(resolvedLocale)}">\n<head>\n<meta charset="utf-8"/>\n<title>${escapeHtml(pageTitle)}</title>\n<style>${readSectionStyle()}${SECTION_HEAD_SUFFIX}${renderDesktopWindow({ activeId: view, title: viewTitle, notice, hostContext, bodyHtml })}\n${boot}\n</body>\n</html>`
}
