// T3 places the tooltip 4px above the trigger, reserving 5px at window edges.
export interface TooltipRect {
  readonly left: number
  readonly top: number
  readonly bottom: number
  readonly width: number
  readonly height: number
}

export interface TooltipPlacement {
  readonly side: 'top' | 'bottom'
  readonly left: number
  readonly top: number
  readonly maxHeight: number
}

export function tooltipPlacement(
  link: TooltipRect,
  popup: Pick<TooltipRect, 'width' | 'height'>,
  width: number,
  height: number,
  toolbarHeight: number,
): TooltipPlacement | null {
  const margin = 5, gap = 4
  const above = link.top - gap - margin - toolbarHeight
  const below = height - margin - gap - link.bottom
  const up = above >= popup.height || above >= below
  const available = up ? above : below
  if (available <= 0) return null
  const center = link.left + (link.width - popup.width) / 2
  return {
    side: up ? 'top' : 'bottom',
    left: Math.max(margin, Math.min(center, width - margin - popup.width)),
    top: up ? link.top - gap - Math.min(available, popup.height) : link.bottom + gap,
    maxHeight: available,
  }
}
