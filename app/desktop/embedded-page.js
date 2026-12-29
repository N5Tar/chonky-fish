/**
 * 桌面端嵌入式视图页（/page?view=chat|wallet|settings|sense|diary|social）：
 * - chat 视图使用共享会话模块与独立 companionBundle（单列极简桌面聊天，不加载旧 DSH original.html / runtime.js）。
 * - 其余视图沿用原 DSH 模板与 runtime.js 装配。
 */
import { DESKTOP, ROUTES } from '../../core/contracts/spec.js'
import { activeMenus, hostI18n, hostLocale, isPluginActive, isViewActive } from './nav.js'
import { safeJsonScript } from './pages/page-shell.js'
import { desktopUiHeadTags, renderDesktopDocument, renderDesktopSidebar, renderDesktopToolbar } from './ui/shell.js'

function companionChatPageHtml({ bridge, notice, hostMode, resources, readOnly, voice, models, reportSession, viewTitle }) {
  const { t } = hostI18n(hostMode)
  const resolvedLocale = hostLocale(hostMode)
  const showWallet = isViewActive(hostMode, 'wallet')
  const config = {
    view: 'chat',
    locale: hostMode?.localeState?.().locale || resolvedLocale,
    resolvedLocale,
    readOnly,
    voiceEnabled: voice,
    modelsEnabled: models,
    reportSession,
    sessionId: DESKTOP.sessionId,
    assets: {
      avatar: resources?.assets?.avatar || '',
    },
    routes: {
      chat: DESKTOP.routes.chat,
      chatStream: DESKTOP.routes.chatStream,
      chatSend: DESKTOP.routes.chatSend,
      chatReset: DESKTOP.routes.chatReset,
      chatStop: DESKTOP.routes.chatStop,
      ...(models && { models: ROUTES.models }),
      state: ROUTES.state,
      ...(reportSession && { session: ROUTES.session }),
      config: ROUTES.config,
    },
    limits: {
      maxBodyBytes: DESKTOP.chat.maxBodyBytes,
      maxDraftChars: DESKTOP.work.maxDraftChars,
    },
  }
  const toolbarControls = [
    showWallet
      ? `<button type="button" class="cf-companion-feed-tool" id="feed-button" title="${t('companion.pet.feedTitle')}" aria-label="${t('companion.pet.feedTitle')}"${readOnly ? ' disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h16a8 8 0 0 1-16 0ZM8 8.5c0-1.5 1-2.5 2-2.5m4 2.5c0-1.5 1-2.5 2-2.5"/></svg><span id="top-balance">128</span></button>`
      : '',
    `<button type="button" class="tool-icon" id="restart-button" title="${t('companion.chat.newChat')}" aria-label="${t('companion.chat.newChat')}"${readOnly ? ' disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7M17 4a2 2 0 0 1 3 3l-8 8-4 1 1-4Z"/></svg></button>`,
  ].filter(Boolean).join('')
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
    hostMode,
    rightExtra: toolbarControls,
    bodyHtml,
    tailHtml,
  }).replace('<body class="cf-app-body">', '<body class="cf-app-body cf-companion-body">')
}

