const UUID_RE = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
const STORAGE_KEY = 'WorkThreadDetails'

export interface WindowsEditorEntry {
  readonly id: string
  readonly label: string
  readonly icon: string
  readonly terminal?: true
}

export interface WindowsSettingsPort {
  postMessage(input: unknown): Promise<unknown>
}

export interface WindowsDetailsPrefs {
  settings: Record<string, unknown>
  readonly editors: readonly WindowsEditorEntry[]
  readonly folderId: 'explorer'
  readonly folderLabel: '在资源管理器中显示'
}

const iconUrl = (svg: string): string =>
  'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' + svg + '</svg>',
  )

const EDITORS: readonly WindowsEditorEntry[] = [
  { id: 'explorer', label: '资源管理器', icon: iconUrl('<path fill="#daa52f" d="M2 4h8l3 3h9v13H2z"/>') },
  {
    id: 'powershell',
    label: 'PowerShell',
    terminal: true,
    icon: iconUrl('<rect x="1" y="3" width="22" height="18" rx="3" fill="#2864bc"/><path stroke="white" fill="none" stroke-width="2" d="M6 7l5 5-5 5m7 0h5"/>'),
  },
]
const EDITOR_IDS = new Set(EDITORS.map(editor => editor.id))

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// The panel owns its section defaults, menus, branch and project operations.
// Only preferences and opening an installed application are native concerns.
export function installWindowsSettings(
  grants: readonly string[],
  port: WindowsSettingsPort,
): WindowsSettingsPort | undefined {
  if (!grants.includes('work.details')) return undefined
  let settings: Record<string, unknown> = {}
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (isPlainRecord(parsed)) settings = parsed
  } catch { /* Fall back to default preferences when storage is unavailable or corrupt. */ }
  const prefs: WindowsDetailsPrefs = {
    settings,
    editors: EDITORS.map(editor => ({ ...editor })),
    folderId: 'explorer',
    folderLabel: '在资源管理器中显示',
  }
  return {
    async postMessage(input: unknown): Promise<unknown> {
      if (!isPlainRecord(input)) throw new Error('无法保存显示偏好。')
      const { action, key, value } = input
      if (action === 'settings') return prefs
      if (action !== 'save') return port.postMessage(input)
      const valid = typeof key === 'string' && (
        (key === 'preferred' && typeof value === 'string' && EDITOR_IDS.has(value)) ||
        (key === 'hidden' && Array.isArray(value) && value.every((item: unknown) => typeof item === 'string')) ||
        (UUID_RE.test(key) && typeof value === 'boolean')
      )
      if (!valid) throw new Error('无法保存显示偏好。')
      prefs.settings = { ...prefs.settings, [key]: value }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs.settings))
      return true
    },
  }
}
