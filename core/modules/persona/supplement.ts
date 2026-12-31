/** Read panel persona and profile location once; render them through separate prompt variables. */
import { DEFAULT_PANEL_PROMPT, PANEL_SUPPLEMENT_VARIABLE } from '../../contracts/spec.ts'
import { normalizeProfileDirectory } from './profile-directory.ts'

const HEADING = '补充人格设定（来自大肥鱼面板，可随时修改）：'

export interface PanelSupplementStorage {
  version(): string
  read(): unknown
}

export interface PanelSupplementLogger {
  warn?: (message: string, error?: unknown) => void
}

export interface PanelSupplementOptions {
  storage: PanelSupplementStorage
  defaultProfileDirectory?: string
  logger?: PanelSupplementLogger
  isMigrationBusy?: () => boolean
  keepDefaultPrompt?: boolean
}

export interface PanelSupplementState {
  readonly prompt: string
  readonly profileDirectory: string
}

function readRawState(raw: unknown): { prompt?: unknown; profileDirectory?: unknown } {
  if (!raw || typeof raw !== 'object' || !('state' in raw)) return {}
  const state = raw.state
  return state && typeof state === 'object' ? state : {}
}

export function createPanelSupplement({
  storage,
  defaultProfileDirectory = '',
  logger,
  isMigrationBusy = () => false,
  keepDefaultPrompt = false,
}: PanelSupplementOptions) {
  const defaults: PanelSupplementState = Object.freeze({ prompt: '', profileDirectory: defaultProfileDirectory })
  let cachedKey = ''
  let cachedState: PanelSupplementState = defaults
  let wasMigrationBusy = false

  function warn(message: string, error?: unknown): void {
    try {
      logger?.warn?.('[chonkyfish/persona] ' + message, error)
    } catch {}
  }

  function readState(): PanelSupplementState {
    if (isMigrationBusy()) {
      wasMigrationBusy = true
      return cachedState
    }
    if (wasMigrationBusy) {
      cachedKey = ''
      wasMigrationBusy = false
    }
    let key: string
    try {
      key = storage.version()
    } catch {
      cachedKey = ''
      cachedState = defaults
      return cachedState
    }
    if (key === cachedKey) return cachedState
    try {
      const state = readRawState(storage.read())
      const prompt = typeof state.prompt === 'string' ? state.prompt.trim() : ''
      let profileDirectory = defaultProfileDirectory
      try {
        profileDirectory = normalizeProfileDirectory(state.profileDirectory, defaultProfileDirectory)
      } catch (error) {
        warn('个人档案目录无效，使用默认目录', error)
      }
      cachedState = Object.freeze({
        prompt: keepDefaultPrompt || prompt !== DEFAULT_PANEL_PROMPT ? prompt : '',
        profileDirectory,
      })
    } catch (error) {
      warn('读取面板人格设定失败，保留默认个人档案目录', error)
      cachedState = defaults
    }
    cachedKey = key
    return cachedState
  }

  function read(): string {
    const { prompt } = readState()
    return prompt ? '\n\n' + HEADING + '\n' + prompt : ''
  }

  return { variableName: PANEL_SUPPLEMENT_VARIABLE, provider: read, read, readState }
}
