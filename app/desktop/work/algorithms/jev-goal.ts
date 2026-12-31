import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { clean, uniqueLabel, webAddress, type AccessibilityNode, type PageFrame } from './jev-policy.ts'
import { extractQueryTerms, relevanceScore, type CompressedTree } from './jev-compress.ts'

export interface GoalLimits {
  readonly maxGoalChars: number
  readonly maxDoneWhenChars: number
  readonly maxConstraints: number
  readonly maxConstraintChars: number
  readonly maxGoalSteps: number
  readonly minGoalTimeoutMs?: number
  readonly maxGoalTimeoutMs: number
  readonly maxInputEntries?: number
  readonly maxInputValueChars?: number
  readonly defaultMaxSteps: number
  readonly defaultTimeoutMs: number
  readonly minDecisionConfidence: number
  readonly minDeferMargin: number
  readonly loopRepeatLimit: number
}

export interface GoalRequestInput {
  operation?: string
  goal?: unknown
  doneWhen?: unknown
  constraints?: unknown
  allowWrite?: unknown
  returnScreenshot?: unknown
  maxSteps?: unknown
  timeoutMs?: unknown
  inputs?: unknown
  url?: string
}

export interface GoalSpec {
  goal: string
  doneWhen: string
  constraints: string[]
  allowWrite: boolean
  maxSteps: number
  timeoutMs: number
  returnScreenshot: boolean
  inputs: Record<string, string>
}

export interface ExtractedGoalInputs {
  username: string
  password: string
  search: string
  values: Map<string, string>
  quoted: string[]
}

export interface GoalTypeCandidate {
  op: 'type'
  action: 'type'
  ref: string
  role?: string
  sensitive: boolean
  name: string
  region: string
  text: string
  clear: true
  writeRisk: boolean
  stableKey: string
  label: string
}

export interface GoalSelectCandidate {
  op: 'select'
  action: 'select'
  ref: string
  role?: string
  name: string
  region: string
  values: string[]
  writeRisk: boolean
  stableKey: string
  label: string
}

export interface GoalClickCandidate {
  op: 'click'
  action: 'click'
  ref: string
  role?: string
  name: string
  region: string
  writeRisk: boolean
  stableKey: string
  label: string
  score: number
}

export interface GoalPressCandidate {
  op: 'press'
  action: 'press'
  key: 'Escape'
  region: 'modal'
  name: 'Escape'
  label: string
  actionKey: string
}

export interface GoalScrollCandidate {
  op: 'scroll'
  action: 'scroll'
  direction: 'down'
  deltaY: number
  region: 'main' | 'sidebar'
  name: string
  label: string
  actionKey: string
}

export interface GoalWaitCandidate {
  op: 'wait'
  action: 'wait'
  region: 'main'
  name: string
  label: string
  actionKey: string
}

export interface GoalBackCandidate {
  op: 'back'
  action: 'back'
  region: 'nav'
  name: 'back'
  label: string
  actionKey: string
}

export interface GoalTerminalCandidate {
  op: 'needs_user' | 'defer' | 'done' | 'stuck'
  action: string
  label: string
}

export type GoalExecutableCandidate =
  | GoalTypeCandidate
  | GoalSelectCandidate
  | GoalClickCandidate
  | GoalPressCandidate
  | GoalScrollCandidate
  | GoalWaitCandidate
  | GoalBackCandidate

export type GoalCandidate = GoalExecutableCandidate | GoalTerminalCandidate

export interface GoalTraceStep {
  step: number
  action: string
  ref?: string
  target?: string
  region?: string
  elapsedMs?: number
  inferenceMs?: number
  pageChanged?: boolean
  diff?: string
  blocked?: boolean
}

export interface DecisionEvaluationInput {
  action?: { op?: string; label?: string } | null
  confidence?: number
  deferProb?: number
}

export type DecisionEvaluation<T extends { op?: string } = GoalCandidate> =
  | { ok: false; status: 'needs_agent' | 'stuck'; reason: string }
  | { ok: true; terminal: true; status: 'done' | 'needs_user' | 'stuck'; reason: string }
  | { ok: true; terminal: false; action: T }

