/** Only the Windows parent starts this entry. The existing Mac entry keeps its own defaults. */
import { Console } from 'node:console'
import { readFileSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runDesktopParent } from '../../desktop/page-server.ts'
import { requireWindowsDesktopHome } from '../../shared/platform/windows-desktop-home.ts'
import { createAvatarPlayer } from '../../../core/modules/avatar/algorithms/player.ts'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { windowsPlugins } from './plugins.ts'

function attach(catalog, output) {
  let player, timer
  function show({ frame, dueAt }) {
    output('AVATAR', frame)
    if (dueAt !== null) timer = setTimeout(() => show(player.tick(performance.now())), dueAt - performance.now())
  }
  return {
    handle(command) {
      if (command?.type !== 'pet.motion') return false
      if (!catalog.active.includes('pet.avatar') || typeof command.enabled !== 'boolean' || Object.keys(command).length !== 2) return true
      player ??= createAvatarPlayer({
        asset: JSON.parse(readFileSync(new URL('../../../assets/avatar/random/manifest.json', import.meta.url), 'utf8')),
      })
      clearTimeout(timer)
      show(command.enabled ? player.resume(performance.now()) : player.pause())
      return true
    },
    close() {
      clearTimeout(timer)
      // A paused Windows pipe can keep Node alive until the parent also exits.
      // Release only its input side so the final shutdown ACK still reaches it.
      process.stdin.destroy()
    },
  }
}

function allowRequest(request) {
  const authority = '127.0.0.1:' + request.socket.localPort
  const { host, origin, 'sec-fetch-site': site } = request.headers
  return host === authority && (origin === undefined || origin === 'http://' + authority) &&
    (!site || site === 'none' || site === 'same-origin') &&
    request.url.startsWith('/') && !request.url.startsWith('//')
}

let voice
let companion
let settings
let scheduledTasks
export function windowsHostOptions(env = process.env) {
  const homeRoot = requireWindowsDesktopHome(env)
  return {
    homeRoot,
    definitions: windowsPlugins,
    logger: new Console({ stdout: process.stderr, stderr: process.stderr }),
    shell: {
      name: 'Windows', webview2: true, attach, allowRequest,
      storageRoots: {
        quickHome: homeRoot,
        appearanceDir: join(homeRoot, DESKTOP.appearance.directory),
        attachmentsDir: join(homeRoot, DESKTOP.files.workAttachments),
        cacheDirs: [
          join(homeRoot, DESKTOP.windows.webDataDir),
          join(homeRoot, DESKTOP.windows.workWebDataDir),
          join(homeRoot, DESKTOP.windows.browserWebDataDir),
        ],
      },
      maxControlBytes: DESKTOP.windows.maxControlBytes,
      requirePanelSession: true,
      clearRunningMarker(path) {
        // Node 24.10 on Windows can silently leave a marker beneath a non-ASCII
        // path when using rmSync(force). Only ignore a genuinely missing file.
        try { unlinkSync(path) } catch (error) { if (error.code !== 'ENOENT') throw error }
      },
      noticeLabel: '本机权限',
      noticeLabelEn: 'Local permissions',
      notice: '陪伴使用独立资料目录，未启用通用文件与命令工具。工作台的 Codex 执行器以全权限运行，可执行命令、联网和读写项目外的文件，无需逐次确认。工作内容可能发送给模型。',
      noticeEn: 'Companion uses a separate data directory without general file or command tools. The Workbench Codex executor runs with full permissions and can run commands, access the network, and read or write files outside the project with no per-action confirmation. Work content may be sent to the model.',
      permissionLabels: { 'work.projects': '选择本机项目文件夹',
        'schedule.manage': '管理定时任务（创建、编辑、启停、试跑与删除），仅通过受信任任务页主框架原生桥接写入，不开放 HTTP 写接口。',
        'work.handoff': '读取所有项目与工作台用户会话（含手动发起的会话），并向工作台新建或续接会话发送纯文本需求。脱敏内容可能发送给远端陪伴模型，转交需求会以工作台执行器权限运行。',
        'work.handoff.report': '仅对从桌宠新建或追加的需求接收无正文状态信号，并在当前陪伴聊天中按需读取脱敏结果生成无工具摘要。工作台直接输入、接管或来源不明的工作不主动汇报；原始材料不写入记忆、日记或社交。',
        'work.automate': '允许执行器读取、截图和操作当前会话网页、运行网页脚本。网页内容可能发送给模型，上传文件需手动选择。' },
      permissionLabelsEn: {
        'work.projects': 'Select local project folders',
        'schedule.manage': 'Manage scheduled tasks (create, edit, enable/disable, trial run, and delete) only through the trusted task page main-frame native bridge; no HTTP write endpoints are exposed.',
        'work.handoff': 'Read all projects and user Workbench sessions (including manually created ones), and send plain-text requests to create or continue Workbench sessions. Redacted content may be sent to a remote companion model, and forwarded requests run with Workbench executor permissions.',
        'work.handoff.report': 'Receive text-free status signals only for requests created or continued via the companion and summarize redacted results in the active companion chat without tools. Direct Workbench inputs, takeovers, and unknown sources are not proactively reported; raw material is not persisted to memory, diary, or social.',
        'work.automate': 'Allow the executor to read, capture screenshots of, and operate webpages in the active session and run page scripts. Webpage content may be sent to the model; file uploads require manual selection.',
      },
      codexNotice: '沿用本机 Codex 登录，可执行命令、联网并读写或删除项目内外的文件，无需逐次确认。工作内容可能发送给模型。请只打开可信项目。',
      codexNoticeEn: 'Reuses your local Codex sign-in and can run commands, access the network, and read, write, or delete files inside or outside the project with no per-action confirmation. Work content may be sent to the model. Open only trusted projects.',
      sleepDescription: '在 Windows 上保持系统运行，让锁屏或熄屏期间的日程仍可执行。手动睡眠与合盖操作遵循系统设置。',
      voiceBundle() {
        return voice ??= readFileSync(new URL('../voice.js', import.meta.url), 'utf8')
      },
      companionBundle() {
        return companion ??= readFileSync(new URL('../companion.js', import.meta.url), 'utf8')
      },
      settingsBundle() {
        return settings ??= readFileSync(new URL('../settings.js', import.meta.url), 'utf8')
      },
      scheduledTasksBundle() {
        return scheduledTasks ??= readFileSync(new URL('../scheduled-tasks.js', import.meta.url), 'utf8')
      },
    },
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.env.CHONKYFISH_DESKTOP_PARENT !== '1' || process.stdin.isTTY) throw new Error()
    await runDesktopParent(windowsHostOptions())
  } catch {
    // No local paths, account details or command arguments on the parent's pipe.
    process.stderr.write('WINDOWS_HOST_UNAVAILABLE\n')
    process.exitCode = 1
  }
}
