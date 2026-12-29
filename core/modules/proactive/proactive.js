/**
 * 大肥鱼主动消息 · 服务编排（Host 侧）。
 * 桌面宿主登记当前陪伴会话并注入投递能力。无有效绑定时拒绝投递。
 */
import { defaultNarration } from './narration.js'
import { shiftPastQuietHours } from './algorithms/active-window.js'

export function clampToActiveWindow(dueAt, { quietStart = '23:30', quietEnd = '08:30' } = {}) {
  return shiftPastQuietHours(dueAt, { quietStart, quietEnd })
}

/**
 * @param {{
 *   resources: { paths: object, spec: object, getConfig: () => object },
 *   store: object,
 *   deliverer: { deliver: (sessionId: string, text: string) => Promise<object> },
 *   logger?: { warn?: Function, info?: Function },
 *   now?: () => number,
 * }} options
 */
export function createProactiveService({ resources, deliverer, logger, store, now = Date.now }) {
  if (!deliverer || typeof deliverer.deliver !== 'function') {
    throw new TypeError('createProactiveService requires a deliverer')
  }

  function note(message) {
    try {
      if (logger && typeof logger.info === 'function') logger.info('[chonkyfish/proactive] ' + message)
    } catch (ignored) {
      /* logging is best effort */
    }
  }

  /**
   * 面板上报「我现在显示的是这条鱼鱼会话」。Host 只认一条 active session，
   * 主动消息永远投这里——这是「不生成新会话、只出现在面板对话里」的关键。
   * @param {string} sessionId
   * @param {{ panelFocused?: boolean }} [options]
   * @returns {{ ok: boolean, sessionId?: string, unreadCount?: number, panelFocused?: boolean, error?: string }}
   */
  function registerActiveSession(sessionId, { panelFocused } = {}) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      return { ok: false, error: 'invalid-session-id' }
    }
    const id = sessionId.trim()
    store.setActiveSession(id)
    if (panelFocused === true) {
      store.setPanelFocused(true)
      store.clearUnread()
      note('面板当前会话（主聊天选中）：' + id)
    } else if (panelFocused === false) {
      store.setPanelFocused(false)
      note('面板当前会话（离开主聊天）：' + id)
    } else {
      note('面板当前会话：' + id)
    }
    return {
      ok: true,
      sessionId: id,
      unreadCount: store.unreadCount(),
      panelFocused: store.panelFocused(),
    }
  }

  /** 清零未读并视为进入主聊天（clear 路由兜底）。 */
  function clearUnread() {
    store.setPanelFocused(true)
    store.clearUnread()
    return { ok: true, unreadCount: 0, panelFocused: true }
  }

  /**
   * 让鱼鱼主动说一句话。
   *
   * 目标会话优先级：显式 sessionId > 面板上报的 activeSessionId。
   * 没有面板会话就直接拒绝，绝不猜一条别的会话投过去。
   * 开关来自资源管理模块的 config.proactive.enabled。
   *
   * @param {{
   *   sessionId?: string|null,
   *   narration?: string|null,
   *   kind?: string,
   * }} [options]
   * @returns {Promise<{ ok: boolean, messageId?: string, sessionId?: string, error?: string }>}
   */
  async function send({ sessionId = null, narration = null, kind = 'manual' } = {}) {
    if (!resources.getConfig().proactive.enabled) {
      return { ok: false, error: 'proactive-disabled' }
    }
    const explicit = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : null
    const target = explicit || store.activeSessionId()
    if (!target) return { ok: false, error: 'no-panel-session' }

    const text = typeof narration === 'string' && narration.trim() !== ''
      ? narration.trim()
      : defaultNarration({ now: now() })

    const result = await deliverer.deliver(target, text)
    if (!result.ok) {
      note('主动消息未投递（' + result.error + '）：' + target)
      return result
    }
    store.noteSend({
      at: now(),
      kind: typeof kind === 'string' && kind.trim() !== '' ? kind.trim() : 'manual',
      sessionId: result.sessionId,
      messageId: result.messageId,
    })
    if (!store.panelFocused()) store.bumpUnread()
    note('主动消息已投递：' + result.sessionId)
    return { ...result, unreadCount: store.unreadCount(), panelFocused: store.panelFocused() }
  }

  function inspect() {
    return {
      home: resources.home,
      paths: resources.paths,
      config: resources.getConfig(),
      activeSessionId: store.activeSessionId(),
      lastSentAt: store.lastSentAt(),
      unreadCount: store.unreadCount(),
      panelFocused: store.panelFocused(),
      store: store.snapshot(),
      automatic: false,
    }
  }

  function dispose() {
    store.dispose()
  }

  return { registerActiveSession, activeSessionId: () => store.activeSessionId(), send, clearUnread, inspect, dispose }
}
