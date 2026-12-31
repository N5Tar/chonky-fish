// T3 Code htmlRenderFrameHeight and HtmlRenderDialog zoom (MIT, see ../../T3-LICENSE.txt).
interface VisualLayoutConfig {
  readonly minHeight: number
  readonly maxHeight: number
  readonly zoomMin: number
  readonly zoomMax: number
  readonly zoomStep: number
}

interface VisualPreviewViewport {
  readonly viewportHeight: number
}

export interface VisualZoomState {
  readonly smaller: number
  readonly larger: number
  readonly percent: string
}

declare const __VISUAL_LAYOUT__: VisualLayoutConfig
declare const __VISUAL_PREVIEW__: VisualPreviewViewport

const { minHeight, maxHeight, zoomMin, zoomMax, zoomStep } = __VISUAL_LAYOUT__
const VIEWPORT_HEIGHT_RULE = /(?:min-)?(?:height|block-size)\s*:\s*100(?:[dls]?vh|vb)\b/i

// Legacy dashboards sometimes size the body to 100vh. Growing the iframe
// to fit that body plus the viewer gutter would trigger an endless resize.
export function visualHeight(measured: number, viewportSized: boolean): number {
  if (viewportSized) return __VISUAL_PREVIEW__.viewportHeight
  return Math.max(minHeight, Math.min(maxHeight, Math.ceil(measured)))
}

export function usesViewportHeight(html: string): boolean {
  return VIEWPORT_HEIGHT_RULE.test(html)
}

export function visualZoom(scale: number): VisualZoomState {
  return {
    smaller: Math.max(zoomMin, scale - zoomStep),
    larger: Math.min(zoomMax, scale + zoomStep),
    percent: Math.round(scale * 100) + '%',
  }
}
