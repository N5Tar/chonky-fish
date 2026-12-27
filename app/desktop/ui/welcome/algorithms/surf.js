// Follow the original eight poses from the horizon into the foreground.
// Sample the run by elapsed time so slow frames never queue up.
const unit = x => Math.max(0, Math.min(1, x))
const smooth = x => x * x * (3 - 2 * x)

export function surfFrame(elapsed, readyAt, timings, reduced) {
  const end = readyAt == null ? -Infinity : elapsed - Math.max(timings.minLoadingMs, readyAt)
  const fade = unit((end - (reduced ? 0 : 710)) / timings.fadeOutMs)
  // The run can loop indefinitely. Only a ready workspace cues the final leap.
  const leap = smooth(unit(end / 300))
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
    spray: reduced ? 0 : Math.sin(Math.PI * unit((end - 136) / 258)) ** 2,
    fade,
    finished: fade === 1,
  }
}

export function surfStage(width, height, ratio) {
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
export const horizon = { y: 494, slope: 0.109 }

export const cloudOverlap = 96

// Slide full-size copies of the sky left at a constant speed, including
// across the wrap. The feathered leading edge overlaps the previous copy.
export function cloudDrift(elapsed) {
  const period = 1600 - cloudOverlap
  const offset = (elapsed * 48 / 1000) % period
  const positions = []
  for (let x = -offset - period; x < 1600; x += period) {
    if (x > -1600) positions.push(x)
  }
  return positions
}

// Swells travel towards the viewer. Perspective increases their spacing,
// lift and sideways motion with distance from the horizon.
export function waveBands(elapsed) {
  const t = elapsed / 1000
  const step = 4
  // Overlap adjacent rows to cover antialiased edges at fractional scales.
  const sourceHeight = step + 2
  const bands = []
  let y = 0
  for (let source = 0; source < 900 - horizon.y; source += step) {
    const depth = source + step
    const phase = Math.sqrt(depth)
    const swell = phase * 1.52 - t * 3.1
    const ripple = phase * 3.45 - t * 4.7
    const next = depth * (1.026 + 0.019 * Math.sin(swell) + 0.007 * Math.sin(ripple))
    const drift = depth * 0.017
    bands.push({
      source, sourceHeight, x: drift * (Math.cos(swell) - 1), y,
      width: 1600 + 2 * drift, height: (next - y) * sourceHeight / step,
    })
    y = next
  }
  return bands
}

// Ballistic water beads left by the last two footfalls. Stable seeds avoid
// flicker and the trail stays bounded even while a large project is opening.
export function footSpray(pose) {
  const drops = []
  for (let trail = 0; trail < 2; trail++) {
    const age = (pose.step % 1 + trail) / 2
    const foot = (Math.floor(pose.step) - trail) % 2 === 0 ? 1 : -1
    for (let i = 0; i < 34; i++) {
      const side = i % 2 ? 1 : -1
      const speed = 0.18 + (i * 37 % 31) / 40
      const y = (0.93 * age - 0.22 - (i * 7 % 19) / 31) * age
      if (y > 0) continue
      drops.push({
        x: (0.05 * foot + side * speed * age - 0.32 * age) * pose.size,
        y: y * pose.size,
        radius: (0.003 + (i % 6) * 0.0024) * pose.size,
        opacity: 0.94 * (1 - age),
      })
    }
  }
  return drops
}

// The foam trails away from the runner towards the horizon.
export function wakeFoam(pose) {
  const foam = []
  const progress = pose.step / 3
  for (let i = 0; i < 88; i++) {
    const age = (i / 88 + progress) % 1
    const size = pose.size * (1 - age)
    const x = -pose.size * (age * 1.14 - 0.54 * age ** 3)
    const y = -pose.size * (0.23 * age + 0.06 * Math.sin(3 * age))
    const spread = 0.045 + 0.34 * age + 0.08 * Math.sin(8 * age)
    const side = i % 2 ? 1 : -1
    const jitter = size * Math.sin(i * 53) * 0.017
    foam.push({
      x: x + size * side * spread,
      y: y + size * side * spread * 0.22 + jitter,
      radius: size * (0.012 + 0.024 * Math.sin(9 * i) ** 2),
      opacity: (1 - age) * (0.46 + 0.4 * Math.cos(i * 13) ** 2),
    })
  }
  return foam
}

export function foamLine(span, progress, layer) {
  const points = []
  const rise = progress * 1570 - 360 - layer * 42
  for (let i = 0; i <= 96; i++) {
    const u = i / 96
    const angle = u * 7 + progress * 4 - layer * 0.65
    const crest = 78 * Math.sin(angle) + 29 * Math.sin(2.5 * angle) + 5 * Math.cos(9 * angle)
    points.push([u * span, 900 - rise + crest + (0.5 - u) * 275])
  }
  return points
}

export function sunGlints(span, elapsed) {
  const lights = []
  for (let i = 0; i < 54; i++) {
    const pulse = Math.max(0, Math.sin(i * 17 + elapsed / (215 + i))) ** 10
    if (pulse < 0.03) continue
    const x = (i * 37 % 53) / 53
    const depth = (i * 17 % 29) / 29
    lights.push([x * span, 520 + x * 140 + depth * 225, pulse * (5 + i % 11)])
  }
  return lights
}
