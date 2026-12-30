import { DESKTOP } from '../../../../core/contracts/spec.js'
import { chooseAction } from '../algorithms/jev-choice.js'
import { compressAccessibilityTree } from '../algorithms/jev-compress.js'
import { safeActions } from '../algorithms/jev-policy.js'
import { actionTitles, createBrowserControl } from './control.js'

const limits = DESKTOP.work.browserControl.jev
const defer = Object.freeze({ op: 'defer', label: 'No matching element on this page. Return to main agent.' })
const kindFor = action => action === 'type' ? 'editable' : action === 'select' ? 'selectable'
  : (action === 'press' || action === 'scroll') ? 'all' : 'clickable'

// Single general-purpose JEV browser execution engine (supports open + steps, act + steps, and single-step semantic act).
// Works identically on any http/https page (localhost, dev servers, authenticated SPAs, public sites).
export async function interactTurn({ options, steps, firstOpen, tabId, dispatch, outer, lease, sequence, started }) {
  const signal = AbortSignal.any([outer, lease.signal])
  const { onEvent, canApprove, turnId } = options
  const control = createBrowserControl({
    tabId, dispatch, signal, canApprove,
    changeBudgetMs: Math.min(limits.settleMs, 2500),
    // Allow subtle in-place actions without hanging while giving async clicks ~600ms headroom.
    stableThreshold: 5,
  })
  let frame
  let jevSteps = 0
  let inferenceMs = 0
  let batches = 0
  const results = []

  function finish(status, reason) {
    return {
      tabId: control.tabId,
      url: frame?.url,
      title: frame?.title,
      text: frame?.text,
      accessibilityTree: frame?.accessibilityTree,
      truncated: frame?.truncated,
      done: status === 'completed',
      steps: results,
      quickDecision: {
        status,
        reason,
        steps: jevSteps,
        inferenceMs: Math.round(inferenceMs),
        elapsedMs: Math.round(performance.now() - started),
        batches,
      },
    }
  }

  function directCommand(step) {
    if (step.action === 'wait_for') {
      const cmd = { operation: 'wait_for' }
      for (const k of ['locator', 'selector', 'text', 'urlIncludes', 'timeoutMs']) {
        if (step[k] !== undefined) cmd[k] = step[k]
      }
      return cmd
    }
    if (step.action === 'navigate') {
      return { operation: 'navigate', url: step.url, ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}) }
    }
    const cmd = { operation: 'act', action: step.action }
    for (const k of ['locator', 'selector', 'text', 'clear', 'values', 'key', 'modifiers',
      'clickCount', 'button', 'x', 'y', 'deltaX', 'deltaY', 'timeoutMs']) {
      if (step[k] !== undefined) cmd[k] = step[k]
    }
    return cmd
  }

  try {
    await control.open(firstOpen)
    frame = await control.observe()
    for (let i = 0; i < steps.length; i++) {
      control.check()
      const step = steps[i]
      const hasExplicitLocator = Boolean(step.locator || step.selector || (Number.isFinite(step.x) && Number.isFinite(step.y)))
      const isDirectOnly = ['wait_for', 'navigate', 'back', 'forward', 'reload'].includes(step.action) ||
        ((step.action === 'press' || step.action === 'scroll') && !step.target)

      if (isDirectOnly || hasExplicitLocator) {
        const prior = frame
        await control.call(directCommand(step))
        const expectChange = ['click', 'press', 'navigate', 'back', 'forward', 'reload'].includes(step.action)
        frame = await control.observe(prior, expectChange)
        results.push({ index: i, action: step.action, status: 'completed' })
        continue
      }

      if (!step.target) {
        return finish('needs_agent', '第 ' + (i + 1) + ' 步缺少 target 或 locator。')
      }

      const kind = kindFor(step.action)
      const shouldCompress = (frame.nodes || []).length > limits.maxOptions
      const effectiveFrame = shouldCompress
        ? { ...frame, nodes: compressAccessibilityTree(frame, { target: step.target, limits }).nodes }
        : frame
      let candidates = safeActions(effectiveFrame, { kind })
      if (!candidates.length && shouldCompress) candidates = safeActions(frame, { kind })
      if (!candidates.length && kind === 'clickable') {
        candidates = safeActions(effectiveFrame, { kind: 'all' })
      }
      if (!candidates.length) {
        return finish('needs_agent', '第 ' + (i + 1) + ' 步在当前页面未找到匹配的可见控件。')
      }

      const detailHint = step.action === 'type' ? ' (input text)'
        : step.action === 'select' ? ' (values: ' + step.values.join(', ') + ')'
          : step.action === 'press' ? ' (key: ' + step.key + ')' : ''
      const stateText = 'Page: ' + (frame.title || '') + ' (' + (frame.url || '') + '). Action: ' + step.action + detailHint
      const question = 'Which accessibilityTree element best matches "' + step.target + '" for ' + step.action +
        '? Choose the matching control, or defer if it is not on this page.'
      let picked = await chooseAction(lease.worker, { state: stateText, question, choices: [...candidates, defer] }, signal)
      control.check()
      jevSteps++
      inferenceMs += picked.ms
      batches += picked.batches || 0
      // If lexical compression deferred (e.g. cross-language semantic target with no literal overlap),
      // retry once against the full uncompressed control set before handing back to the main agent.
      if (picked.action.op === 'defer' && shouldCompress) {
        const fullCandidates = safeActions(frame, { kind })
        if (fullCandidates.length > candidates.length) {
          picked = await chooseAction(lease.worker, { state: stateText, question, choices: [...fullCandidates, defer] }, signal)
          control.check()
          inferenceMs += picked.ms
          batches += picked.batches || 0
          candidates = fullCandidates
        }
      }
      const choice = picked.action
      onEvent?.({
        type: 'step', kind: 'tool', id: 'jev-' + turnId + '-' + sequence + '-' + jevSteps,
        title: 'JEV · ' + (actionTitles[step.action] || '交互'),
        summary: choice.label,
        detail: step.target + ' → ' + choice.label + ' · ' + candidates.length + ' 个控件（归并决策） · ' + Math.round(picked.ms) + ' ms',
        durationMs: picked.ms, status: 'completed',
      })
      if (choice.op === 'defer') {
        results.push({ index: i, action: step.action, target: step.target, status: 'needs_agent' })
        return finish('needs_agent', '第 ' + (i + 1) + ' 步未能匹配「' + step.target + '」，交由主智能体判断。')
      }

      const cmd = directCommand({ ...step, locator: 'aria-ref=' + choice.ref })
      const prior = frame
      await control.call(cmd)
      const expectChange = ['click', 'press'].includes(step.action)
      frame = await control.observe(prior, expectChange)
      results.push({
        index: i,
        action: step.action,
        target: step.target,
        matched: { ref: choice.ref, role: choice.role, name: choice.name, label: choice.label },
        status: 'completed',
      })
    }
    return finish('completed', '已完成本地快速定位并执行页面交互。')
  } catch (e) {
    outer.throwIfAborted()
    if (e.human) return finish('needs_user', e.message)
    if (lease.signal.aborted) return finish('needs_agent', '快速决策已停止，请核对当前页面。')
    return finish('needs_agent', e.message || '执行中断，请核对当前页面。')
  }
}
