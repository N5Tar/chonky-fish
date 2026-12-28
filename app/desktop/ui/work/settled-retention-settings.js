import { currentLocale, onLocaleChange } from '../i18n.js'
import { normalizeSettledRetentionDays, parseSettledRetentionDaysInput } from './algorithms/settled-retention.js'

const COPY = {
  'zh-CN': {
    heading: '收尾会话清理',
    label: '保留天数',
    help: ({ disabledValue, minDays, maxDays, defaultDays }) =>
      `收尾满指定天数后定时物理删除会话记录。填 ${disabledValue} 关闭，可设 ${minDays}–${maxDays} 天（默认 ${defaultDays} 天）。`,
    unit: '天',
    save: '保存',
    saving: '保存中…',
    statusOff: '已关闭',
    statusDays: ({ days }) => `收尾后 ${days} 天清理`,
    warning: '默认开启，开启或缩短保留天数后，已有且到期的收尾会话也会被永久删除且无法恢复；仅删除会话记录，保留项目文件及 Git 工作树。',
    errorEmpty: ({ disabledValue, minDays, maxDays }) =>
      `请输入保留天数（${disabledValue} 表示关闭，或 ${minDays} 至 ${maxDays} 之间的整数）。`,
    errorInvalid: ({ disabledValue, minDays, maxDays }) =>
      `请输入有效整数（${disabledValue} 表示关闭，或 ${minDays} 至 ${maxDays} 天）。`,
    errorRange: ({ disabledValue, minDays, maxDays }) =>
      `保留天数须为 ${disabledValue}（关闭）或 ${minDays} 至 ${maxDays} 之间的整数。`,
    saveFailed: '保存失败，请重试。',
    savedOff: '已保存，已关闭收尾会话自动清理。',
    savedDays: ({ days }) => `已保存，收尾满 ${days} 天的会话将自动物理清理。`,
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
    statusDays: ({ days }) => `Delete after ${days}d`,
    warning: 'Enabled by default. When enabled or shortened, already-expired archived sessions are also permanently deleted and cannot be undone. Project files and Git worktrees are preserved.',
    errorEmpty: ({ disabledValue, minDays, maxDays }) =>
      `Enter retention days (${disabledValue} to disable, or an integer from ${minDays} to ${maxDays}).`,
    errorInvalid: ({ disabledValue, minDays, maxDays }) =>
      `Enter a whole number (${disabledValue} to disable, or ${minDays} to ${maxDays} days).`,
    errorRange: ({ disabledValue, minDays, maxDays }) =>
      `Retention days must be ${disabledValue} (off) or an integer between ${minDays} and ${maxDays}.`,
    saveFailed: 'Failed to save setting. Please try again.',
    savedOff: 'Saved. Automatic archived session cleanup is disabled.',
    savedDays: ({ days }) => `Saved. Archived sessions older than ${days} days will be permanently deleted.`,
  },
}

function text(key, params) {
  const table = currentLocale() === 'en' ? COPY.en : COPY['zh-CN']
  const entry = table[key]
  return typeof entry === 'function' ? entry(params) : entry
}

function validationText(code, policy) {
  if (code === 'empty') return text('errorEmpty', policy)
  if (code === 'range') return text('errorRange', policy)
  return text('errorInvalid', policy)
}

