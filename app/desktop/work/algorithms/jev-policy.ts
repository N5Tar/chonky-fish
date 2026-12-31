// Pure structural validation and unified accessibilityTree projection for JEV.
// Zero scenario-specific DSLs, zero site heuristics, zero keyword blacklists.
export interface AccessibilityNode {
  ref?: string
  role?: string
  name?: string
  value?: string
  href?: string
  region?: string
  listKey?: string
  editable?: boolean
  search?: boolean
  selectable?: boolean
  clickable?: boolean
  checkable?: boolean
  checked?: boolean
  sensitive?: boolean
  options?: readonly string[]
}

export interface PageHeading {
  region?: string
  text?: string
}

export interface PageControlState {
  owner?: string
}

export interface PageFrame {
  tabId?: string
  url?: string
  pageUrl?: string
  title?: string
  text?: string
  readyState?: string
  busy?: boolean
  hasModal?: boolean
  truncated?: boolean
  accessibilityTree?: string
  nodes?: readonly AccessibilityNode[]
  headings?: readonly PageHeading[]
  control?: PageControlState
  png?: string
  screenshotPath?: string
}

export type ActionKind = 'clickable' | 'editable' | 'selectable' | 'all'

export interface SafeActionChoice {
  op: 'click' | 'type' | 'select'
  ref: string
  role?: string
  name: string
  label: string
  href?: string
}

export interface SemanticTargetInput {
  operation?: string
  action?: string
  target?: unknown
  locator?: unknown
  selector?: unknown
  x?: unknown
  y?: unknown
}

export interface InteractionStepInput {
  action?: string
  operation?: string
  target?: string | null
  locator?: string
  selector?: string
  url?: string
  text?: string
  clear?: boolean
  values?: readonly string[]
  key?: string
  modifiers?: readonly string[]
  clickCount?: number
  button?: string
  x?: number
  y?: number
  deltaX?: number
  deltaY?: number
  urlIncludes?: string
  timeoutMs?: number
}

export interface NormalizedInteractionStep extends Omit<InteractionStepInput, 'action' | 'target'> {
  action: string
  target?: string
}

const verification = /异常流量|人机验证|验证您是真人|安全验证|验证码登录|unusual traffic|verify (you are|that you are) human|not a robot|before you continue to/i
const challengePath = /\/(?:sorry|challenge|captcha)(?:[/?]|$)/i
const httpProtocol = /^https?:$/
const stepActions = new Set(['click', 'type', 'select', 'press', 'hover', 'scroll', 'wait_for', 'navigate', 'back', 'forward', 'reload'])
const nonTargetActions = new Set(['wait_for', 'navigate', 'back', 'forward', 'reload'])
const stepKeys = new Set(['action', 'operation', 'target', 'locator', 'selector', 'url', 'text', 'clear', 'values',
  'key', 'modifiers', 'clickCount', 'button', 'x', 'y', 'deltaX', 'deltaY', 'urlIncludes', 'timeoutMs'])
const maxSteps = 24

const cleanNoWs = /[\x00-\x1f\t\n\r\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff<>]| {2,}|^ | $/
const cleanWsPattern = /[\s\x00-\x1f]+/g
const cleanAnglePattern = /[<>]/g

export function clean(x: unknown, n = 100): string {
  const s = typeof x === 'string' ? x : String(x || '')
  if (!cleanNoWs.test(s)) return s.length <= n ? s : s.slice(0, n)
  return s.replace(cleanWsPattern, ' ').replace(cleanAnglePattern, '').trim().slice(0, n)
}

export function uniqueLabel(seen: Set<string>, base: string): string {
  let label = base
  for (let n = 2; seen.has(label); n++) label = base + ' #' + n
  seen.add(label)
  return label
}

export function hasSemanticTarget(input: SemanticTargetInput | null | undefined): boolean {
  return Boolean(
    input?.operation === 'act' &&
    input.action !== 'drag' &&
    typeof input.target === 'string' &&
    input.target.trim().length > 0 &&
    !input.locator &&
    !input.selector &&
    !(Number.isFinite(input.x) && Number.isFinite(input.y)),
  )
}

export function webAddress(raw: string | URL | null | undefined): URL | undefined {
  if (!raw) return undefined
  try {
    const u = new URL(raw)
    if (!httpProtocol.test(u.protocol) || u.username || u.password || !u.hostname || u.port === '0') return undefined
    u.hash = ''
    return u
  } catch {
    return undefined
  }
}

