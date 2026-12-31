import React, { useState } from 'react'
import type { MonitorDashboard, MonitorTokens } from '../../work/call-monitor-types.ts'
import {
  buildSparklineGeometry,
  buildTrendChartGeometry,
  computeTokenBreakdown,
  formatCompactNumber,
  formatExactTokenTotal,
  formatInteger,
  resolveTokenCacheReadState,
  resolveUsageMissingReason,
  ringValueSizeTier,
} from './algorithms/monitor-dashboard.ts'
import type { MonitorMissingReason, TokenSegment } from './algorithms/monitor-dashboard.ts'
import { MonitorIcon } from './monitor-icons.tsx'

const SEGMENT_COLORS: Readonly<Record<TokenSegment['key'], string>> = {
  cacheRead: 'var(--mon-b)',
  otherKnown: 'var(--mon-g)',
  unknownInput: 'var(--mon-u)',
  unsplitInput: 'var(--mon-u)',
  output: 'var(--mon-p)',
}

export function Sparkline({ values, color, id }: {
  readonly values: readonly (number | null)[]
  readonly color: string
  readonly id: string
}) {
  const geom = buildSparklineGeometry(values, 80, 26)
  const gradId = `mon-spark-${id}`
  return (
    <svg className="mon-spark" viewBox="0 0 80 26" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor={color} stopOpacity="0.2" />
          <stop offset="1" stopColor={color} stopOpacity="0.01" />
        </linearGradient>
      </defs>
      {geom.paths.map((seg, idx) => (
        <React.Fragment key={idx}>
          <path d={seg.area} fill={`url(#${gradId})`} stroke="none" />
          <path d={seg.line} fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        </React.Fragment>
      ))}
      {geom.singlePoint && (
        <circle
          cx={geom.singlePoint.cx}
          cy={geom.singlePoint.cy}
          r={2.5}
          fill={color}
        />
      )}
      {geom.paths.length === 0 && !geom.singlePoint && (
        <path d="M2 13 H78" stroke="var(--mon-l)" strokeWidth={1.5} strokeDasharray="3 3" fill="none" />
      )}
    </svg>
  )
}