export function mountSettledRetentionSettings(group, workspace, policy) {
  if (!group || !policy) {
    if (group) group.hidden = true
    return { sync() {}, reset() {}, dispose() {} }
  }
  const find = id => group.querySelector('#' + id)
  const heading = find('settledRetentionHeading')
  const label = find('settledRetentionLabel')
  const status = find('settledRetentionStatus')
  const help = find('settledRetentionHelp')
  const input = find('settledRetentionDays')
  const unit = find('settledRetentionUnit')
  const saveButton = find('saveSettledRetention')
  const warning = find('settledRetentionWarning')
  const feedbackNode = find('settledRetentionFeedback')

  let savedDays = policy.defaultDays
  let ready = false
  let busy = false
  let saving = false
  let dirty = false
  let feedback = null
  let resetEpoch = 0

  function isDirtyValue(raw) {
    const parsed = parseSettledRetentionDaysInput(raw, policy)
    return !(parsed.ok && parsed.days === savedDays)
  }

  function renderCopy() {
    if (heading) heading.textContent = text('heading')
    if (label) label.textContent = text('label')
    if (help) help.textContent = text('help', policy)
    if (unit) unit.textContent = text('unit')
    if (warning) warning.textContent = text('warning')
    input?.setAttribute('aria-label', text('label'))
  }

  function render() {
    renderCopy()
    if (status) {
      status.textContent = savedDays === policy.disabledValue
        ? text('statusOff')
        : text('statusDays', { days: savedDays })
      status.className = 'cf-pill ' + (savedDays === policy.disabledValue ? '' : 'is-warn')
    }
    const disabled = !ready || busy || saving
    if (input) {
      input.disabled = disabled
      const invalid = feedback?.kind === 'validation'
      if (invalid) input.setAttribute('aria-invalid', 'true')
      else input.removeAttribute('aria-invalid')
    }
    if (saveButton) {
      saveButton.textContent = saving ? text('saving') : text('save')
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
        feedbackNode.textContent = feedback.days === policy.disabledValue
          ? text('savedOff')
          : text('savedDays', { days: feedback.days })
      } else {
        feedbackNode.hidden = false
        feedbackNode.setAttribute('role', 'alert')
        feedbackNode.className = 'retention-feedback is-error'
        feedbackNode.textContent = feedback.kind === 'validation'
          ? validationText(feedback.code, policy)
          : (feedback.message || text('saveFailed'))
      }
    }
  }

  function handleInput() {
    if (saving || !input) return
    dirty = isDirtyValue(input.value)
    if (feedback?.kind === 'saved' || feedback?.kind === 'error') {
      feedback = null
    } else if (feedback?.kind === 'validation') {
      const parsed = parseSettledRetentionDaysInput(input.value, policy)
      feedback = parsed.ok ? null : { kind: 'validation', code: parsed.code }
    }
    render()
  }

  async function commit() {
    if (saving || !ready || busy || !input) return
    const parsed = parseSettledRetentionDaysInput(input.value, policy)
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
      savedDays = normalizeSettledRetentionDays(nextDays, policy)
      input.value = String(savedDays)
      dirty = false
      feedback = epoch === resetEpoch ? { kind: 'saved', days: savedDays } : null
    } catch (cause) {
      if (epoch === resetEpoch) {
        dirty = isDirtyValue(input.value)
        const message = typeof cause?.message === 'string' ? cause.message.trim() : ''
        feedback = { kind: 'error', message }
      } else {
        dirty = false
        feedback = null
        input.value = String(savedDays)
      }
    } finally {
      saving = false
      render()
    }
  }

  function handleKeyDown(event) {
    if (event.key !== 'Enter' || event.isComposing) return
    event.preventDefault()
    commit()
  }

  function handleSaveClick() {
    commit()
  }

  input?.addEventListener('input', handleInput)
  input?.addEventListener('keydown', handleKeyDown)
  saveButton?.addEventListener('click', handleSaveClick)
  const unlisten = onLocaleChange(render)
  if (input) input.value = String(savedDays)
  render()

  return {
    sync({ ready: nextReady, busy: nextBusy, state }) {
      group.hidden = state?.supportsSettlement === false
      savedDays = normalizeSettledRetentionDays(state?.settledRetentionDays, policy)
      ready = !!nextReady
      busy = !!nextBusy
      if (!saving && !dirty && input) {
        input.value = String(savedDays)
      }
      render()
    },
    reset() {
      resetEpoch++
      if (saving) return
      dirty = false
      feedback = null
      if (input) input.value = String(savedDays)
      render()
    },
    dispose() {
      input?.removeEventListener('input', handleInput)
      input?.removeEventListener('keydown', handleKeyDown)
      saveButton?.removeEventListener('click', handleSaveClick)
      unlisten()
    },
  }
}
