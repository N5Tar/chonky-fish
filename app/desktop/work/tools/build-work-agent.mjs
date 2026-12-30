import { readFileSync } from 'node:fs'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import { buildWorkTool } from './build-work-tools.mjs'

export function buildWorkAgent(directory) {
  const skill = new URL('../skills/orchestration/SKILL.md', import.meta.url)
  return buildWorkTool(directory, DESKTOP.files.workAgent, './agent-cli.js', {
    __AGENT_GUIDE__: JSON.stringify(readFileSync(skill, 'utf8')),
    __AGENT_MAX_FRAME__: String(DESKTOP.work.crossAgents.maxFrameBytes),
    __AGENT_TIMEOUT__: String(DESKTOP.work.crossAgents.ipcTimeoutMs),
  }, { ensureDir: true })
}
