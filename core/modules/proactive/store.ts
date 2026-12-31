/**
 * 大肥鱼主动消息 · 状态落盘（Host 侧）。
 *
 * 现在只剩「主动发送」一条能力，所以需要记住的东西也很少：
 *   1. 面板当前绑定的鱼鱼会话 id —— 主动消息必须投到这条会话，才能出现在大肥鱼面板的对话里；
 *   2. 当日发送计数与最近发送记录 —— 只做诊断/观测，不参与自动调度（定时器已经移除）。
 *
 * 落盘用「临时文件 + rename」，避免进程被杀时留下半截 JSON。
 */
export const STORE_VERSION = 2
export const UNREAD_MAX_STORED = 999
const MAX_RECENT = 20
const MAX_COUNT_DAYS = 14
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

export interface ProactiveRecentItem {
  at: number
  kind: string
  sessionId: string
  messageId: string
}

export interface ProactiveStoreData {
  version: number
  /** 面板当前显示的鱼鱼会话；由桌面宿主登记或由面板上报。 */
  activeSessionId: string | null
  /** 'YYYY-MM-DD' → 当日手动发送条数（仅观测） */
  counts: Record<string, number>
  lastSentAt: number | null
  lastSentKind: string | null
  /** 最近发送记录，方便排查；不参与任何判断 */
  recent: ProactiveRecentItem[]
  /** 侧栏未读（主动搭话）；缺字段 sanitize 为 0 */
  unreadCount: number
}

export interface ProactiveStoragePort {
  read(): unknown
  write(data: ProactiveStoreData): void
}

export interface ProactiveNoteSendInput {
  at?: number
  kind?: string
  sessionId?: string
  messageId?: string
}

function twoDigits(value: number): string {
  return value < 10 ? '0' + value : '' + value
}

/** 本地日期键，YYYY-MM-DD。 */
export function dateKey(ms: number): string {
  const date = new Date(ms)
  return date.getFullYear() + '-' + twoDigits(date.getMonth() + 1) + '-' + twoDigits(date.getDate())
}