export function embeddedPageHtml({ view, stateBridge, notice, hostMode = null, resources, templateHtml }) {
  const chat = view === 'chat' && isViewActive(hostMode, 'chat')
  const readOnly = Boolean(hostMode?.readOnly || stateBridge?.hostMode?.readOnly)
  const voice = chat && isPluginActive(hostMode, 'companion.voice')
  const models = chat && isViewActive(hostMode, 'models')
  const reportSession = !readOnly && isPluginActive(hostMode, 'companion.proactive')
  const routes = {}
  for (const [key, target] of [['events', 'sense'], ['diary', 'diary'], ['social', 'social']]) {
    if (isViewActive(hostMode, target)) routes[key] = stateBridge?.routes?.[key] || ROUTES[key]
  }
  const bridge = stateBridge && isPluginActive(hostMode, 'companion.state')
    ? {
        endpoint: stateBridge.endpoint, paths: stateBridge.paths, routes, hostMode: { readOnly },
        eventsEndpoint: routes.events, sessionEndpoint: reportSession ? stateBridge.sessionEndpoint : undefined,
      }
    : null
  const viewTitle = activeMenus(hostMode).find(item => item[0] === view)?.[1] || ''
  if (chat) {
    return companionChatPageHtml({ bridge, notice, hostMode, resources, readOnly, voice, models, reportSession, viewTitle })
  }
  const controls = new Map([
    ['wallet-button', 'wallet'], ['pet-wallet', 'wallet'], ['feed-button', 'wallet'],
    ['sense-button', 'sense'], ['diary-button', 'diary'], ['social-button', 'social'], ['settings-button', 'settings'],
  ])
  const desktopPolishStyle = `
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
  #cf-content-host > .app {
    flex: 1;
    height: auto !important;
    min-height: 0 !important;
  }
  #cf-content-host.cf-section-view > .app,
  #cf-content-host.cf-section-view > .modal-backdrop {
    display: none !important;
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
  .top-action, .new-chat, .chip, .send-button, .voice-button, .feed-button, .float-wallet,
  .cf-btns button, .cf-item button, .cf-refresh, .cf-ghost, .primary, .cf-diary-date, .cf-social-row button, .reply-audio-button {
    transition: transform 160ms var(--cf-ease-out), background-color 150ms ease, border-color 150ms ease, box-shadow 180ms ease;
  }
  .top-action:active, .new-chat:active, .chip:active, .send-button:active, .voice-button:active,
  .feed-button:active, .float-wallet:active, .cf-btns button:active, .cf-item button:active,
  .cf-refresh:active, .cf-ghost:active, .primary:active, .cf-diary-date:active, .cf-social-row button:active, .reply-audio-button:active {
    transform: scale(0.97);
  }
  .toast { transition: opacity 400ms ease, transform 400ms ease; }
  .modal {
    transform-origin: center;
    animation: modalIn 220ms var(--cf-ease-out) both;
  }
  @keyframes modalIn {
    from { opacity: 0; transform: scale(0.96); }
    to { opacity: 1; transform: scale(1); }
  }
  @media (prefers-reduced-motion: reduce) {
    .modal, #cf-content-host.cf-section-view .cf-page-inner { animation: none; }
    .top-action:active, .new-chat:active, .chip:active, .send-button:active, .voice-button:active,
    .feed-button:active, .float-wallet:active, #cf-content-host.cf-section-view .cf-social-card:active { transform: none !important; }
  }
</style>`
  const boot = `
<script>window.__CHONKYFISH_STATE__ = ${safeJsonScript(bridge)}</script>
<script>var RESOURCES = ${safeJsonScript({ ...resources, routes })}; var ChonkyFishVoiceBundle = window.ChonkyFishVoiceBundle || {}</script>
<script src="${DESKTOP.routes.runtime}"></script>
<script>
${reportSession ? `fetch(${JSON.stringify(ROUTES.session)}, {
  method: 'PUT',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId: ${JSON.stringify(DESKTOP.sessionId)}, panelFocused: false }),
  keepalive: true,
}).catch(function () {})` : ''}
mountChonkyFishPage(document.getElementById('cf-content-host') || document.body, null, { view: '${view}' })
</script>`
  const windowPrefix = `<div class="cf-window">${renderDesktopSidebar({ activeId: view, hostMode })}<div class="cf-main">${renderDesktopToolbar({ activeId: view, title: viewTitle, notice, hostMode })}<div id="cf-content-host">`
  const windowSuffix = `</div></div></div>`
  const confirmMarkup = `<div class="dfy-confirm" id="dfy-confirm" hidden><div class="dfy-confirm-card" role="dialog" aria-modal="true" aria-labelledby="dfy-confirm-text"><p id="dfy-confirm-text"></p><div class="dfy-confirm-actions"><button type="button" class="ghost-btn" id="dfy-confirm-cancel">取消</button><button type="button" class="primary" id="dfy-confirm-ok">确定</button></div></div></div>`
  // 共享模板中的按钮会直接打开弹窗，需与桌面导航一起裁剪。保留面板供共享脚本初始化。
  return templateHtml
    .replace(/<button\b[^>]*\bid="([^"]+)"[^>]*>[\s\S]*?<\/button>/g, (html, id) => {
      if (id === 'voice-button') return ''
      return controls.has(id) && !isViewActive(hostMode, controls.get(id)) ? '' : html
    })
    .replace(/id="(wallet|settings|sense|diary|social)-panel"/g, (html, id) =>
      isViewActive(hostMode, id) ? html : html + ' inert')
    .replace('</head>', desktopUiHeadTags() + '\n' + desktopPolishStyle + '</head>')
    .replace('<body>', '<body>' + windowPrefix)
    .replace('</body>', windowSuffix + confirmMarkup + boot + '</body>')
}
