// Adapted from T3 Code VoiceLevelLine.tsx (MIT). See ../T3-LICENSE.txt.
export interface VoiceBar {
  readonly x: number
  readonly y: number
  readonly size: number
  readonly opacity: number
}

const lift = (level: number): number => Math.min(1, Math.max(0, level) * 2.5) ** 0.75

export function voiceBars(
  history: readonly number[],
  width: number,
  height: number,
  reduced: boolean,
): VoiceBar[] {
  const count = Math.max(1, Math.floor((width + 3) / 5))
  const current = lift(history.at(-1) || 0)
  return Array.from({ length: count }, (_, index) => {
    const level = reduced ? 0.4 : lift(history[history.length - count + index] || 0)
    const size = Math.max(2, level * height)
    return { x: index * 5, y: (height - size) / 2, size, opacity: reduced ? 0.3 + current * 0.6 : 0.4 + level * 0.6 }
  })
}
