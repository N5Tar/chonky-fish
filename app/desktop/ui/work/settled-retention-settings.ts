import { currentLocale, onLocaleChange } from '../i18n.ts'
import {
  normalizeSettledRetentionDays,
  parseSettledRetentionDaysInput,
  type SettledRetentionUiPolicy,
} from './algorithms/settled-retention.ts'

export interface RetentionNode {
  hidden: boolean | string
  textContent: string | null
  className: string
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
}

export interface RetentionField extends RetentionNode {
  disabled: boolean
  value: string
  focus?(): void
  addEventListener(type: string, listener: EventListener): void
  removeEventListener(type: string, listener: EventListener): void
}

export interface RetentionButton extends RetentionNode {
  disabled: boolean
  addEventListener(type: string, listener: EventListener): void
  removeEventListener(type: string, listener: EventListener): void
}

export interface RetentionGroup extends RetentionNode {
  querySelector(selector: string): unknown
}

export interface SettledRetentionWorkspace {
  setSettledRetentionDays(days: number): Promise<unknown>
}

export interface SettledRetentionViewState {
  readonly supportsSettlement?: boolean
  readonly settledRetentionDays?: number
}

export interface SettledRetentionSyncInput {
  readonly ready?: boolean
  readonly busy?: boolean
  readonly state?: SettledRetentionViewState | null
}

export interface SettledRetentionHandle {
  sync(input: SettledRetentionSyncInput): void
  reset(): void
  dispose(): void
}

type LocaleKey = 'zh-CN' | 'en'
type CopyEntry = {
  readonly heading: string
  readonly label: string
  readonly help: (policy: SettledRetentionUiPolicy) => string
  readonly unit: string
  readonly save: string
  readonly saving: string
  readonly statusOff: string
  readonly statusDays: (days: number) => string
  readonly warning: string
  readonly errorEmpty: (policy: SettledRetentionUiPolicy) => string
  readonly errorInvalid: (policy: SettledRetentionUiPolicy) => string
  readonly errorRange: (policy: SettledRetentionUiPolicy) => string
  readonly saveFailed: string
  readonly savedOff: string
  readonly savedDays: (days: number) => string
}

type FeedbackState =
  | null
  | { readonly kind: 'saved'; readonly days: number }
  | { readonly kind: 'validation'; readonly code: 'empty' | 'invalid' | 'range' }
  | { readonly kind: 'error'; readonly message: string }

const COPY: Readonly<Record<LocaleKey, CopyEntry>> = {
  'zh-CN': {
    heading: '收尾会话清理',
    label: '保留天数',
    help: ({ disabledValue, minDays, maxDays, defaultDays }) =>
      `收尾满指定天数后定时物理删除会话记录。填 ${disabledValue} 关闭，可设 ${minDays}–${maxDays} 天（默认 ${defaultDays} 天）。`,
    unit: '天',
    save: '保存',
    saving: '保存中…',
    statusOff: '已关闭',
    statusDays: days => `收尾后 ${days} 天清理`,
    warning: '默认开启，开启或缩短保留天数后，已有且到期的收尾会话也会被永久删除且无法恢复；仅删除会话记录，保留项目文件及 Git 工作树。',
    errorEmpty: ({ disabledValue, minDays, maxDays }) =>
      `请输入保留天数（${disabledValue} 表示关闭，或 ${minDays} 至 ${maxDays} 之间的整数）。`,
    errorInvalid: ({ disabledValue, minDays, maxDays }) =>
      `请输入有效整数（${disabledValue} 表示关闭，或 ${minDays} 至 ${maxDays} 天）。`,
    errorRange: ({ disabledValue, minDays, maxDays }) =>
      `保留天数须为 ${disabledValue}（关闭）或 ${minDays} 至 ${maxDays} 之间的整数。`,
    saveFailed: '保存失败，请重试。',
    savedOff: '已保存，已关闭收尾会话自动清理。',
    savedDays: days => `已保存，收尾满 ${days} 天的会话将自动物理清理。`,
  },
  en: {
    heading: 'Archived Session Cleanup',
    label: 'Retention days',
    help: ({ disabledValue, minDays, maxDays, defaultDays }) =>
      `Permanently delete archived sessions after the set number of days. Enter ${disabledValue} to disable, or ${minDays}–${maxDays} days (default ${defaultDays}).`,
    unit: 'days',
    save: 'Save',
    saving: 'Saving…',
    statusOff: 'Disabled',
    statusDays: days => `Delete after ${days}d`,
    warning: 'Enabled by default. When enabled or shortened, already-expired archived sessions are also permanently deleted and cannot be undone. Project files and Git worktrees are preserved.',
    errorEmpty: ({ disabledValue, minDays, maxDays }) =>
      `Enter retention days (${disabledValue} to disable, or an integer from ${minDays} to ${maxDays}).`,
    errorInvalid: ({ disabledValue, minDays, maxDays }) =>
      `Enter a whole number (${disabledValue} to disable, or ${minDays} to ${maxDays} days).`,
    errorRange: ({ disabledValue, minDays, maxDays }) =>
      `Retention days must be ${disabledValue} (off) or an integer between ${minDays} and ${maxDays}.`,
    saveFailed: 'Failed to save setting. Please try again.',
    savedOff: 'Saved. Automatic archived session cleanup is disabled.',
    savedDays: days => `Saved. Archived sessions older than ${days} days will be permanently deleted.`,
  },
}

