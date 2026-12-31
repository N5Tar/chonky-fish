import { setTimeout as delay } from 'node:timers/promises'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import type { DecisionReply, DecisionWorker } from '../algorithms/jev-choice.ts'
import { frameSignature } from '../algorithms/jev-compress.ts'
import { accessCheck, webAddress, type PageFrame } from '../algorithms/jev-policy.ts'
import type { BrowserCommand, BrowserDispatchStep, BrowserResponse } from '../browser.ts'

export interface JevStepEvent {
  type: 'step'
  kind: 'tool'
  id: string
  title: string
  summary: string
  detail: string
  durationMs: number
  status: 'completed'
}

export interface JevTurnOptions {
  turnId?: string
  canApprove: () => boolean
  onEvent?: (event: JevStepEvent) => void
}

export interface JevInferenceRecord {
  workerId?: number
  backend?: string
  batch?: number
  sequence?: number
  sequences?: number
  tokens?: number
  totalTokens?: number
  ms?: number
  queueMs?: number
}

export interface JevLease {
  readonly signal: AbortSignal
  readonly worker: DecisionWorker & { readonly capacity: number }
}

export interface FirstOpenOptions {
  url: string
  reuseExistingTab?: boolean
  keepTab?: boolean
}

export interface BrowserControlOptions {
  tabId?: string
  dispatch: BrowserDispatchStep
  signal: AbortSignal
  canApprove: () => boolean
  changeBudgetMs: number
  stableThreshold: number
  waitWhileBusy?: boolean
  keepPending?: boolean
}

export interface BrowserControl {
  readonly tabId: string | undefined
  check(): void
  call(command: BrowserCommand): Promise<BrowserResponse>
  open(firstOpen: FirstOpenOptions | null | undefined): Promise<void>
  observe(prior?: PageFrame | null, expectChange?: boolean): Promise<BrowserResponse>
}

export interface HumanControlError extends Error {
  readonly human: true
}

export type JevReply = DecisionReply

const limits = DESKTOP.work.browserControl.jev
const manual = (): HumanControlError => Object.assign(Error('用户已接管或需要人工验证。'), { human: true as const })
const takeoverPattern = /User has control|控制权|selected tab changed|tab closed/i
const transientSnapshotPattern = /navigation|context|loading|snapshot|tab or control changed/i

export const isHumanError = (error: unknown): error is HumanControlError =>
  typeof error === 'object' && error !== null && 'human' in error && error.human === true

export const actionTitles: Readonly<Record<string, string>> = {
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
}: BrowserControlOptions): BrowserControl {
  let currentTab = tabId

  function check(): void {
    signal.throwIfAborted()
    if (!canApprove()) throw manual()
  }

  async function call(command: BrowserCommand): Promise<BrowserResponse> {
    check()
    if (currentTab) command.tabId = currentTab
    let r: BrowserResponse
    try { r = await dispatch(command, signal) }
    catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (takeoverPattern.test(msg)) throw manual()
      throw e
    }
    check()
    if (r.control?.owner === 'human' || (currentTab && r.tabId && currentTab !== r.tabId)) throw manual()
    currentTab ??= r.tabId
    if (!currentTab) throw Error('没有可用标签页。')
    return r
  }

  async function open(firstOpen: FirstOpenOptions | null | undefined): Promise<void> {
    if (!firstOpen) return
    const opened = await call({
      operation: 'open',
      url: firstOpen.url,
      dock: true,
      reuseExistingTab: firstOpen.reuseExistingTab ?? Boolean(currentTab),
      ...(firstOpen.keepTab ? { keepTab: true } : {}),
    })
    if (!opened.tabId) throw Error('浏览器没有返回标签页。')
    currentTab = opened.tabId
  }

  async function observe(prior?: PageFrame | null, expectChange = false): Promise<BrowserResponse> {
    const priorSig = prior ? frameSignature(prior) : ''
    const budget = expectChange ? changeBudgetMs : limits.settleMs
    const end = performance.now() + budget
    let last: BrowserResponse | undefined
    let stableSig = ''
    let stableCount = 0
    let firstPoll = true
    do {
      let r: BrowserResponse | undefined
      try {
        const settle = expectChange && firstPoll ? { settle: { quietMs: limits.settleQuietMs, maxMs: budget } } : {}
        firstPoll = false
        r = await call({ operation: 'snapshot', localControls: true, ...settle })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (isHumanError(e) || signal.aborted || !transientSnapshotPattern.test(msg)) throw e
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
