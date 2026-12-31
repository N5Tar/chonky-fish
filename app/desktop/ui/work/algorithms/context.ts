export interface ContextUsage {
  readonly used?: number | null | undefined
  readonly size?: number | null | undefined
}

export type ContextMeter = {
  readonly label: string
  readonly title: string
} & (
  | { readonly percent: number; readonly tone: 'normal' | 'warning' | 'high' }
  | { readonly percent?: never; readonly tone?: never }
)

export function contextMeter(usage?: ContextUsage | null): ContextMeter | null {
  if (!usage) return null
  const { used } = usage
  if (typeof used !== 'number' || !Number.isSafeInteger(used) || used < 0) return null
  const { size } = usage
  const hasSize = size != null && size > 0
  const label = used.toLocaleString() + (hasSize ? ' / ' + size.toLocaleString() : '') + ' tokens'
  if (!hasSize) return { label, title: '已使用 ' + label + '，执行器未报告窗口大小。' }
  const percent = Math.min(100, Math.round(100 * used / size))
  const tone = used >= size * .9 ? 'high' : used >= size * .8 ? 'warning' : 'normal'
  return { label, percent, tone, title: '上下文已用 ' + percent + '% · ' + label + '。自动压缩时机由执行器决定。' }
}