export type LoopCheckResult = { looped: false } | { looped: true; reason: string }

const defaults = DESKTOP.work.browserControl.jev

// Safe dismiss phrases explicitly allowed for closing informational dialogs/banners when allowWrite=false.
const safeDismissPattern = /(?:确认关闭(?:提示|弹窗|通知)?$|关闭提示|关闭弹窗|关闭通知|确认取消|知道了|我已知晓|不再提示|confirm\s+close\s+(?:dialog|modal|notice|banner|alert)|dismiss\s+(?:notice|dialog|banner|alert))/i

// Read-only select/toggle semantics allowed when allowWrite=false.
const safeFilterControlPattern = /(?:筛选|过滤|排序|搜索|查找|每页|显示|视图|语言|主题|分页|\b(?:filter|sort|search|query|view|page\s*size|rows|language|theme)\b)/i

// Destructive or state-mutating control semantics unconditionally blocked when allowWrite=false.
const writeControlPattern = /(?:删除|移除|清空|清除|销毁|注销|解绑|吊销|重置|发布|上线|支付|付款|结账|下单|购买|转账|充值|提交|保存|发送|新建|创建|添加|编辑|修改|更新|合并|归档|审批|批准|驳回|拒绝|授权|应用更改|确认删除|关闭(?:工单|账号|订单|任务|项目|议题|会话))|\b(?:delete|remove|clear\s+all|destroy|drop|purge|revoke|reset|publish|deploy|pay|checkout|purchase|buy|transfer|submit|save|send|post|create|add\s+new|update|merge|archive|approve|reject|apply|grant|confirm\s+delete|close\s+(?:account|ticket|issue|order|project))\b/i

