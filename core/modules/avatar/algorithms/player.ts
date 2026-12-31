/**
 * Avatar playback. The caller owns the clock and passes `now` in milliseconds.
 * `dueAt` is an absolute time on that same clock. One `tick` never skips a frame.
 */
export type AvatarPhase = 'paused' | 'resting' | 'playing' | 'holding'

export interface AvatarFrameSpec {
  readonly durationMs: number
  readonly file?: string
  readonly sha256?: string
}

export interface AvatarActionSpec {
  readonly name: string
  readonly frames: readonly number[]
  readonly weight: number
  readonly minLoops: number
  readonly maxLoops: number
}

export interface AvatarAsset {
  readonly idleFrame: number
  readonly waitMinMs: number
  readonly waitMaxMs: number
  readonly playbackRate: number
  readonly frames: readonly AvatarFrameSpec[]
  readonly actions: readonly AvatarActionSpec[]
}

export interface AvatarSnapshot {
  readonly phase: AvatarPhase
  readonly frame: number
  readonly dueAt: number | null
}

export interface AvatarPlayerOptions {
  readonly asset: AvatarAsset
  readonly random?: () => number
}

export interface AvatarPlayer {
  resume(now: number): AvatarSnapshot
  pause(): AvatarSnapshot
  tick(now: number): AvatarSnapshot
  hold(name: string, now: number): AvatarSnapshot
  release(now: number): AvatarSnapshot
}

function integer(random: () => number, min: number, max: number): number {
  return min + Math.floor(random() * (max - min + 1))
}

export function createAvatarPlayer({ asset, random = Math.random }: AvatarPlayerOptions): AvatarPlayer {
  let phase: AvatarPhase = 'paused'
  let frame = asset.idleFrame
  let dueAt: number | null = null
  let action: AvatarActionSpec | null = null
  let position = 0
  let loops = 0

  const actions = asset.actions
  const frames = asset.frames
  const idleFrame = asset.idleFrame
  const playbackRate = asset.playbackRate
  const waitMinMs = asset.waitMinMs
  const waitMaxMs = asset.waitMaxMs
  const frameDurations = frames.map(item => item.durationMs / playbackRate)
  const actionsByName = new Map<string, AvatarActionSpec>()
  for (const item of actions) {
    if (!actionsByName.has(item.name)) actionsByName.set(item.name, item)
  }
  interface ActionPool { readonly pool: readonly AvatarActionSpec[]; readonly total: number; readonly last: AvatarActionSpec }
  const buildPool = (excluded: string | null): ActionPool => {
    const choices = excluded === null ? actions : actions.filter(item => item.name !== excluded)
    const pool = choices.length ? choices : actions
    let total = 0
    for (const item of pool) total += item.weight
    return { pool, total, last: pool[pool.length - 1] }
  }
  const initialPool = buildPool(null)
  const poolsByPrevious = new Map<string, ActionPool>()
  for (const item of actions) {
    if (!poolsByPrevious.has(item.name)) poolsByPrevious.set(item.name, buildPool(item.name))
  }
  let currentPool: ActionPool = initialPool

  const snapshot = (): AvatarSnapshot => ({ phase, frame, dueAt })

  function beginRest(now: number): AvatarSnapshot {
    phase = 'resting'
    frame = idleFrame
    action = null
    dueAt = now + integer(random, waitMinMs, waitMaxMs)
    return snapshot()
  }

  function beginAction(next: AvatarActionSpec, now: number, holding: boolean): AvatarSnapshot {
    action = next
    currentPool = poolsByPrevious.get(next.name) ?? initialPool
    position = 0
    loops = holding ? 0 : integer(random, next.minLoops, next.maxLoops)
    phase = holding ? 'holding' : 'playing'
    frame = next.frames[0]
    dueAt = now + frameDurations[frame]
    return snapshot()
  }

  function pickAction(): AvatarActionSpec {
    const { pool, total, last } = currentPool
    let pick = random() * total
    for (let i = 0; i < pool.length; i++) {
      const item = pool[i]
      pick -= item.weight
      if (pick < 0) return item
    }
    return last
  }

  function advance(now: number): AvatarSnapshot {
    if (phase === 'resting' || !action) return beginAction(pickAction(), now, false)
    const actionFrames = action.frames
    if (position + 1 < actionFrames.length) {
      position += 1
      frame = actionFrames[position]
      dueAt = now + frameDurations[frame]
      return snapshot()
    }
    if (phase === 'holding' || loops > 1) {
      if (phase === 'playing') loops -= 1
      position = 0
      frame = actionFrames[0]
      dueAt = now + frameDurations[frame]
      return snapshot()
    }
    return beginRest(now)
  }

  return {
    resume(now: number) { return beginRest(now) },
    pause() {
      phase = 'paused'
      frame = asset.idleFrame
      dueAt = null
      action = null
      return snapshot()
    },
    tick(now: number) {
      if (phase === 'paused' || dueAt == null || now < dueAt) return snapshot()
      return advance(now)
    },
    hold(name: string, now: number) {
      const next = actionsByName.get(name)
      if (!next) throw new TypeError('Unknown avatar action')
      return beginAction(next, now, true)
    },
    release(now: number) {
      if (phase === 'resting' || phase === 'paused') return snapshot()
      return beginRest(now)
    },
  }
}
