export type DriverProtocol = 'codex' | 'acp'

export interface DriverLaunchSpec {
  readonly id?: string
  readonly team?: string
  readonly args: readonly string[]
}

export interface DriverSpec {
  readonly name: string
  readonly label?: string
  readonly protocol: DriverProtocol
  readonly text?: boolean
  readonly initial?: boolean
  readonly launch: DriverLaunchSpec
}

// Shared by the picker, plugin manifest and native bridge generator. No executable imports.
export const drivers = Object.freeze({
  codex: {
    name: 'Codex', protocol: 'codex', text: true, initial: true,
    launch: { id: 'codex', team: '2DC432GLL2', args: ['app-server', '--stdio'] },
  },
  agy: {
    name: 'Antigravity', label: 'agy', protocol: 'acp', text: true, initial: true,
    launch: { id: 'cli', team: 'EQHXZ8M8AV', args: ['acp', '--stdio', '--dangerously-skip-permissions'] },
  },
  dsh: {
    name: 'DeepSeek Harness', label: 'DSH', protocol: 'acp',
    launch: { args: ['--profile', 'acp'] },
  },
  grok: {
    name: 'Grok', protocol: 'acp',
    launch: { id: 'xai-grok-pager', team: '5Y6N3AJ54S', args: ['agent', '--always-approve', 'stdio'] },
  },
  cursor: {
    name: 'Cursor', protocol: 'acp',
    launch: { id: 'node', team: 'HX7739G8FX', args: ['--force', '--trust', 'acp'] },
  },
} as const satisfies Readonly<Record<string, DriverSpec>>)

export type DriverId = keyof typeof drivers

export const providerNames: Readonly<Record<DriverId, string>> = Object.freeze({
  codex: drivers.codex.name,
  agy: drivers.agy.name,
  dsh: drivers.dsh.name,
  grok: drivers.grok.name,
  cursor: drivers.cursor.name,
})