const activeCopy = (locale: string): CopyEntry => (locale === 'en' ? COPY.en : COPY['zh-CN'])

function validationText(copy: CopyEntry, code: 'empty' | 'invalid' | 'range', policy: SettledRetentionUiPolicy): string {
  if (code === 'empty') return copy.errorEmpty(policy)
  if (code === 'range') return copy.errorRange(policy)
  return copy.errorInvalid(policy)
}

function isRetentionNode(value: unknown): value is RetentionNode {
  return typeof value === 'object' && value !== null &&
    'hidden' in value && 'textContent' in value && 'className' in value &&
    'setAttribute' in value && typeof value.setAttribute === 'function' &&
    'removeAttribute' in value && typeof value.removeAttribute === 'function'
}

function isEventTargetNode(value: unknown): value is RetentionNode & {
  disabled: boolean
  addEventListener(type: string, listener: EventListener): void
  removeEventListener(type: string, listener: EventListener): void
} {
  return isRetentionNode(value) &&
    'disabled' in value &&
    'addEventListener' in value && typeof value.addEventListener === 'function' &&
    'removeEventListener' in value && typeof value.removeEventListener === 'function'
}

function isRetentionField(value: unknown): value is RetentionField {
  return isEventTargetNode(value) && 'value' in value && typeof value.value === 'string'
}

function errorMessage(cause: unknown): string {
  return typeof cause === 'object' && cause !== null && 'message' in cause && typeof cause.message === 'string'
    ? cause.message.trim()
    : ''
}

const NOOP_HANDLE: SettledRetentionHandle = { sync() {}, reset() {}, dispose() {} }

