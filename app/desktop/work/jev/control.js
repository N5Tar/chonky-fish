import { setTimeout as delay } from 'node:timers/promises'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { frameSignature } from '../algorithms/jev-compress.js'
import { accessCheck, webAddress } from '../algorithms/jev-policy.js'

const limits = DESKTOP.work.browserControl.jev
const manual = () => Object.assign(Error('用户已接管或需要人工验证。'), { human: true })

export const actionTitles = {
  click: '点击', type: '输入', select: '选择', press: '按键',
  hover: '悬停', scroll: '滚动', wait: '等待', back: '返回', done: '达成目标',
}

export function createBrowserControl({
  tabId,
  dispatch,
  signal,
  canApprove,
  changeBudgetMs,
  stableThreshold,
  waitWhileBusy = false,
  keepPending = false,
}) {
  let currentTab = tabId

  function check() {
    signal.throwIfAborted()
    if (!canApprove()) throw manual()
  }

  async function call(command) {
    check()
    if (currentTab) command.tabId = currentTab
    let r
    try { r = await dispatch(command, signal) }
    catch (e) {
      if (/User has control|控制权|selected tab changed|tab closed/i.test(e.message)) throw manual()
      throw e
    }
    check()
    if (r.control?.owner === 'human' || (currentTab && r.tabId && currentTab !== r.tabId)) throw manual()
    currentTab ??= r.tabId
    if (!currentTab) throw Error('没有可用标签页。')
    return r
  }

  async function open(firstOpen) {
    if (!firstOpen) return
    const opened = await call({
      operation: 'open',
      url: firstOpen.url,
      dock: true,
      reuseExistingTab: firstOpen.reuseExistingTab ?? !!currentTab,
      ...(firstOpen.keepTab ? { keepTab: true } : {}),
    })
    if (!opened.tabId) throw Error('浏览器没有返回标签页。')
    currentTab = opened.tabId
  }

  async function observe(prior, expectChange = false) {
    const priorSig = prior ? frameSignature(prior) : ''
    const budget = expectChange ? changeBudgetMs : limits.settleMs
    const end = performance.now() + budget
    let last, stableSig = '', stableCount = 0
    let firstPoll = true
    do {
      let r
      try {
        const settle = expectChange && firstPoll ? { settle: { quietMs: limits.settleQuietMs, maxMs: budget } } : {}
        firstPoll = false
        r = await call({ operation: 'snapshot', localControls: true, ...settle })
      } catch (e) {
        if (e.human || signal.aborted || !/navigation|context|loading|snapshot|tab or control changed/i.test(e.message)) throw e
      }
      if (r?.url && (!r.pageUrl || r.pageUrl === r.url) && r.tabId === currentTab && Array.isArray(r.nodes)) {
        if (accessCheck(r)) throw manual()
        if (!webAddress(r.url)) throw Error('页面地址不受支持。')
        if (keepPending) last = r
        if ((!r.readyState || r.readyState === 'complete') && (!waitWhileBusy || !r.busy)) {
          last = r
          const sig = frameSignature(r)
          if (!prior) return r
          if (sig !== priorSig) {
            if (!expectChange || stableSig === sig) return r
            stableSig = sig
            stableCount = 1
          } else {
            stableCount = stableSig === sig ? stableCount + 1 : 1
            stableSig = sig
            if (!expectChange || stableCount >= stableThreshold) return r
          }
        }
      }
      await delay(limits.pollMs, undefined, { signal })
    } while (performance.now() < end)
    if (last) return last
    throw Error('未能获取当前页面状态。')
  }

  return {
    get tabId() { return currentTab },
    check,
    call,
    open,
    observe,
  }
}