export function TrendChart({ trend, locale, label, formatTip, emptyText }: {
  readonly trend: MonitorDashboard['trend']
  readonly locale: string
  readonly label: {
    readonly aria: string
    readonly total: string
    readonly failed: string
  }
  readonly formatTip: (shortDate: string, total: number, failed: number) => string
  readonly emptyText: string
}) {
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const chartW = 420
  const chartH = 200
  const geom = buildTrendChartGeometry(trend, chartW, chartH)
  const hovered = hoverIndex !== null && hoverIndex >= 0 && hoverIndex < geom.points.length
    ? geom.points[hoverIndex]
    : null

  const tipStyle = hovered
    ? hovered.xFraction < 0.22
      ? { left: '0px', transform: 'translateX(0)' }
      : hovered.xFraction > 0.78
        ? { right: '0px', left: 'auto', transform: 'translateX(0)' }
        : { left: `${(hovered.xFraction * 100).toFixed(2)}%`, transform: 'translateX(-50%)' }
    : undefined

  return (
    <div className="mon-plot">
      {geom.points.length === 0 ? (
        <div className="mon-empty">{emptyText}</div>
      ) : (
        <>
          <svg viewBox={`0 0 ${chartW} ${chartH}`} role="img" aria-label={label.aria}>
            <defs>
              <linearGradient id="mon-trend-total" x1="0" y1="0" x2="0" y2="1">
                <stop stopColor="var(--mon-b)" stopOpacity="0.18" />
                <stop offset="1" stopColor="var(--mon-b)" stopOpacity="0.01" />
              </linearGradient>
              <linearGradient id="mon-trend-failed" x1="0" y1="0" x2="0" y2="1">
                <stop stopColor="var(--mon-o)" stopOpacity="0.18" />
                <stop offset="1" stopColor="var(--mon-o)" stopOpacity="0.01" />
              </linearGradient>
            </defs>
            {geom.ticks.map((tick, idx) => (
              <g key={`${idx}-${tick.value}`}>
                <path
                  d={`M${geom.plotLeft} ${tick.y.toFixed(2)}H${geom.plotRight}`}
                  stroke="var(--mon-l)"
                  strokeDasharray={tick.dashed ? '3 4' : undefined}
                />
                <text
                  x={geom.plotLeft - 7}
                  y={tick.y + 3.5}
                  textAnchor="end"
                  fontSize="10.5"
                  fill="var(--mon-m)"
                >
                  {formatCompactNumber(tick.value, locale) ?? '0'}
                </text>
              </g>
            ))}
            {geom.totalPaths.map((seg, idx) => (
              <g key={`t-${idx}`}>
                <path d={seg.area} fill="url(#mon-trend-total)" />
                <path d={seg.line} fill="none" stroke="var(--mon-b)" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
              </g>
            ))}
            {geom.failedPaths.map((seg, idx) => (
              <g key={`f-${idx}`}>
                <path d={seg.area} fill="url(#mon-trend-failed)" />
                <path d={seg.line} fill="none" stroke="var(--mon-o)" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
              </g>
            ))}
            {geom.showDots && geom.points.map(point => (
              <g key={`d-${point.date}`}>
                <circle cx={point.x} cy={point.yTotal} r={3} fill="var(--mon-bg)" stroke="var(--mon-b)" strokeWidth={1.8} />
                <circle cx={point.x} cy={point.yFailed} r={3} fill="var(--mon-bg)" stroke="var(--mon-o)" strokeWidth={1.8} />
              </g>
            ))}
            {geom.points.map(point => {
              const tipText = formatTip(point.shortDate, point.total, point.failed)
              const active = hovered?.index === point.index
              return (
                <g key={`h-${point.date}`}>
                  {point.showLabel && (
                    <text x={point.x} y={chartH - 7} textAnchor="middle" fontSize="10.5" fill="var(--mon-m)">
                      {point.shortDate}
                    </text>
                  )}
                  <path
                    className={active ? 'mon-crosshair is-active' : 'mon-crosshair'}
                    d={`M${point.x.toFixed(2)} 6V${geom.baselineY}`}
                    stroke="var(--mon-m)"
                    strokeDasharray="2 3"
                    pointerEvents="none"
                  />
                  <rect
                    className="mon-hit"
                    tabIndex={0}
                    role="img"
                    aria-label={tipText}
                    x={point.hitX}
                    y={6}
                    width={point.hitWidth}
                    height={geom.baselineY - 4}
                    fill="transparent"
                    onPointerEnter={() => setHoverIndex(point.index)}
                    onPointerLeave={() => setHoverIndex(prev => prev === point.index ? null : prev)}
                    onFocus={() => setHoverIndex(point.index)}
                    onBlur={() => setHoverIndex(prev => prev === point.index ? null : prev)}
                  />
                </g>
              )
            })}
          </svg>
          {hovered && (
            <div className="mon-tip" role="tooltip" style={tipStyle}>
              {formatTip(hovered.shortDate, hovered.total, hovered.failed)}
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function TokenRing({ tokens, locale, unknownText, usagePending, reasonLabels, partial, partialLabel, showLink, onOpenToken, labels }: {
  readonly tokens: MonitorTokens | null
  readonly locale: string
  readonly unknownText: string
  readonly usagePending?: boolean
  readonly reasonLabels?: {
    readonly noData: string
    readonly unreported: string
    readonly pending: string
  }
  readonly partial?: boolean
  readonly partialLabel?: string
  readonly showLink: boolean
  readonly onOpenToken?: () => void
  readonly labels: {
    readonly title: string
    readonly detailLink: string
    readonly totalLabel: string
    readonly totalAria: (labelText: string, valueText: string, isPartial: boolean) => string
    readonly exactValue: (valueText: string) => string
    readonly cacheRead: string
    readonly otherKnown: string
    readonly unknownInput: string
    readonly unsplitInput: string
    readonly output: string
    readonly empty: string
  }
}) {
  const breakdown = computeTokenBreakdown(tokens)
  const fmtShort = (value: number | null | undefined): string => formatCompactNumber(value, locale) ?? unknownText
  const fmtFull = (value: number): string => formatInteger(value, locale)
  const reasonText = (reason: MonitorMissingReason): string => {
    if (!reasonLabels) return unknownText
    if (reason === 'pending') return reasonLabels.pending
    if (reason === 'no-data') return reasonLabels.noData
    if (reason === 'unreported') return reasonLabels.unreported
    return unknownText
  }

  const segmentLabel = (key: TokenSegment['key']): string => {
    if (key === 'cacheRead') return labels.cacheRead
    if (key === 'otherKnown') return labels.otherKnown
    if (key === 'unknownInput') return labels.unknownInput
    if (key === 'unsplitInput') return labels.unsplitInput
    return labels.output
  }

  const cacheState = resolveTokenCacheReadState(tokens, Boolean(usagePending))
  const fallbackReason = resolveUsageMissingReason(tokens, Boolean(usagePending))
  const cacheMissingText = 'reason' in cacheState ? reasonText(cacheState.reason) : null
  const fieldMissingText = reasonText(fallbackReason)

  const legendRows: readonly {
    readonly label: string
    readonly tone: string
    readonly value: number | null
    readonly missingText: string
  }[] = breakdown
    ? [
        {
          label: labels.cacheRead,
          tone: 'is-blue',
          value: breakdown.cacheRead !== null ? breakdown.cacheRead : 'explicitZero' in cacheState ? cacheState.explicitZero : null,
          missingText: cacheMissingText ?? fieldMissingText,
        },
        {
          label: labels.otherKnown,
          tone: 'is-green',
          value: breakdown.otherKnown !== null ? breakdown.otherKnown : 'explicitZero' in cacheState ? 0 : null,
          missingText: cacheMissingText ?? fieldMissingText,
        },
        ...(breakdown.unsplitInput !== null
          ? [{ label: labels.unsplitInput, tone: 'is-unknown', value: breakdown.unsplitInput, missingText: fieldMissingText }]
          : [{ label: labels.unknownInput, tone: 'is-unknown', value: breakdown.unknownInput, missingText: fieldMissingText }]),
        { label: labels.output, tone: 'is-purple', value: breakdown.output, missingText: fieldMissingText },
      ]
    : [
        { label: labels.cacheRead, tone: 'is-blue', value: null, missingText: fieldMissingText },
        { label: labels.otherKnown, tone: 'is-green', value: null, missingText: fieldMissingText },
        { label: labels.unknownInput, tone: 'is-unknown', value: null, missingText: fieldMissingText },
        { label: labels.output, tone: 'is-purple', value: null, missingText: fieldMissingText },
      ]

  const isTotalMissing = !breakdown || breakdown.total === null
  const totalText = breakdown && breakdown.total !== null ? fmtShort(breakdown.total) : fieldMissingText
  const exactTotal = breakdown ? formatExactTokenTotal(breakdown.input, breakdown.output, locale) : null
  const showPartial = Boolean((partial || breakdown?.totalPartial) && partialLabel)
  const isPartialTotal = Boolean(partial || breakdown?.totalPartial)
  const totalAccessible = labels.totalAria(labels.totalLabel, exactTotal ?? totalText, isPartialTotal)
  const totalTitle = exactTotal ? labels.exactValue(exactTotal) : totalText
  const sizeTier = ringValueSizeTier(totalText)
  const ringValueClass = isTotalMissing ? `mon-ring-value is-${sizeTier} is-reason` : `mon-ring-value is-${sizeTier}`

  return (
    <section className="mon-box mon-pad mon-ring-card">
      <div className="mon-bt mon-card-head">
        <div className="mon-row mon-wrap">
          <h2>{labels.title}</h2>
          {showPartial && (
            <span className="mon-status is-orange">
              <i className="mon-dot is-orange" />
              {partialLabel}
            </span>
          )}
        </div>
        {showLink && onOpenToken && (
          <button type="button" className="mon-link" onClick={onOpenToken}>
            {labels.detailLink}
            <MonitorIcon name="next" size={13} />
          </button>
        )}
      </div>
      {!breakdown ? (
        <div className="mon-empty">{labels.empty}</div>
      ) : (
        <div className="mon-ring-inner">
          <div className="mon-ring">
            <svg viewBox="0 0 120 120" aria-hidden="true">
              <circle cx="60" cy="60" r="50" fill="none" stroke="var(--mon-l)" strokeWidth={10} opacity={breakdown.segments.length ? 0.45 : 0.75} />
              {breakdown.segments.map(seg => (
                <circle
                  key={seg.key}
                  cx="60"
                  cy="60"
                  r="50"
                  fill="none"
                  stroke={SEGMENT_COLORS[seg.key]}
                  strokeWidth={10}
                  pathLength={100}
                  strokeDasharray={seg.dashArray}
                  strokeDashoffset={seg.dashOffset}
                >
                  <title>{`${segmentLabel(seg.key)} ${fmtFull(seg.value)}`}</title>
                </circle>
              ))}
            </svg>
            <div className="mon-ring-center" title={totalTitle}>
              <b className={ringValueClass} data-exact={exactTotal ?? undefined}>
                <span aria-hidden="true">{totalText}</span>
                <span className="mon-sr-only">{totalAccessible}</span>
              </b>
              <small aria-hidden="true">{labels.totalLabel}</small>
            </div>
          </div>
          <div className="mon-ring-rows">
            {legendRows.map(row => {
              const exact = row.value === null ? row.missingText : fmtFull(row.value)
              const short = row.value === null ? row.missingText : fmtShort(row.value)
              return (
                <div className="mon-bt" key={row.label}>
                  <span className="mon-key mon-muted">
                    <i className={`mon-dot ${row.tone}`} />
                    <span className="mon-key-text">{row.label}</span>
                  </span>
                  <b className={row.value === null ? 'is-reason' : undefined} title={row.value !== null ? labels.exactValue(exact) : row.missingText}>
                    <span aria-hidden="true">{short}</span>
                    <span className="mon-sr-only">{exact}</span>
                  </b>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </section>
  )
}