const nonLoginPathPattern = /\/(?:register|sign-?up|settings|security|password|delete)(?:[/?#]|$)/i
const loginPathPattern = /\/(?:login|signin|sign-in)(?:[/?#]|$)/i
const passwordNamePattern = /(?:密码|password|passwd|pwd)/i
const loginPasswordPattern = /(?:密码|password|passwd)/i
const loginSubmitPattern = /^(?:登录|登入|sign\s*in|log\s*in)$/i
const loginContinuePattern = /^(?:登录|登入|sign\s*in|log\s*in|submit|继续|continue)$/i
const loginSubmitPartialPattern = /(?:登录|登入|sign\s*in|log\s*in|submit)/i
const loginRememberPattern = /(?:记住|remember|保持登录|keep\s+signed)/i
const safeTypePattern = /用户名|账号|邮箱|密码|搜索|筛选|过滤|查找|user|email|pass|search|filter|query/i
const userFieldPattern = /用户名|账号|邮箱|手机|username|account|email|login/
const searchFieldPattern = /搜索|查找|筛选|过滤|search|filter|query/
const credPairPattern = /(?:用|使用|with|account|账号|登录[^A-Za-z0-9]{0,6})\s*([A-Za-z0-9._@+-]{2,64})\s*\/\s*([^\s,，。;；"”'’]{2,64})/i
const userMatchPattern = /(?:用户名|账号|username|user|email)\s*(?:为|是|:|：|=)?\s*["“']?([^\s,，。;；"”']{1,64})["”']?/i
const passMatchPattern = /(?:密码|password|pwd)\s*(?:为|是|:|：|=)?\s*["“']?([^\s,，。;；"”']{1,64})["”']?/i
const searchMatchPattern = /(?:搜索|筛选|查找|search(?:\s+for)?|filter(?:\s+by)?)\s*["“「']([^"”」'\n]{1,80})["”」']/i
const quotedPattern = /["“「『']([^"”」』'\n]{1,80})["”」』']/g
const modalClosePattern = /(?:关闭|取消|确认|知道|跳过|close|cancel|dismiss|ok)/i

export function hasGoalRequest(input: GoalRequestInput | null | undefined): boolean {
  return Boolean(
    input &&
    (input.operation === 'execute' ||
      ((input.operation === 'open' || input.operation === 'act') &&
        (input.goal !== undefined || input.doneWhen !== undefined))),
  )
}

export function validateGoalRequest(input: GoalRequestInput | null | undefined, limits: GoalLimits = defaults): GoalSpec {
  if (!input || typeof input !== 'object') throw Error('Invalid goal execution request')
  const req = input
  if (typeof req.goal !== 'string' || !req.goal.trim() || req.goal.includes('\0') || req.goal.length > limits.maxGoalChars) {
    throw Error('goal must be a non-empty string (<= ' + limits.maxGoalChars + ' chars)')
  }
  if (typeof req.doneWhen !== 'string' || !req.doneWhen.trim() || req.doneWhen.includes('\0') || req.doneWhen.length > limits.maxDoneWhenChars) {
    throw Error('doneWhen must be a non-empty string (<= ' + limits.maxDoneWhenChars + ' chars)')
  }
  let constraints: string[] = []
  if (req.constraints !== undefined) {
    if (!Array.isArray(req.constraints) || req.constraints.length > limits.maxConstraints ||
        req.constraints.some(c => typeof c !== 'string' || !c.trim() || c.includes('\0') || c.length > limits.maxConstraintChars)) {
      throw Error('constraints must be an array of up to ' + limits.maxConstraints + ' non-empty strings')
    }
    constraints = req.constraints.map(c => c.trim())
  }
  if (req.allowWrite !== undefined && typeof req.allowWrite !== 'boolean') {
    throw Error('allowWrite must be a boolean')
  }
  if (req.returnScreenshot !== undefined && typeof req.returnScreenshot !== 'boolean') {
    throw Error('returnScreenshot must be a boolean')
  }
  let maxSteps = limits.defaultMaxSteps
  if (req.maxSteps !== undefined) {
    if (typeof req.maxSteps !== 'number' || !Number.isInteger(req.maxSteps) || req.maxSteps < 1 || req.maxSteps > limits.maxGoalSteps) {
      throw Error('maxSteps must be an integer between 1 and ' + limits.maxGoalSteps)
    }
    maxSteps = req.maxSteps
  }
  let timeoutMs = limits.defaultTimeoutMs
  if (req.timeoutMs !== undefined) {
    const minMs = limits.minGoalTimeoutMs ?? defaults.minGoalTimeoutMs
    if (typeof req.timeoutMs !== 'number' || !Number.isInteger(req.timeoutMs) || req.timeoutMs < minMs || req.timeoutMs > limits.maxGoalTimeoutMs) {
      throw Error('timeoutMs must be an integer between ' + minMs + ' and ' + limits.maxGoalTimeoutMs)
    }
    timeoutMs = req.timeoutMs
  }
  const inputs: Record<string, string> = {}
  if (req.inputs !== undefined) {
    if (!req.inputs || typeof req.inputs !== 'object' || Array.isArray(req.inputs)) {
      throw Error('inputs must be a key-value string object')
    }
    const entries = Object.entries(req.inputs)
    const maxEntries = limits.maxInputEntries ?? defaults.maxInputEntries
    const maxValChars = limits.maxInputValueChars ?? defaults.maxInputValueChars
    if (entries.length > maxEntries) {
      throw Error('inputs supports at most ' + maxEntries + ' entries')
    }
    for (const [k, v] of entries) {
      if (!k.trim() || typeof v !== 'string' || v.includes('\0') || v.length > maxValChars) {
        throw Error('inputs values must be strings (<= ' + maxValChars + ' chars)')
      }
      inputs[k] = v
    }
  }
  if (req.url !== undefined && !webAddress(req.url)) {
    throw Error('Invalid URL')
  }
  return {
    goal: req.goal.trim(),
    doneWhen: req.doneWhen.trim(),
    constraints,
    allowWrite: req.allowWrite === true,
    maxSteps,
    timeoutMs,
    returnScreenshot: req.returnScreenshot === true,
    inputs,
  }
}

// Deterministically extract typed field values from goal prose and explicit inputs map.
export function extractGoalInputs(goal: unknown, explicitInputs: Readonly<Record<string, string>> = {}): ExtractedGoalInputs {
  const result: ExtractedGoalInputs = {
    username: '',
    password: '',
    search: '',
    values: new Map(),
    quoted: [],
  }
  for (const [k, v] of Object.entries(explicitInputs || {})) {
    const key = k.toLowerCase().trim()
    result.values.set(key, v)
    if (/user|account|email|账号|用户名|邮箱/.test(key)) result.username ||= v
    if (/pass|pwd|密码/.test(key)) result.password ||= v
    if (/search|query|keyword|搜索|筛选/.test(key)) result.search ||= v
  }
  const text = String(goal || '')
  // Match compact credential pairs like "用 admin/secret123 登录" or "with user@a.com / pass123"
  const credPair = text.match(credPairPattern)
  if (credPair) {
    result.username ||= credPair[1]
    result.password ||= credPair[2]
  }
  const userMatch = text.match(userMatchPattern)
  if (userMatch) result.username ||= userMatch[1]
  const passMatch = text.match(passMatchPattern)
  if (passMatch) result.password ||= passMatch[1]
  const searchMatch = text.match(searchMatchPattern)
  if (searchMatch) result.search ||= searchMatch[1]

  const seenQuoted = new Set<string>()
  for (const m of text.matchAll(quotedPattern)) {
    const value = m[1].trim()
    if (value && !seenQuoted.has(value)) {
      seenQuoted.add(value)
      result.quoted.push(value)
    }
  }
  return result
}

export function matchInputValue(node: AccessibilityNode, extracted: ExtractedGoalInputs): string {
  const name = clean(node.name, 100).toLowerCase()
  const role = String(node.role || '').toLowerCase()
  // 1. Explicit caller-provided inputs take priority (forward match only, never k.includes(name)).
  for (const [k, v] of extracted.values) {
    if (name === k || (k.length >= 2 && name.includes(k))) return v
  }
  // 2. Goal-prose convenience slots (strictly scoped to matching field types).
  if (role === 'password' || passwordNamePattern.test(name)) {
    return extracted.password || ''
  }
  if (userFieldPattern.test(name)) {
    return extracted.username || ''
  }
  if (role === 'searchbox' || searchFieldPattern.test(name)) {
    return extracted.search || ''
  }
  return ''
}

export function isLoginContext(frame: PageFrame | null | undefined): boolean {
  const url = frame?.url || ''
  if (nonLoginPathPattern.test(url)) return false
  const nodes = frame?.nodes || []
  const isLoginUrl = loginPathPattern.test(url)
  const hasEditablePassword = nodes.some(n =>
    n.editable && (n.role === 'password' || loginPasswordPattern.test(n.name || '')),
  )
  const hasLoginSubmit = nodes.some(n =>
    !n.editable && loginSubmitPattern.test(clean(n.name, 60)),
  )
  if (hasEditablePassword && (isLoginUrl || hasLoginSubmit)) return true
  return isLoginUrl && nodes.some(n => n.editable)
}

function isWriteActionInContext(node: AccessibilityNode | null | undefined, action: string, inLogin: boolean): boolean {
  if (!node) return false
  if (action === 'scroll' || action === 'wait' || action === 'back' || action === 'navigate') return false
  const label = clean(node.name, 120)
  if (action === 'type') {
    // Allow typing into login fields and search/filter boxes when allowWrite=false.
    if (node.role === 'password' || node.sensitive === true || node.role === 'searchbox') return false
    if (safeTypePattern.test(label)) return false
    if (inLogin) return false
    return true
  }
  if (action === 'select' || node.checkable) {
    // Selects and checkboxes/switches mutate state unless clearly read-only filter/sort/view controls.
    if (inLogin && loginRememberPattern.test(label)) return false
    return !safeFilterControlPattern.test(label)
  }
  if (!label) return false
  if (inLogin && loginContinuePattern.test(label)) return false
  if (writeControlPattern.test(label)) return true
  if (safeDismissPattern.test(label)) return false
  return false
}

export function isWriteAction(node: AccessibilityNode | null | undefined, action: string, frame: PageFrame | null | undefined): boolean {
  if (!node || action === 'scroll' || action === 'wait' || action === 'back' || action === 'navigate') return false
  return isWriteActionInContext(node, action, isLoginContext(frame))
}

// Build the controlled, schema-validated action candidates for one micro-loop step.
export function buildGoalCandidates(compressed: Pick<CompressedTree, 'nodes' | 'hasModal' | 'foldedSummaries' | 'stats'> | null | undefined, frame: PageFrame | null | undefined, {
  goal,
  doneWhen,
  constraints = [],
  allowWrite = false,
  extractedInputs,
  blockedKeys = new Set<string>(),
  canGoBack = false,
}: {
  goal: string
  doneWhen: string
  constraints?: readonly string[]
  allowWrite?: boolean
  extractedInputs: ExtractedGoalInputs
  blockedKeys?: ReadonlySet<string>
  canGoBack?: boolean
  stepIndex?: number
}): GoalCandidate[] {
  const seen = new Set<string>()
  const actions: GoalCandidate[] = []
  const query = extractQueryTerms([goal, doneWhen, ...constraints].join(' '))
  const allNodes = compressed?.nodes || []
  const inLogin = isLoginContext(frame)
  let rawPageUrl: URL | null = null
  try { if (frame?.url) rawPageUrl = new URL(frame.url) } catch {}

  // When a true modal dialog is open, focus interactive actions on the overlay so background
  // controls obscured by the backdrop are never mis-clicked.
  const modalNodes = compressed?.hasModal
    ? allNodes.filter(n => n.region === 'modal')
    : []
  const nodes = modalNodes.length ? modalNodes : allNodes

  // Check whether there are unfilled editable inputs matching extracted goal values (e.g. login form).
  const pendingTyped: Array<{
    node: AccessibilityNode
    ref: string
    region: string
    name: string
    value: string
    masked: boolean
    stableKey: string
  }> = []
  for (const node of nodes) {
    if (!node?.ref || !node.editable) continue
    const region = node.region || 'main'
    const name = clean(node.name, 80)
    if (!name) continue
    const value = matchInputValue(node, extractedInputs)
    if (!value || clean(node.value, 160) === clean(value, 160)) continue
    const masked = node.role === 'password' || node.sensitive === true
    const stableKey = 'type|' + region + '|' + name + '|' + (masked ? 'MASKED' : value)
    if (blockedKeys.has(stableKey)) continue
    pendingTyped.push({ node, ref: node.ref, region, name, value, masked, stableKey })
  }
  const deferLoginSubmit = inLogin && pendingTyped.length > 0

  // 1. Interactive UI actions from compressed, region-tagged controls.
  // When multiple matched fields on a login form are still empty, present the next unfilled
  // field in document order so calibrated probabilities do not split 50/50 across equally valid inputs.
  const typedToOffer = deferLoginSubmit ? pendingTyped.slice(0, 1) : pendingTyped
  for (const item of typedToOffer) {
    const { node, ref, region, name, value, masked, stableKey } = item
    const writeRisk = isWriteActionInContext(node, 'type', inLogin)
    const label = uniqueLabel(seen,
      masked
        ? '[' + region + '] enter provided password into ' + name +
          (writeRisk && !allowWrite ? ' [WRITE-GUARDED]' : '')
        : '[' + region + '] type "' + clean(value, 32) + '" into ' + name +
          (writeRisk && !allowWrite ? ' [WRITE-GUARDED]' : ''))
    actions.push({
      op: 'type', action: 'type', ref, role: node.role, sensitive: masked, name, region,
      text: value, clear: true, writeRisk, stableKey, label,
    })
  }

  for (const node of nodes) {
    if (!node?.ref || node.editable) continue
    const region = node.region || 'main'
    const name = clean(node.name, 80)
    if (!name) continue

    if (node.selectable && Array.isArray(node.options) && node.options.length) {
      const matchedOpt = node.options.find(opt => {
        const lower = opt.toLowerCase()
        return query.phrases.some(p => lower.includes(p)) || query.terms.some(t => lower.includes(t))
      })
      if (matchedOpt && clean(node.value, 100) !== matchedOpt) {
        const stableKey = 'select|' + region + '|' + name + '|' + matchedOpt
        if (!blockedKeys.has(stableKey)) {
          const writeRisk = isWriteActionInContext(node, 'select', inLogin)
          const label = uniqueLabel(seen,
            '[' + region + '] select "' + clean(matchedOpt, 40) + '" in ' + name +
            (writeRisk && !allowWrite ? ' [WRITE-GUARDED]' : ''))
          actions.push({
            op: 'select', action: 'select', ref: node.ref, role: node.role, name, region,
            values: [matchedOpt], writeRisk, stableKey, label,
          })
        }
      }
      continue
    }

    if (node.href && rawPageUrl) {
      if (!webAddress(node.href)) continue
      try {
        const dest = new URL(node.href)
        // Skip exact non-hash self-links (e.g. active sidebar item pointing to current URL),
        // while preserving hash-router SPA links (#/route) and in-page # anchors.
        if (!dest.hash && !rawPageUrl.hash && dest.href === rawPageUrl.href) continue
      } catch { continue }
    }
    if (deferLoginSubmit && loginSubmitPartialPattern.test(name)) continue

    const stableKey = 'click|' + region + '|' + (node.role || '') + '|' + name
    if (blockedKeys.has(stableKey)) continue
    const writeRisk = isWriteActionInContext(node, 'click', inLogin)
    const suffix = node.checkable ? (node.checked ? ' (checked)' : ' (unchecked)') : ''
    const label = uniqueLabel(seen,
      '[' + region + '] click ' + name + suffix +
      (writeRisk && !allowWrite ? ' [WRITE-GUARDED]' : ''))
    actions.push({
      op: 'click', action: 'click', ref: node.ref, role: node.role, name, region,
      writeRisk, stableKey, label,
      score: relevanceScore(node, query),
    })
  }

  // 2. Exploration & recovery actions (scroll, wait, back, Escape fallback when modal has no close button).
  const modalHasCloseBtn = modalNodes.some(n => modalClosePattern.test(n.name || ''))
  if (compressed?.hasModal && !modalHasCloseBtn && !blockedKeys.has('press|Escape')) {
    actions.push({
      op: 'press', action: 'press', key: 'Escape', region: 'modal', name: 'Escape',
      label: uniqueLabel(seen, '[modal] press Escape to close dialog'),
      actionKey: 'press|Escape',
    })
  }
  const hasFoldedSidebar = !modalNodes.length && (compressed?.foldedSummaries || []).some(f => f.region === 'sidebar')
  if (!modalNodes.length && (frame?.truncated || (compressed?.stats?.foldedCount ?? 0) > 0) && !blockedKeys.has('scroll|down|main')) {
    actions.push({
      op: 'scroll', action: 'scroll', direction: 'down', deltaY: 540, region: 'main', name: 'scroll down',
      label: uniqueLabel(seen, '[main] scroll down for more content'),
      actionKey: 'scroll|down|main',
    })
  }
  if (hasFoldedSidebar && !blockedKeys.has('scroll|down|sidebar')) {
    actions.push({
      op: 'scroll', action: 'scroll', direction: 'down', deltaY: 420, region: 'sidebar', name: 'scroll sidebar',
      label: uniqueLabel(seen, '[sidebar] scroll sidebar list'),
      actionKey: 'scroll|down|sidebar',
    })
  }
  if (frame?.busy && !blockedKeys.has('wait|busy')) {
    actions.push({
      op: 'wait', action: 'wait', region: 'main', name: 'wait for loading',
      label: uniqueLabel(seen, '[wait] page still loading'),
      actionKey: 'wait|busy',
    })
  }
  if (!modalNodes.length && canGoBack && !blockedKeys.has('back')) {
    actions.push({
      op: 'back', action: 'back', region: 'nav', name: 'back',
      label: uniqueLabel(seen, '[nav] go back'),
      actionKey: 'back',
    })
  }

  // 3. Explicit handoff/abstention options (neutral wording; completion is verified separately).
  // Only offer [NEEDS_USER] on credential-gated login screens missing credentials (captcha/human
  // takeover and allowWrite=false controls are enforced deterministically).
  if (inLogin && !extractedInputs.username && !extractedInputs.password) {
    actions.push({
      op: 'needs_user', action: 'needs_user',
      label: uniqueLabel(seen, '[NEEDS_USER] Login credentials are missing; ask human to sign in'),
    })
  }
  actions.push({
    op: 'defer', action: 'stuck',
    label: uniqueLabel(seen, '[STUCK] No matching control on this page; stop'),
  })

  return actions
}

// Strict confidence & schema check: prefer clean abstention over mis-clicking.
export function evaluateDecision<T extends { op?: string } = GoalCandidate>(
  picked: { action?: T | null; confidence?: number; deferProb?: number } | null | undefined,
  limits: Pick<GoalLimits, 'minDecisionConfidence' | 'minDeferMargin'> = defaults,
): DecisionEvaluation<Exclude<T, GoalTerminalCandidate>> {
  const action = picked?.action
  if (!action || typeof action !== 'object' || !action.op) {
    return { ok: false, status: 'needs_agent', reason: '本地决策返回了无效动作结构。' }
  }
  if (action.op === 'done') return { ok: true, terminal: true, status: 'done', reason: '页面已满足完成条件。' }
  if (action.op === 'needs_user') return { ok: true, terminal: true, status: 'needs_user', reason: '当前步骤需要人工协助或凭据。' }
  if (action.op === 'defer' || action.op === 'stuck') {
    return { ok: true, terminal: true, status: 'stuck', reason: '当前页面未找到目标控件，已停止以避免误点。' }
  }
  const conf = typeof picked?.confidence === 'number' && Number.isFinite(picked.confidence) ? picked.confidence : 1
  const dProb = typeof picked?.deferProb === 'number' && Number.isFinite(picked.deferProb) ? picked.deferProb : 0
  if (conf < limits.minDecisionConfidence || (dProb > 0 && conf - dProb < limits.minDeferMargin)) {
    return {
      ok: false,
      status: 'stuck',
      reason: '目标控件匹配置信度过低（' + Math.round(conf * 100) + '%），已拒识并交还主智能体。',
    }
  }
  return { ok: true, terminal: false, action: action as Exclude<T, GoalTerminalCandidate> }
}

const traceKey = (step: GoalTraceStep): string =>
  step.action + '|' + (step.target || step.ref || '') + '|' + (step.region || '')

// Detect stagnant action loops or A->B->A oscillation.
export function detectLoop(trace: readonly GoalTraceStep[] | null | undefined, repeatLimit = defaults.loopRepeatLimit): LoopCheckResult {
  if (!Array.isArray(trace) || trace.length < repeatLimit) return { looped: false }
  const start = trace.length - repeatLimit
  let allNoChange = true
  for (let i = start; i < trace.length; i++) {
    if (trace[i].pageChanged !== false) { allNoChange = false; break }
  }
  if (!allNoChange) return { looped: false }
  const first = trace[start]
  const firstKey = traceKey(first)
  let sameAction = true
  for (let i = start + 1; i < trace.length; i++) {
    if (traceKey(trace[i]) !== firstKey) { sameAction = false; break }
  }
  if (sameAction) {
    return { looped: true, reason: '连续 ' + repeatLimit + ' 次执行相同操作「' + (first.target || first.action) + '」但页面无变化，已触发反死循环早停。' }
  }
  if (start > 0 && trace[start - 1].pageChanged === false) {
    return { looped: true, reason: '连续 ' + (repeatLimit + 1) + ' 步操作均未引起页面变化，已触发早停。' }
  }
  return { looped: false }
}
