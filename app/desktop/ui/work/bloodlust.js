export const BLOODLUST_TEXT = '🔥 嗜血已开启 · 全团进入爆发阶段'
export const BLOODLUST_NORMAL_MS = 2300
export const BLOODLUST_REDUCED_MOTION_MS = 1800

const BURST_PARTS = ['bloodlust-halo', 'bloodlust-ring', 'bloodlust-ring is-outer', 'bloodlust-sweep']
const SPARK_COUNT = 8

export function createBloodlustEffect({
  document: doc = globalThis.document,
  window: win = globalThis.window,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  normalMs = BLOODLUST_NORMAL_MS,
  reducedMotionMs = BLOODLUST_REDUCED_MOTION_MS,
} = {}) {
  let overlay = null
  let timer = null
  let activeThreadId = null

  function cleanup() {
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

  function trigger(threadId) {
    if (!doc?.body) return false
    cleanup()
    const reduced = !!win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
    const root = doc.createElement('div')
    root.className = 'bloodlust-overlay'
    if (reduced) root.setAttribute('data-reduced-motion', 'true')
    const edge = doc.createElement('div')
    edge.className = 'bloodlust-edge'
    edge.setAttribute('aria-hidden', 'true')
    const stage = doc.createElement('div')
    stage.className = 'bloodlust-stage'
    const burst = doc.createElement('div')
    burst.className = 'bloodlust-burst'
    burst.setAttribute('aria-hidden', 'true')
    for (const className of BURST_PARTS) {
      const part = doc.createElement('span')
      part.className = className
      burst.append(part)
    }
    for (let i = 0; i < SPARK_COUNT; i++) {
      const spark = doc.createElement('i')
      spark.className = 'bloodlust-spark'
      burst.append(spark)
    }
    const banner = doc.createElement('div')
    banner.className = 'bloodlust-banner'
    banner.setAttribute('role', 'status')
    banner.setAttribute('aria-live', 'polite')
    banner.setAttribute('aria-atomic', 'true')
    banner.textContent = BLOODLUST_TEXT
    stage.append(burst, banner)
    root.append(edge, stage)
    doc.body.append(root)
    overlay = root
    activeThreadId = threadId ?? null
    timer = setTimer(cleanup, reduced ? reducedMotionMs : normalMs)
    return true
  }

  function clear(threadId) {
    if (threadId === undefined || activeThreadId === (threadId ?? null)) cleanup()
  }

  return { trigger, clear, dispose: cleanup }
}
