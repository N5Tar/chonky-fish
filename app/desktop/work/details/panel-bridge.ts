import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { turnToolBridge } from '../turn-tool-bridge.ts'
import { WorkError } from '../database.ts'
import { panelCommands } from './panel-tool.ts'

export interface PanelBridge {
  environment: Record<string, string>
  bind: (context: unknown, execute?: unknown) => void
  close: () => void
}

export function panelBridge(tool: string): Promise<PanelBridge | undefined> {
  const { files } = DESKTOP
  const denied = '面板不可用，请检查会话详情插件和当前轮次。'
  return turnToolBridge(tool, {
    filename: files.workPanel, prefix: files.panelTempPrefix, socketName: files.panelSocket,
    variable: 'CHONKYFISH_PANEL', commands: new Set<string>(panelCommands), denied,
    safeError: (error: unknown) => error instanceof WorkError ? error.message : denied,
  })
}
