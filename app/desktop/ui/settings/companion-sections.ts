import { mountCuaPanel, type CuaRequestFn } from '../cua-panel.ts'
import { mountMcpPanel, type McpRequestFn } from '../mcp-panel.ts'
import {
  mountCompanionFeatures,
  mountCompanionTransfer,
  mountCompanionVoice,
  type CompanionSettingsApi,
} from './companion-panels.ts'

export interface CompanionSectionsOptions {
  readonly mcpRequest: McpRequestFn
  readonly cuaRequest: CuaRequestFn
  readonly createMissing?: boolean
}

export interface CompanionSectionsHandle {
  sync(active?: Readonly<Record<string, unknown>>): void
  select(id: string): void
  stopPreview(): void
}

interface CompanionSectionInstance {
  load?(): void | Promise<void>
  updateContext?(next?: { readonly active?: Readonly<Record<string, unknown>> }): void
  stopPreview?(): void
}

type CompanionSectionEntry = readonly [
  id: string,
  enabled: (active: Readonly<Record<string, unknown>>) => boolean,
  mount: (pane: HTMLElement, active: Readonly<Record<string, unknown>>) => CompanionSectionInstance | null,
]

const FEATURE_KEYS = ['proactive', 'diary', 'skills', 'perception', 'memory'] as const

export function createCompanionSections(
  dialog: HTMLDialogElement | HTMLElement,
  api: CompanionSettingsApi,
  { mcpRequest, cuaRequest, createMissing = false }: CompanionSectionsOptions,
): CompanionSectionsHandle {
  const sections: readonly CompanionSectionEntry[] = [
    ['companionFeatures', a => FEATURE_KEYS.some(k => Boolean(a[k])), (p, a) => mountCompanionFeatures(p, api, { active: a })],
    ['companionVoice', a => Boolean(a.voice), p => mountCompanionVoice(p, api)],
    ['companionTransfer', a => Boolean(a.migration), p => mountCompanionTransfer(p, api)],
    ['companionMcp', a => Boolean(a.mcp), p => {
      p.addEventListener('settings-selected', mountMcpPanel(p, mcpRequest))
      return null
    }],
    ['companionCua', a => Boolean(a.cua), p => {
      p.addEventListener('settings-selected', mountCuaPanel(p, cuaRequest))
      return null
    }],
  ]
  const mounted = new Map<string, CompanionSectionInstance | null>()
  return {
    sync(active: Readonly<Record<string, unknown>> = {}) {
      for (const [id, enabled, mount] of sections) {
        const available = enabled(active)
        let pane = dialog.querySelector(`[data-panel=${id}]`)
        if (!(pane instanceof HTMLElement) && createMissing && available) {
          const created = document.createElement('section')
          created.dataset.panel = id
          dialog.append(created)
          pane = created
        }
        if (!(pane instanceof HTMLElement)) continue
        pane.dataset.available = String(available)
        if (!available) continue
        if (!mounted.has(id)) mounted.set(id, mount(pane, active))
        else mounted.get(id)?.updateContext?.({ active })
      }
    },
    select(id: string) {
      void mounted.get(id)?.load?.()
    },
    stopPreview() {
      mounted.get('companionVoice')?.stopPreview?.()
    },
  }
}
