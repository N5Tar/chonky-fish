export interface BrowserSettleOptions {
  quietMs: number
  maxMs: number
}

export interface ViewportLimits {
  readonly minDimension: number
  readonly maxDimension: number
  readonly maxArea: number
  readonly presets: Readonly<Record<string, readonly number[]>>
}

export interface BrowserViewportInput {
  readonly mode?: string
  readonly preset?: string
  readonly orientation?: string
  readonly width?: number
  readonly height?: number
}

export type BrowserViewport =
  | { readonly mode: 'fill' }
  | { readonly mode: 'preset'; readonly preset: string; readonly width: number; readonly height: number }
  | { readonly mode: 'freeform'; readonly width: number; readonly height: number }

// Same size and orientation semantics as T3 Code's resolvePreviewViewport.
export function browserViewport({ mode, preset, orientation, width, height }: BrowserViewportInput, limits: ViewportLimits): BrowserViewport {
  if (mode === 'fill') return { mode }
  if (mode === 'preset') {
    if (typeof preset !== 'string' || !Object.hasOwn(limits.presets, preset)) throw Error('Unknown viewport preset')
    const [w, h] = limits.presets[preset]
    const swap = (orientation === 'landscape' && h > w) || (orientation === 'portrait' && w > h)
    return { mode, preset, width: swap ? h : w, height: swap ? w : h }
  }
  if (mode !== 'freeform' || width == null || height == null ||
    ![width, height].every(n => Number.isInteger(n) && n >= limits.minDimension && n <= limits.maxDimension) ||
    width * height > limits.maxArea) {
    throw Error('Invalid viewport dimensions')
  }
  return { mode, width, height }
}
