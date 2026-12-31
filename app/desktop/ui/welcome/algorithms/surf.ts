import type { WelcomeTimings } from './choreography.ts'

export interface SurfPose {
  readonly frame: number
  readonly step: number
  readonly x: number
  readonly foot: number
  readonly size: number
  readonly lift: number
  readonly closeUp: boolean
  readonly spray: number
  readonly fade: number
  readonly finished: boolean
}

export interface SurfStage {
  readonly pixels: readonly [number, number]
  readonly span: number
  readonly art: readonly [number, number, number, number]
}

export interface WaveBand {
  readonly source: number
  readonly sourceHeight: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface WaterParticle {
  readonly x: number
  readonly y: number
  readonly radius: number
  readonly opacity: number
}

export type FoamPoint = readonly [number, number]
export type SunGlint = readonly [number, number, number]

// Follow the original eight poses from the horizon into the foreground.
// Sample the run by elapsed time so slow frames never queue up.
const unit = (x: number): number => Math.max(0, Math.min(1, x))
const smooth = (x: number): number => x * x * (3 - 2 * x)

export const REVEAL_DELAY_MS = 360
export const LEAP_MS = 300
export const STAGE_HEIGHT = 900
export const MOTION_STEP_MS = 17
const RUNNER_FOOT_OFFSET = 0.98
const SPRAY_START_MS = 170
const SPRAY_DURATION_MS = REVEAL_DELAY_MS - SPRAY_START_MS

export type SurfMotionFrame = readonly [frame: number, x: number, top: number, size: number]

export interface SurfMotion {
  readonly stepMs: number
  readonly frames: readonly SurfMotionFrame[]
}

const round6 = (value: number): number => Math.round(value * 1e6) / 1e6 || 0

export function runnerTop(size: number, lift: number): number {
  return -size * (RUNNER_FOOT_OFFSET + lift)
}

export function surfMotion(
  durationMs: number,
  timings: WelcomeTimings,
  stepMs = MOTION_STEP_MS,
): SurfMotion {
  const count = 1 + Math.ceil(durationMs / stepMs)
  const frames: SurfMotionFrame[] = new Array(count)
  for (let i = 0; i < count; i += 1) {
    const pose = surfFrame(i * stepMs, null, timings, false)
    frames[i] = [
      pose.frame,
      round6(pose.x),
      round6((pose.foot + runnerTop(pose.size, pose.lift)) / STAGE_HEIGHT),
      round6(pose.size / STAGE_HEIGHT),
    ]
  }
  return { stepMs, frames }
}

export function surfFrame(
  elapsed: number,
  readyAt: number | null | undefined,
  timings: WelcomeTimings,
  reduced: boolean,
): SurfPose {
  const end = readyAt == null ? -Infinity : elapsed - Math.max(timings.minLoadingMs, readyAt)
  const fade = unit((end - (reduced ? 0 : REVEAL_DELAY_MS)) / timings.fadeOutMs)
  // The run can loop indefinitely. Only a ready workspace cues the final leap.
  const leap = smooth(unit(end / LEAP_MS))
  const approach = 1 - (1 - unit(elapsed / 1300)) ** 2
  const step = elapsed / 272
  const hop = Math.max(0, Math.sin(Math.PI * (step % 1 - 0.22)))
  return {
    frame: Math.floor(step * 4) % 8,
    step,
    x: 0.3 + 0.23 * approach + 0.034 * Math.sin(elapsed / 670) + 0.11 * leap,
    foot: 597 + 145 * approach + 90 * leap,
    size: 165 + 320 * approach + 196 * leap,
    lift: hop * 0.069 + 0.105 * Math.sin(Math.PI * leap),
    closeUp: reduced || leap >= 0.92,
    spray: reduced ? 0 : Math.sin(Math.PI * unit((end - SPRAY_START_MS) / SPRAY_DURATION_MS)) ** 2,
    fade,
    finished: fade === 1,
  }
}

export function surfStage(width: number, height: number, ratio?: number): SurfStage {
  const scale = Math.min(ratio || 1, 2, 2160 / width, 1440 / height)
  const span = 900 * width / height
  const artWidth = Math.max(1600, span)
  const artHeight = artWidth * 9 / 16
  return {
    pixels: [Math.round(width * scale), Math.round(height * scale)],
    span,
    // Keep the eyes in frame when a tall window crops either side of the painting.
    art: [(span - artWidth) * 0.665, (900 - artHeight) * 0.32, artWidth, artHeight],
  }
}

// Start just below the sloping shoreline in the 1600 × 900 painting.
export const horizon = { y: 494, slope: 0.109 } as const
export const cloudOverlap = 96

const CLOUD_PERIOD = 1600 - cloudOverlap

// Slide full-size copies of the sky left at a constant speed, including
// across the wrap. The feathered leading edge overlaps the previous copy.
export function cloudDrift(elapsed: number): number[] {
  const offset = (elapsed * 48 / 1000) % CLOUD_PERIOD
  const positions: number[] = []
  for (let x = -offset - CLOUD_PERIOD; x < 1600; x += CLOUD_PERIOD) {
    if (x > -1600) positions.push(x)
  }
  return positions
}

const WAVE_STEP = 4
const WAVE_SOURCE_HEIGHT = WAVE_STEP + 2
const WAVE_COUNT = Math.ceil((900 - horizon.y) / WAVE_STEP)
const WAVE_SOURCE = new Float64Array(WAVE_COUNT)
const WAVE_DEPTH = new Float64Array(WAVE_COUNT)
const WAVE_PHASE_SWELL = new Float64Array(WAVE_COUNT)
const WAVE_PHASE_RIPPLE = new Float64Array(WAVE_COUNT)
const WAVE_DRIFT = new Float64Array(WAVE_COUNT)
const WAVE_WIDTH = new Float64Array(WAVE_COUNT)
for (let i = 0; i < WAVE_COUNT; i += 1) {
  const source = i * WAVE_STEP
  const depth = source + WAVE_STEP
  const phase = Math.sqrt(depth)
  const drift = depth * 0.017
  WAVE_SOURCE[i] = source
  WAVE_DEPTH[i] = depth
  WAVE_PHASE_SWELL[i] = phase * 1.52
  WAVE_PHASE_RIPPLE[i] = phase * 3.45
  WAVE_DRIFT[i] = drift
  WAVE_WIDTH[i] = 1600 + 2 * drift
}

// Swells travel towards the viewer. Perspective increases their spacing,
// lift and sideways motion with distance from the horizon.
export function waveBands(elapsed: number): WaveBand[] {
  const t = elapsed / 1000
  const tSwell = t * 3.1
  const tRipple = t * 4.7
  const bands: WaveBand[] = new Array(WAVE_COUNT)
  let y = 0
  for (let i = 0; i < WAVE_COUNT; i += 1) {
    const swell = WAVE_PHASE_SWELL[i] - tSwell
    const ripple = WAVE_PHASE_RIPPLE[i] - tRipple
    const next = WAVE_DEPTH[i] * (1.026 + 0.019 * Math.sin(swell) + 0.007 * Math.sin(ripple))
    bands[i] = {
      source: WAVE_SOURCE[i],
      sourceHeight: WAVE_SOURCE_HEIGHT,
      x: WAVE_DRIFT[i] * (Math.cos(swell) - 1),
      y,
      width: WAVE_WIDTH[i],
      height: (next - y) * 1.5,
    }
    y = next
  }
  return bands
}

const SPRAY_PER_TRAIL = 34
const SPRAY_SIDE = new Float64Array(SPRAY_PER_TRAIL)
const SPRAY_SPEED = new Float64Array(SPRAY_PER_TRAIL)
const SPRAY_DROP = new Float64Array(SPRAY_PER_TRAIL)
const SPRAY_RADIUS = new Float64Array(SPRAY_PER_TRAIL)
for (let i = 0; i < SPRAY_PER_TRAIL; i += 1) {
  SPRAY_SIDE[i] = i % 2 ? 1 : -1
  SPRAY_SPEED[i] = 0.18 + (i * 37 % 31) / 40
  SPRAY_DROP[i] = (i * 7 % 19) / 31
  SPRAY_RADIUS[i] = 0.003 + (i % 6) * 0.0024
}

// Ballistic water beads left by the last two footfalls. Stable seeds avoid
// flicker and the trail stays bounded even while a large project is opening.
export function footSpray(pose: Pick<SurfPose, 'step' | 'size'>): WaterParticle[] {
  const drops: WaterParticle[] = []
  const size = pose.size
  const stepMod = pose.step % 1
  const stepFloor = Math.floor(pose.step)
  for (let trail = 0; trail < 2; trail += 1) {
    const age = (stepMod + trail) / 2
    const foot = (stepFloor - trail) % 2 === 0 ? 1 : -1
    const base = 0.93 * age - 0.22
    const footShift = 0.05 * foot
    const drag = 0.32 * age
    const opacity = 0.94 * (1 - age)
    for (let i = 0; i < SPRAY_PER_TRAIL; i += 1) {
      const y = (base - SPRAY_DROP[i]) * age
      if (y > 0) continue
      drops.push({
        x: (footShift + SPRAY_SIDE[i] * SPRAY_SPEED[i] * age - drag) * size,
        y: y * size,
        radius: SPRAY_RADIUS[i] * size,
        opacity,
      })
    }
  }
  return drops
}

const WAKE_COUNT = 88
const WAKE_OFFSET = new Float64Array(WAKE_COUNT)
const WAKE_SIDE = new Float64Array(WAKE_COUNT)
const WAKE_JITTER = new Float64Array(WAKE_COUNT)
const WAKE_RADIUS = new Float64Array(WAKE_COUNT)
const WAKE_OPACITY = new Float64Array(WAKE_COUNT)
for (let i = 0; i < WAKE_COUNT; i += 1) {
  WAKE_OFFSET[i] = i / WAKE_COUNT
  WAKE_SIDE[i] = i % 2 ? 1 : -1
  WAKE_JITTER[i] = Math.sin(i * 53)
  WAKE_RADIUS[i] = 0.012 + 0.024 * Math.sin(9 * i) ** 2
  WAKE_OPACITY[i] = 0.46 + 0.4 * Math.cos(i * 13) ** 2
}

// The foam trails away from the runner towards the horizon.
export function wakeFoam(pose: Pick<SurfPose, 'step' | 'size'>): WaterParticle[] {
  const foam: WaterParticle[] = new Array(WAKE_COUNT)
  const progress = pose.step / 3
  const poseSize = pose.size
  for (let i = 0; i < WAKE_COUNT; i += 1) {
    const age = (WAKE_OFFSET[i] + progress) % 1
    const size = poseSize * (1 - age)
    const x = -poseSize * (age * 1.14 - 0.54 * age ** 3)
    const y = -poseSize * (0.23 * age + 0.06 * Math.sin(3 * age))
    const spread = 0.045 + 0.34 * age + 0.08 * Math.sin(8 * age)
    const lateral = size * WAKE_SIDE[i] * spread
    foam[i] = {
      x: x + lateral,
      y: y + lateral * 0.22 + size * WAKE_JITTER[i] * 0.017,
      radius: size * WAKE_RADIUS[i],
      opacity: (1 - age) * WAKE_OPACITY[i],
    }
  }
  return foam
}

const FOAM_SEGMENTS = 96
const FOAM_POINTS = FOAM_SEGMENTS + 1
const FOAM_U = new Float64Array(FOAM_POINTS)
const FOAM_U7 = new Float64Array(FOAM_POINTS)
const FOAM_SLOPE = new Float64Array(FOAM_POINTS)
for (let i = 0; i < FOAM_POINTS; i += 1) {
  const u = i / FOAM_SEGMENTS
  FOAM_U[i] = u
  FOAM_U7[i] = u * 7
  FOAM_SLOPE[i] = (0.5 - u) * 275
}

export function foamLine(span: number, progress: number, layer: number): FoamPoint[] {
  const points: FoamPoint[] = []
  const rise = progress * 1570 - 360 - layer * 42
  const shift = progress * 4 - layer * 0.65
  const baseY = 900 - rise
  for (let i = 0; i < FOAM_POINTS; i += 1) {
    const angle = FOAM_U7[i] + shift
    const crest = 78 * Math.sin(angle) + 29 * Math.sin(2.5 * angle) + 5 * Math.cos(9 * angle)
    points.push([FOAM_U[i] * span, baseY + crest + FOAM_SLOPE[i]])
  }
  return points
}

const GLINT_COUNT = 54
const GLINT_PHASE = new Float64Array(GLINT_COUNT)
const GLINT_PERIOD = new Float64Array(GLINT_COUNT)
const GLINT_X = new Float64Array(GLINT_COUNT)
const GLINT_Y = new Float64Array(GLINT_COUNT)
const GLINT_AMP = new Float64Array(GLINT_COUNT)
for (let i = 0; i < GLINT_COUNT; i += 1) {
  const x = (i * 37 % 53) / 53
  const depth = (i * 17 % 29) / 29
  GLINT_PHASE[i] = i * 17
  GLINT_PERIOD[i] = 215 + i
  GLINT_X[i] = x
  GLINT_Y[i] = 520 + x * 140 + depth * 225
  GLINT_AMP[i] = 5 + i % 11
}

export function sunGlints(span: number, elapsed: number): SunGlint[] {
  const lights: SunGlint[] = []
  for (let i = 0; i < GLINT_COUNT; i += 1) {
    const pulse = Math.max(0, Math.sin(GLINT_PHASE[i] + elapsed / GLINT_PERIOD[i])) ** 10
    if (pulse < 0.03) continue
    lights.push([GLINT_X[i] * span, GLINT_Y[i], pulse * GLINT_AMP[i]])
  }
  return lights
}