export const accessCheck = (frame: Pick<PageFrame, 'title' | 'text' | 'url'>): boolean =>
  verification.test((frame.title || '') + ' ' + String(frame.text || '').slice(0, 800)) ||
  challengePath.test(frame.url || '')

export function actionSteps(supplied: unknown): NormalizedInteractionStep[] {
  if (supplied == null) return []
  if (!Array.isArray(supplied) || !supplied.length || supplied.length > maxSteps) {
    throw Error('Expected 1 to ' + maxSteps + ' interaction steps')
  }
  return supplied.map((raw: InteractionStepInput | null | undefined) => {
    if (!raw || typeof raw !== 'object' || Object.keys(raw).some(k => !stepKeys.has(k))) {
      throw Error('Invalid interaction step')
    }
    const action = raw.operation === 'wait_for' ? 'wait_for' : raw.operation === 'navigate' ? 'navigate' : raw.action
    if (typeof action !== 'string' || !stepActions.has(action)) throw Error('Unsupported interaction step action')
    if (raw.target != null && (typeof raw.target !== 'string' || !raw.target.trim() || raw.target.includes('\0'))) {
      throw Error('Invalid interaction step target')
    }
    if (raw.target != null && nonTargetActions.has(action)) {
      throw Error('Action ' + action + ' does not support target')
    }
    if (action === 'type' && typeof raw.text !== 'string') throw Error('Type step requires text')
    if (action === 'select' && (!Array.isArray(raw.values) || !raw.values.length || raw.values.some(v => typeof v !== 'string'))) {
      throw Error('Select step requires values')
    }
    if (action === 'press' && (typeof raw.key !== 'string' || !raw.key)) throw Error('Press step requires key')
    if (action === 'navigate' && !webAddress(raw.url)) throw Error('Navigate step requires a valid http/https URL')
    return { ...raw, action, target: raw.target?.trim() }
  })
}

function fallbackName(node: AccessibilityNode): string {
  if (node.value) return clean(node.value, 50)
  if (Array.isArray(node.options) && node.options.length) return clean(node.options.slice(0, 3).join('/'), 50)
  if (node.href) {
    const u = webAddress(node.href)
    if (u) return clean(u.pathname + u.search, 50) || u.hostname
  }
  return ''
}

// Project unified accessibilityTree nodes into candidate labels for JEV merge-tournament selection.
// Preserves document order across links, buttons, tabs, checkboxes, inputs, selects and ARIA controls.
export function safeActions(frame: PageFrame, { kind = 'clickable' }: { kind?: ActionKind } = {}): SafeActionChoice[] {
  const pageUrl = webAddress(frame.url)
  if (!pageUrl) return []
  const seenLabels = new Set<string>()
  const actions: SafeActionChoice[] = []
  const op = kind === 'editable' ? 'type' : kind === 'selectable' ? 'select' : 'click'
  for (const node of (frame.nodes || [])) {
    if (!node.ref) continue
    const isEditable = Boolean(node.editable || node.search)
    const isSelectable = Boolean(node.selectable)
    const isLink = Boolean(node.href)
    const isClickable = Boolean(node.clickable || isLink || node.checkable || (!isEditable && !isSelectable))

    if (kind === 'editable' && !isEditable) continue
    if (kind === 'selectable' && !isSelectable) continue
    if (kind === 'clickable' && !isClickable) continue

    const name = clean(node.name, 90) || fallbackName(node)
    if (!name) continue

    let suffix = ''
    let linkUrl: URL | undefined
    if (isLink) {
      linkUrl = webAddress(node.href)
      if (!linkUrl) continue
      const dest = linkUrl.origin === pageUrl.origin
        ? clean(linkUrl.pathname + linkUrl.search, 60)
        : linkUrl.hostname + clean(linkUrl.pathname, 40)
      if (dest && linkUrl.href !== pageUrl.href) suffix = ' (' + dest + ')'
    } else if (node.checkable) {
      suffix = node.checked ? ' (checked)' : ' (unchecked)'
    } else if (isSelectable && Array.isArray(node.options) && node.options.length) {
      suffix = ' [' + node.options.slice(0, 6).join(' | ') + ']'
    } else if (isEditable && node.value) {
      suffix = ' (value="' + clean(node.value, 40) + '")'
    }

    const label = uniqueLabel(seenLabels, '[' + (node.role || 'control') + '] ' + name + suffix)
    actions.push({
      op,
      ref: node.ref,
      role: node.role,
      name,
      label,
      ...(linkUrl ? { href: linkUrl.href } : {}),
    })
  }
  return actions
}
