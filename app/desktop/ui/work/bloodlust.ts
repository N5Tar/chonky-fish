export const BLOODLUST_TEXT = '🔥 嗜血已开启 · 全团进入爆发阶段'
export const BLOODLUST_NORMAL_MS = 2300
export const BLOODLUST_REDUCED_MOTION_MS = 1800

const BURST_PARTS = ['bloodlust-halo', 'bloodlust-ring', 'bloodlust-ring is-outer', 'bloodlust-sweep'] as const
const SPARK_COUNT = 8

export interface BloodlustElement<TNode = unknown> {
  className: string
  textContent: string | null
  setAttribute(name: string, value: string): void
  append(...nodes: (TNode | string)[]): void
  remove(): void
}

export interface BloodlustDocument<TElement extends BloodlustElement<TElement> = HTMLElement> {
  readonly body: { append(...nodes: (TElement | string)[]): void } | null
  createElement(tag: string): TElement
}

export interface BloodlustWindow {
  matchMedia?(query: string): { readonly matches: boolean }
}

export interface BloodlustOptions<
  TTimer = ReturnType<typeof setTimeout>,
  TElement extends BloodlustElement<TElement> = HTMLElement,
> {
  readonly document?: BloodlustDocument<TElement>
  readonly window?: BloodlustWindow
  readonly setTimer?: (callback: () => void, ms: number) => TTimer
  readonly clearTimer?: (timer: TTimer) => void
  readonly normalMs?: number
  readonly reducedMotionMs?: number
}

export interface BloodlustEffect {
  trigger(threadId?: string | null): boolean
  clear(threadId?: string | null): void
  dispose(): void
}

function bindBloodlust<E extends BloodlustElement<E>, TTimer>(
  targetDoc: BloodlustDocument<E> | undefined,
  win: BloodlustWindow | undefined,
  setTimer: (callback: () => void, ms: number) => TTimer,
  clearTimer: (timer: TTimer) => void,
  normalMs: number,
  reducedMotionMs: number,
): BloodlustEffect {
  let overlay: E | null = null
  let timer: TTimer | null = null
  let activeThreadId: string | null = null

  function cleanup(): void {
    if (timer !== null) {
      clearTimer(timer)
      timer = null
    }
    if (overlay) {
      overlay.remove()
      overlay = null
    }
    activeThreadId = null
  }

  function trigger(threadId?: string | null): boolean {
    const body = targetDoc?.body
    if (!targetDoc || !body) return false
    cleanup()
    const reduced = Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
    const root = targetDoc.createElement('div')
    root.className = 'bloodlust-overlay'
    if (reduced) root.setAttribute('data-reduced-motion', 'true')
    const edge = targetDoc.createElement('div')
    edge.className = 'bloodlust-edge'
    edge.setAttribute('aria-hidden', 'true')
    const stage = targetDoc.createElement('div')
    stage.className = 'bloodlust-stage'
    const burst = targetDoc.createElement('div')
    burst.className = 'bloodlust-burst'
    burst.setAttribute('aria-hidden', 'true')
    for (const className of BURST_PARTS) {
      const part = targetDoc.createElement('span')
      part.className = className
      burst.append(part)
    }
    for (let i = 0; i < SPARK_COUNT; i++) {
      const spark = targetDoc.createElement('i')
      spark.className = 'bloodlust-spark'
      burst.append(spark)
    }
    const banner = targetDoc.createElement('div')
    banner.className = 'bloodlust-banner'
    banner.setAttribute('role', 'status')
    banner.setAttribute('aria-live', 'polite')
    banner.setAttribute('aria-atomic', 'true')
    banner.textContent = BLOODLUST_TEXT
    stage.append(burst, banner)
    root.append(edge, stage)
    body.append(root)
    overlay = root
    activeThreadId = threadId ?? null
    timer = setTimer(cleanup, reduced ? reducedMotionMs : normalMs)
    return true
  }

  function clear(threadId?: string | null): void {
    if (threadId === undefined || activeThreadId === (threadId ?? null)) cleanup()
  }

  return { trigger, clear, dispose: cleanup }
}

export function createBloodlustEffect<
  TTimer = ReturnType<typeof setTimeout>,
  TElement extends BloodlustElement<TElement> = HTMLElement,
>(
  options: BloodlustOptions<TTimer, TElement> = {},
): BloodlustEffect {
  const win = options.window ?? globalThis.window
  const normalMs = options.normalMs ?? BLOODLUST_NORMAL_MS
  const reducedMotionMs = options.reducedMotionMs ?? BLOODLUST_REDUCED_MOTION_MS
  const withTimers = <E extends BloodlustElement<E>>(doc: BloodlustDocument<E> | undefined): BloodlustEffect =>
    options.setTimer && options.clearTimer
      ? bindBloodlust(doc, win, options.setTimer, options.clearTimer, normalMs, reducedMotionMs)
      : bindBloodlust(doc, win, (cb, ms) => setTimeout(cb, ms), id => { clearTimeout(id) }, normalMs, reducedMotionMs)
  return options.document ? withTimers(options.document) : withTimers<HTMLElement>(globalThis.document)
}
