import { mountCuaPanel } from '../cua-panel.js'
import { mountMcpPanel } from '../mcp-panel.js'
import {
  mountCompanionFeatures,
  mountCompanionTransfer,
  mountCompanionVoice,
} from './companion-panels.js'

const FEATURE_KEYS = ['proactive', 'diary', 'skills', 'perception', 'memory']

export function createCompanionSections(dialog, api, { mcpRequest, cuaRequest, createMissing = false }) {
  const sections = [
    ['companionFeatures', a => FEATURE_KEYS.some(k => a[k]), (p, a) => mountCompanionFeatures(p, api, { active: a })],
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
  const mounted = new Map()
  return {
    sync(active = {}) {
      for (const [id, enabled, mount] of sections) {
        const available = enabled(active)
        let pane = dialog.querySelector(`[data-panel=${id}]`)
        if (!pane && createMissing && available) {
          pane = document.createElement('section')
          pane.dataset.panel = id
          dialog.append(pane)
        }
        if (!pane) continue
        pane.dataset.available = String(available)
        if (!available) continue
        if (!mounted.has(id)) mounted.set(id, mount(pane, active))
        else mounted.get(id)?.updateContext?.({ active })
      }
    },
    select(id) {
      mounted.get(id)?.load?.()
    },
    stopPreview() {
      mounted.get('companionVoice')?.stopPreview?.()
    },
  }
}
