// T3 Code · lib/readableSyntaxTheme.ts (MIT, see ../../T3-LICENSE.txt).
// Darken the Pierre light palette without merging its paired syntax colors.
import type { Theme, ThemeSyntaxSettings } from '@pierre/highlights'

const stronger = new Set(['#1ca1c7', '#636363', '#1a85d4'])
const BG_LUM = 0.69 + 0.05
const HEX = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i
const LUM = Float64Array.from({ length: 256 }, (_, channel) => {
  const value = channel / 255
  return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
})

function readable(color: string): string {
  const match = HEX.exec(color)
  if (!match) return color
  const minimum = stronger.has(color.toLowerCase()) ? 6 : 4.5
  const packed = parseInt(match[1], 16)
  let r = (packed >> 16) & 255
  let g = (packed >> 8) & 255
  let b = packed & 255
  while (BG_LUM / (0.2126 * LUM[r] + 0.7152 * LUM[g] + 0.0722 * LUM[b] + 0.05) < minimum) {
    r = (r * 0.96) | 0
    g = (g * 0.96) | 0
    b = (b * 0.96) | 0
  }
  return '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1) + (match[2] || '')
}

export function readableSyntaxTheme<T extends Theme>(theme: T): T {
  const syntax: Record<string, string | ThemeSyntaxSettings> = {}
  for (const [scope, style] of Object.entries(theme.style.syntax ?? {})) {
    syntax[scope] = typeof style === 'string'
      ? readable(style)
      : style.color ? { ...style, color: readable(style.color) } : style
  }
  return { ...theme, name: 't3-light', style: { ...theme.style, syntax } }
}
