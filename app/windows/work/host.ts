/** Windows 原生工作台进程入口。仅在此处装配 Windows 平台适配并委托共享桌面宿主。 */
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP, EPISODES } from '../../../core/contracts/spec.ts'
import { requireWindowsDesktopHome } from '../../shared/platform/windows-desktop-home.ts'
import { startWorkHost } from '../../desktop/work/host.ts'
import { windowsGitTool } from './git.ts'
import { windowsWorkPlugins, windowsWorkspace, withWindowsTools } from './session.ts'

const rootUrl = new URL('../../../', import.meta.url)
const assetPath = (name: string): string => fileURLToPath(new URL(name, rootUrl))
const staticTools = [
  ['ISSUE', DESKTOP.files.workIssue],
  ['BROWSER', DESKTOP.files.workBrowser],
  ['WAIT', DESKTOP.files.workWait],
  ['VISUAL', DESKTOP.files.workVisual],
] as const

export function startWindowsWorkHost(): Promise<void> {
  return startWorkHost({
    plugins: windowsWorkPlugins,
    resolveHomeRoot: requireWindowsDesktopHome,
    gitProgramResolver: windowsGitTool,
    quickHome: ({ homeRoot }) => homeRoot,
    storageRoots: ({ homeRoot }) => ({
      appearanceDir: join(homeRoot, DESKTOP.appearance.directory),
      attachmentsDir: join(homeRoot, DESKTOP.files.workAttachments),
      cacheDirs: [
        join(homeRoot, DESKTOP.windows.webDataDir),
        join(homeRoot, DESKTOP.windows.workWebDataDir),
        join(homeRoot, DESKTOP.windows.browserWebDataDir),
      ],
    }),
    prepareEnvironment() {
      for (const [id, name] of staticTools) {
        const path = assetPath(name)
        if (existsSync(path)) process.env['CHONKYFISH_WORK_' + id] = path
      }
      const plugins = (process.env.CHONKYFISH_WORK_PLUGINS || '').split(',')
      delete process.env.CHONKYFISH_WORK_MEMORY
      if (plugins.includes('work.memories')) {
        const tool = assetPath(EPISODES.cli)
        if (existsSync(tool)) process.env.CHONKYFISH_WORK_MEMORY = tool
      }
      delete process.env.CHONKYFISH_WORK_PANEL
      if (plugins.includes('work.details')) {
        const panel = assetPath(DESKTOP.files.workPanel)
        if (existsSync(panel)) process.env.CHONKYFISH_WORK_PANEL = panel
      }
      delete process.env.CHONKYFISH_WORK_AGENT
      if (plugins.includes('work.background')) {
        const agent = assetPath(DESKTOP.files.workAgent)
        if (existsSync(agent)) process.env.CHONKYFISH_WORK_AGENT = agent
        process.env.CHONKYFISH_NODE = process.execPath
      } else {
        delete process.env.CHONKYFISH_NODE
      }
    },
    wrapRunner: withWindowsTools,
    wrapWorkspace: windowsWorkspace,
    protectedRoots: ({ homeRoot }) => [
      join(homeRoot, DESKTOP.windows.webDataDir),
      join(homeRoot, DESKTOP.windows.workWebDataDir),
      join(homeRoot, DESKTOP.windows.browserWebDataDir),
      join(homeRoot, DESKTOP.appearance.directory),
      join(homeRoot, DESKTOP.files.workAttachments),
    ],
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startWindowsWorkHost().catch(() => {
    process.stderr.write('WORK_HOST_UNAVAILABLE\n')
    process.exitCode = 1
  })
}