export function mountSettledRetentionSettings(
  group: RetentionGroup | null | undefined,
  workspace: SettledRetentionWorkspace,
  policy: SettledRetentionUiPolicy | null | undefined,
): SettledRetentionHandle {
  if (!group || !policy) {
    if (group) group.hidden = true
    return NOOP_HANDLE
  }
  const activePolicy: SettledRetentionUiPolicy = policy
  const findNode = (id: string): RetentionNode | null => {
    const node = group.querySelector('#' + id)
    return isRetentionNode(node) ? node : null
  }
  const rawInput = group.querySelector('#settledRetentionDays')
  const rawSave = group.querySelector('#saveSettledRetention')
  const heading = findNode('settledRetentionHeading')
  const label = findNode('settledRetentionLabel')
  const status = findNode('settledRetentionStatus')
  const help = findNode('settledRetentionHelp')
  const input = isRetentionField(rawInput) ? rawInput : null
  const unit = findNode('settledRetentionUnit')
  const saveButton = isEventTargetNode(rawSave) ? rawSave : null
  const warning = findNode('settledRetentionWarning')
  const feedbackNode = findNode('settledRetentionFeedback')

  let savedDays = activePolicy.defaultDays
  let ready = false
  let busy = false
  let saving = false
  let dirty = false
  let disposed = false
  let renderedLocale = ''
  let feedback: FeedbackState = null
  let resetEpoch = 0

  function isDirtyValue(raw: string): boolean {
    const parsed = parseSettledRetentionDaysInput(raw, activePolicy)
    return !(parsed.ok && parsed.days === savedDays)
  }

  function render(): void {
    if (disposed) return
    const locale = currentLocale()
    const copy = activeCopy(locale)
    if (renderedLocale !== locale) {
      renderedLocale = locale
      if (heading) heading.textContent = copy.heading
      if (label) label.textContent = copy.label
      if (help) help.textContent = copy.help(activePolicy)
      if (unit) unit.textContent = copy.unit
      if (warning) warning.textContent = copy.warning
      input?.setAttribute('aria-label', copy.label)
    }
    if (status) {
      status.textContent = savedDays === activePolicy.disabledValue ? copy.statusOff : copy.statusDays(savedDays)
      status.className = 'cf-pill ' + (savedDays === activePolicy.disabledValue ? '' : 'is-warn')
    }
    const disabled = !ready || busy || saving
    if (input) {
      input.disabled = disabled
      if (feedback?.kind === 'validation') input.setAttribute('aria-invalid', 'true')
      else input.removeAttribute('aria-invalid')
    }
    if (saveButton) {
      saveButton.textContent = saving ? copy.saving : copy.save
      saveButton.disabled = disabled || !dirty
    }
    if (feedbackNode) {
      if (!feedback) {
        feedbackNode.hidden = true
        feedbackNode.textContent = ''
        feedbackNode.className = 'retention-feedback'
        feedbackNode.removeAttribute('role')
      } else if (feedback.kind === 'saved') {
        feedbackNode.hidden = false
        feedbackNode.setAttribute('role', 'status')
        feedbackNode.className = 'retention-feedback is-ok'
        feedbackNode.textContent = feedback.days === activePolicy.disabledValue ? copy.savedOff : copy.savedDays(feedback.days)
      } else {
        feedbackNode.hidden = false
        feedbackNode.setAttribute('role', 'alert')
        feedbackNode.className = 'retention-feedback is-error'
        feedbackNode.textContent = feedback.kind === 'validation'
          ? validationText(copy, feedback.code, activePolicy)
          : (feedback.message || copy.saveFailed)
      }
    }
  }

  function handleInput(): void {
    if (disposed || saving || !input) return
    dirty = isDirtyValue(input.value)
    if (feedback?.kind === 'saved' || feedback?.kind === 'error') {
      feedback = null
    } else if (feedback?.kind === 'validation') {
      const parsed = parseSettledRetentionDaysInput(input.value, activePolicy)
      feedback = parsed.ok ? null : { kind: 'validation', code: parsed.code }
    }
    render()
  }

  async function commit(): Promise<void> {
    if (disposed || saving || !ready || busy || !input) return
    const parsed = parseSettledRetentionDaysInput(input.value, activePolicy)
    if (!parsed.ok) {
      dirty = true
      feedback = { kind: 'validation', code: parsed.code }
      render()
      input.focus?.()
      return
    }
    if (parsed.days === savedDays) {
      input.value = String(savedDays)
      dirty = false
      feedback = null
      render()
      return
    }
    const epoch = resetEpoch
    saving = true
    feedback = null
    render()
    try {
      const nextDays = await workspace.setSettledRetentionDays(parsed.days)
      if (disposed) return
      savedDays = normalizeSettledRetentionDays(nextDays, activePolicy)
      input.value = String(savedDays)
      dirty = false
      feedback = epoch === resetEpoch ? { kind: 'saved', days: savedDays } : null
    } catch (cause) {
      if (disposed) return
      if (epoch === resetEpoch) {
        dirty = isDirtyValue(input.value)
        feedback = { kind: 'error', message: errorMessage(cause) }
      } else {
        dirty = false
        feedback = null
        input.value = String(savedDays)
      }
    } finally {
      saving = false
      if (!disposed) render()
    }
  }

  const handleKeyDown: EventListener = event => {
    if (!('key' in event) || event.key !== 'Enter') return
    if ('isComposing' in event && event.isComposing) return
    event.preventDefault()
    void commit()
  }

  const handleSaveClick: EventListener = () => {
    void commit()
  }

  input?.addEventListener('input', handleInput)
  input?.addEventListener('keydown', handleKeyDown)
  saveButton?.addEventListener('click', handleSaveClick)
  const unlisten = onLocaleChange(render)
  if (input) input.value = String(savedDays)
  render()

  return {
    sync({ ready: nextReady, busy: nextBusy, state }) {
      if (disposed) return
      group.hidden = state?.supportsSettlement === false
      savedDays = normalizeSettledRetentionDays(state?.settledRetentionDays, activePolicy)
      ready = Boolean(nextReady)
      busy = Boolean(nextBusy)
      if (!saving && !dirty && input) input.value = String(savedDays)
      render()
    },
    reset() {
      if (disposed) return
      resetEpoch++
      if (saving) return
      dirty = false
      feedback = null
      if (input) input.value = String(savedDays)
      render()
    },
    dispose() {
      disposed = true
      resetEpoch++
      input?.removeEventListener('input', handleInput)
      input?.removeEventListener('keydown', handleKeyDown)
      saveButton?.removeEventListener('click', handleSaveClick)
      unlisten()
    },
  }
}