function emptyData(): ProactiveStoreData {
  return {
    version: STORE_VERSION,
    activeSessionId: null,
    counts: {},
    lastSentAt: null,
    lastSentKind: null,
    recent: [],
    unreadCount: 0,
  }
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function sanitize(raw: unknown): ProactiveStoreData {
  const data = emptyData()
  if (!isRecordLike(raw) || raw.version !== STORE_VERSION) return data
  if (typeof raw.activeSessionId === 'string' && raw.activeSessionId.length > 0) {
    data.activeSessionId = raw.activeSessionId
  }
  if (isRecordLike(raw.counts)) {
    for (const [day, value] of Object.entries(raw.counts)) {
      const count = Number(value)
      if (DATE_KEY_RE.test(day) && Number.isFinite(count) && count >= 0) data.counts[day] = Math.floor(count)
    }
  }
  if ('lastSentAt' in raw) {
    const last = Number(raw.lastSentAt)
    if (Number.isFinite(last) && last > 0) data.lastSentAt = last
  }
  if (typeof raw.lastSentKind === 'string') {
    data.lastSentKind = raw.lastSentKind
  }
  if (isUnknownArray(raw.recent)) {
    const collected: ProactiveRecentItem[] = []
    for (let i = raw.recent.length - 1; i >= 0 && collected.length < MAX_RECENT; i -= 1) {
      const item = raw.recent[i]
      if (!isRecordLike(item)) continue
      const at = Number(item.at) || 0
      const kind = typeof item.kind === 'string' ? item.kind : ''
      const sessionId = typeof item.sessionId === 'string' ? item.sessionId : ''
      const messageId = typeof item.messageId === 'string' ? item.messageId : ''
      collected.push({ at, kind, sessionId, messageId })
    }
    collected.reverse()
    data.recent = collected
  }
  if ('unreadCount' in raw) {
    const unread = Number(raw.unreadCount)
    if (Number.isFinite(unread) && unread >= 0) {
      data.unreadCount = Math.min(Math.floor(unread), UNREAD_MAX_STORED)
    }
  }
  return data
}

export interface ProactiveStore {
  activeSessionId(): string | null
  setActiveSession(sessionId: unknown): boolean
  countFor(at: number): number
  lastSentAt(): number | null
  noteSend(entry: ProactiveNoteSendInput): void
  unreadCount(): number
  bumpUnread(): number
  clearUnread(): number
  panelFocused(): boolean
  setPanelFocused(value: unknown): boolean
  snapshot(): ProactiveStoreData
  flush(): boolean
  dispose(): void
}

export function createProactiveStore({ storage, now = Date.now }: { storage: ProactiveStoragePort; now?: () => number }): ProactiveStore {
  const data = read()
  /** 侧栏主聊天是否选中；仅进程内，不落盘 */
  let panelFocused = false

  function read(): ProactiveStoreData {
    try {
      return sanitize(storage.read())
    } catch {
      // 文件坏了不能挡住主动消息能力：从空状态重新开始，下次写入会覆盖。
      return emptyData()
    }
  }

  function prune(): void {
    const days = Object.keys(data.counts)
    if (days.length > MAX_COUNT_DAYS) {
      days.sort()
      const dropCount = days.length - MAX_COUNT_DAYS
      for (let i = 0; i < dropCount; i += 1) {
        const day = days[i]
        if (day !== undefined) delete data.counts[day]
      }
    }
    if (data.recent.length > MAX_RECENT) {
      data.recent = data.recent.slice(-MAX_RECENT)
    }
  }

  function write(): boolean {
    prune()
    try {
      storage.write(data)
      return true
    } catch {
      // 落盘失败只影响跨重启记忆，当前进程内的判断照常。
      return false
    }
  }

  function activeSessionId(): string | null {
    return data.activeSessionId
  }

  function setActiveSession(sessionId: unknown): boolean {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id === '') return false
    if (data.activeSessionId === id) return true
    data.activeSessionId = id
    // 面板绑定/切换会话是低频事件，直接落盘，Host 重启后也能知道该投哪条会话。
    write()
    return true
  }

  function countFor(at: number): number {
    return data.counts[dateKey(at)] || 0
  }

  function lastSentAt(): number | null {
    return data.lastSentAt
  }

  function noteSend({ at, kind, sessionId, messageId }: ProactiveNoteSendInput): void {
    const stamp = Number(at) || now()
    const day = dateKey(stamp)
    data.counts[day] = (data.counts[day] || 0) + 1
    data.lastSentAt = stamp
    data.lastSentKind = typeof kind === 'string' ? kind : null
    data.recent.push({
      at: stamp,
      kind: typeof kind === 'string' ? kind : '',
      sessionId: typeof sessionId === 'string' ? sessionId : '',
      messageId: typeof messageId === 'string' ? messageId : '',
    })
    if (data.recent.length > MAX_RECENT) data.recent.shift()
    write()
  }

  function unreadCount(): number {
    return data.unreadCount || 0
  }

  function bumpUnread(): number {
    data.unreadCount = Math.min((data.unreadCount || 0) + 1, UNREAD_MAX_STORED)
    write()
    return data.unreadCount
  }

  function clearUnread(): number {
    if ((data.unreadCount || 0) !== 0) {
      data.unreadCount = 0
      write()
    } else {
      data.unreadCount = 0
    }
    return data.unreadCount
  }

  function panelFocusedValue(): boolean {
    return panelFocused === true
  }

  function setPanelFocused(value: unknown): boolean {
    panelFocused = value === true
    return panelFocused
  }

  function snapshot(): ProactiveStoreData {
    return {
      version: data.version,
      activeSessionId: data.activeSessionId,
      counts: { ...data.counts },
      lastSentAt: data.lastSentAt,
      lastSentKind: data.lastSentKind,
      recent: data.recent.map(item => ({ ...item })),
      unreadCount: data.unreadCount,
    }
  }

  function flush(): boolean {
    return write()
  }

  function dispose(): void {
    // 所有写入都是同步落盘，这里没有待刷新的状态。
  }

  return {
    activeSessionId,
    setActiveSession,
    countFor,
    lastSentAt,
    noteSend,
    unreadCount,
    bumpUnread,
    clearUnread,
    panelFocused: panelFocusedValue,
    setPanelFocused,
    snapshot,
    flush,
    dispose,
  }
}
