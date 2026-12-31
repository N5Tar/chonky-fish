// T3 Code's V2LifecycleRow and TimelineSystemDivider. See T3-LICENSE.txt.
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { ArrowRight, ArrowRightLeft, GitFork } from 'lucide-react'
import { t, useLocale } from '../i18n.ts'
import { element } from './elements.ts'
import type { ForkDividerRow, ForkEndpoint, ForkHandoffRow, TimelineRowHandle } from './timeline-types.ts'

function Endpoint({ value: { driver, name, label } }: { readonly value: ForkEndpoint }) {
  const template = document.getElementById('sidebar-' + driver)
  const first = template instanceof HTMLTemplateElement ? template.content.firstElementChild : null
  const src = first instanceof HTMLImageElement ? first.src : ''
  return (
    <span className="handoff-model" data-driver={driver} data-link-tooltip={name === label ? name : name + ' · ' + label}>
      {src && <img width="14" height="14" src={src} alt={name === label ? '' : name} />}
      <span className="truncate">{label}</span>
    </span>
  )
}

function Divider({
  item,
  openThread,
}: {
  readonly item: ForkDividerRow | ForkHandoffRow
  readonly openThread?: (threadId: string) => void
}) {
  useLocale()
  if (item.role === 'fork') {
    return (
      <button
        type="button"
        aria-label={t('message.openOriginal')}
        data-link-tooltip={t('message.openOriginal')}
        onClick={() => openThread?.(item.source)}
      >
        <GitFork aria-hidden="true" />
        {t('message.forkDivider')}
      </button>
    )
  }
  return (
    <span className="handoff-content">
      <span>
        <ArrowRightLeft aria-hidden="true" />
        {t('message.contextHandoff')}
      </span>
      <span className="handoff-path">
        <Endpoint value={item.from} />
        <ArrowRight aria-hidden="true" />
        <Endpoint value={item.to} />
      </span>
    </span>
  )
}

export function forkDivider(
  openThread?: (threadId: string) => void,
): TimelineRowHandle<ForkDividerRow | ForkHandoffRow> {
  const row: HTMLDivElement = element('div', '', 'message timeline-divider')
  const root = createRoot(row)
  return {
    row,
    update(item) {
      flushSync(() => root.render(<Divider item={item} openThread={openThread} />))
    },
    dispose: () => root.unmount(),
  }
}
