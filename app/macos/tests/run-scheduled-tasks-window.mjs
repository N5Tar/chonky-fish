/** Isolated real macOS WKWebView integration test for Scheduled Tasks (Steps 2B + 3B). */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { startPageServer } from '../../desktop/page-server.ts'
import { buildAppearance } from '../../desktop/ui/appearance/build.mjs'
import { buildWelcome } from '../../desktop/ui/welcome/build.mjs'
import { buildWorkPage } from '../../desktop/ui/work/build.mjs'
import { openWorkspace } from '../../desktop/work/store.ts'
import { buildWorkBrowser } from '../../desktop/work/tools/build-work-browser.mjs'
import { buildWorkIssue } from '../../desktop/work/tools/build-work-issue.mjs'
import { buildWorkShell, buildWorkVisual } from '../build-work-helpers.mjs'
import { petBuildConfig } from '../native-plugin-config.mjs'

if (process.platform !== 'darwin') {
  console.log('SKIP macOS scheduled tasks window')
  process.exit(0)
}

const root = fileURLToPath(new URL('../../../', import.meta.url))
const src = join(root, 'app/macos/Sources/Pet')
const temp = mkdtempSync(join(realpathSync(tmpdir()), 'chonkyfish-st-window-'))
const home = join(temp, 'home')
const data = join(temp, 'data')
const dsh = join(temp, 'dsh')
const local = join(data, DESKTOP.dataDir)
const companionDir = join(data, 'companion')
const shotDir = process.env.ST_SHOT_DIR || ''
const fixturePath = join(temp, 'fixture.json')

async function seedWorkFixtures() {
  const reportDir = join(temp, '周报项目')
  const otherDir = join(temp, '另一个项目')
  mkdirSync(reportDir, { recursive: true })
  mkdirSync(otherDir, { recursive: true })

  const runner = {
    inspect: name => ({ available: name === 'codex', name, model: '' }),
    agentEnabled: driver => driver === 'codex',
    notices: () => false,
    run(options) {
      options.onEvent({ type: 'session', sessionId: 'fake-' + options.threadId, model: 'test-model' })
      return Promise.resolve({ status: 'completed' })
    },
  }
  const workspace = openWorkspace({
    directory: local,
    protectedRoots: [],
    runner,
    scheduleEnabled: () => true,
    allowTextGeneration: false,
  })
  const ui = (type, args = {}) => {
    const result = workspace.handle({ type, requestId: randomUUID(), ...args })
    assert.ok(result.ok, result.error)
    return result
  }
  try {
    const reportProjectId = ui('openProject', { path: reportDir }).projectId
    const otherProjectId = ui('openProject', { path: otherDir }).projectId

    async function seedThread(draft) {
      const threadId = ui('createThread', { projectId: reportProjectId, provider: 'codex' }).threadId
      ui('saveDraft', { threadId, draft })
      ui('startTurn', { threadId, inputId: randomUUID(), draft })
      for (let i = 0; i < 60; i++) {
        const row = ui('snapshot').state.threads.find(t => t.id === threadId)
        if (row?.turnId && row.status === 'completed') return { threadId, turnId: row.turnId }
        await tick()
      }
      assert.fail('seeded work thread did not complete: ' + draft)
    }

    const live = await seedThread('生成本周周报汇总')
    const settled = await seedThread('已收尾日报检查')
    ui('setSettled', { threadId: settled.threadId, settled: true })
    return {
      reportProjectId,
      otherProjectId,
      liveThreadId: live.threadId,
      liveTurnId: live.turnId,
      settledThreadId: settled.threadId,
    }
  } finally {
    await workspace.close()
  }
}

function run(mode) {
  execFileSync(join(temp, 'st-window'), [mode, shotDir, fixturePath], {
    cwd: temp,
    timeout: 60000,
    stdio: 'inherit',
    env: {
      HOME: home,
      CFFIXED_USER_HOME: home,
      DSH_HOME: dsh,
      CHONKYFISH_DESKTOP_HOME: data,
      TMPDIR: temp + '/',
      PATH: temp + ':/usr/bin:/bin',
      CHONKYFISH_SYSTEM_LOCALE: 'zh-CN',
    },
  })
  assert.equal(existsSync(join(local, DESKTOP.files.running)), false, 'host did not drain')
}

try {
  mkdirSync(local, { recursive: true })
  mkdirSync(companionDir, { recursive: true })
  mkdirSync(join(data, DESKTOP.appearance.directory), { recursive: true })
  if (shotDir) mkdirSync(shotDir, { recursive: true })
  writeFileSync(join(local, DESKTOP.files.preferences), JSON.stringify({ preventIdleSleep: false }))
  writeFileSync(join(data, DESKTOP.appearance.directory, DESKTOP.appearance.state), JSON.stringify({ version: DESKTOP.appearance.schema, mode: 'light' }))
  writeFileSync(join(companionDir, 'state.json'), JSON.stringify({ generation: 1, state: { name: '月月' } }))
  const seeded = await seedWorkFixtures()
  writeFileSync(fixturePath, JSON.stringify(seeded))
  writeFileSync(join(companionDir, 'schedule.json'), JSON.stringify({
    schemaVersion: 1,
    timezoneDefault: 'Asia/Shanghai',
    items: [
      {
        id: 'legacy-1',
        version: 1,
        enabled: true,
        title: '旧日程样本',
        prompt: '这是一条旧日程',
        delivery: 'session',
        recurrence: 'daily',
        at: '08:30',
        timezone: 'Asia/Shanghai',
        nextFireAt: '2099-01-01T00:30:00.000Z',
        lastFiredAt: null,
        activeFireId: null,
        backoffUntil: null,
        backoffStep: 0,
        backoffOriginAt: null,
      },
      {
        id: 'work-delegated-1',
        version: 1,
        actor: 'work',
        source: 'yueyue',
        enabled: true,
        title: '周五周报',
        prompt: '汇总本周进度',
        delivery: 'session',
        recurrence: 'weekly',
        daysOfWeek: [5],
        at: '18:00',
        timezone: 'Asia/Shanghai',
        target: { projectId: seeded.reportProjectId, threadId: null, generation: 0 },
        nextFireAt: '2099-01-02T10:00:00.000Z',
        lastFiredAt: null,
        activeFireId: null,
        backoffUntil: null,
        backoffStep: 0,
        backoffOriginAt: null,
      },
      {
        id: 'work-settled-1',
        version: 1,
        actor: 'work',
        source: 'owner',
        enabled: false,
        pauseReason: 'thread_settled',
        title: '已收尾目标任务',
        prompt: '检查日报',
        delivery: 'session',
        recurrence: 'daily',
        at: '10:00',
        timezone: 'Asia/Shanghai',
        target: { projectId: seeded.reportProjectId, threadId: seeded.settledThreadId, generation: 1 },
        nextFireAt: null,
        lastFiredAt: null,
        activeFireId: null,
        backoffUntil: null,
        backoffStep: 0,
        backoffOriginAt: null,
      },
      {
        id: 'work-manual-paused-1',
        version: 1,
        actor: 'work',
        source: 'owner',
        enabled: false,
        title: '手动暂停工作任务',
        prompt: '保留手动暂停',
        delivery: 'session',
        recurrence: 'daily',
        at: '11:00',
        timezone: 'Asia/Shanghai',
        target: { projectId: seeded.otherProjectId, threadId: null, generation: 0 },
        nextFireAt: null,
        lastFiredAt: null,
        activeFireId: null,
        backoffUntil: null,
        backoffStep: 0,
        backoffOriginAt: null,
      },
    ],
    fires: [],
    runs: [
      {
        id: 'wrun-live',
        taskId: 'work-delegated-1',
        title: '周五周报',
        actor: 'work',
        source: 'yueyue',
        trigger: 'scheduled',
        status: 'success',
        reason: null,
        delivery: 'accepted',
        scheduledAt: '2026-12-25T10:00:00.000Z',
        createdAt: '2026-12-25T10:00:00.000Z',
        startedAt: '2026-12-25T10:00:01.000Z',
        endedAt: '2026-12-25T10:00:10.000Z',
        sessionId: null,
        epoch: null,
        messageId: null,
        projectId: seeded.reportProjectId,
        threadId: seeded.liveThreadId,
        turnId: seeded.liveTurnId,
      },
      {
        id: 'wrun-missing',
        taskId: 'work-delegated-1',
        title: '周五周报',
        actor: 'work',
        source: 'yueyue',
        trigger: 'scheduled',
        status: 'success',
        reason: null,
        delivery: 'accepted',
        scheduledAt: '2026-12-24T10:00:00.000Z',
        createdAt: '2026-12-24T10:00:00.000Z',
        startedAt: '2026-12-24T10:00:01.000Z',
        endedAt: '2026-12-24T10:00:05.000Z',
        sessionId: null,
        epoch: null,
        messageId: null,
        projectId: seeded.reportProjectId,
        threadId: '00000000-0000-4000-8000-00000000dead',
        turnId: '00000000-0000-4000-8000-00000000beef',
      },
    ],
  }))

  // Wrapper around real page-server that supplies a deterministic offline sendTurn callback.
  const serverFixture = join(temp, 'server-fixture.mjs')
  writeFileSync(serverFixture, `
    import { runDesktopParent } from ${JSON.stringify(new URL('../../desktop/page-server.ts', import.meta.url).href)}
    await runDesktopParent({
      sendTurn: async (text) => ({ text: '已收到日程提醒：' + text }),
    })
  `)

  const configHeader = petBuildConfig()
    .replace(/^#define CHONKYFISH_PAGE_SERVER .+$/m, '#define CHONKYFISH_PAGE_SERVER ' + JSON.stringify(serverFixture))
  writeFileSync(join(temp, 'PetBuildConfig.h'), configHeader)

  buildSync({
    entryPoints: [join(root, 'core/modules/avatar/algorithms/player.ts')],
    bundle: true, platform: 'neutral', format: 'iife', globalName: 'ChonkyFishAvatar',
    outfile: join(temp, 'avatar-player.js'),
  })
  buildAppearance(temp)
  buildWelcome(temp)
  buildWorkPage(join(temp, 'work.html'))
  buildWorkVisual(temp)
  buildWorkBrowser(temp)
  buildWorkIssue(temp)
  buildWorkShell(temp)
  symlinkSync(join(root, 'assets/avatar/random'), join(temp, 'random'))

  execFileSync('clang', [
    '-fobjc-arc', '-Wall', '-Werror', '-mmacosx-version-min=14.0', '-I', src, '-I', temp,
    ...['Cocoa', 'WebKit', 'QuartzCore', 'JavaScriptCore', 'IOKit', 'Intents', 'CoreGraphics', 'ImageIO', 'UniformTypeIdentifiers', 'QuickLookUI', 'AVFoundation', 'Speech', 'Accelerate', 'Security', 'LocalAuthentication'].flatMap(name => ['-framework', name]),
    '-larchive', join(src, 'WorkPreviewOffice.m'),
    '-o', join(temp, 'st-window'),
    join(root, 'app/macos/tests/scheduled-tasks-window.m'),
    ...['WorkApplicationIcon', 'WorkTerminal', 'WorkTabMenu', 'WorkBrowser', 'WorkMiniPlayer', 'WorkComposer', 'WorkDetails', 'PanelAppearance', 'PanelWelcome', 'WorkDictation', 'CompanionVoice', 'SpeakerProfile', 'SpeakerWorkerSession', 'SpeakerAudioCapture', 'WorkFilePanel', 'WorkPreviewFiles', 'WorkVisualStore', 'WorkHostProcess', 'PetWindow', 'PetBubbleController', 'PetView', 'PetQuickInputView', 'PetSpeechBubbleView',
      'PetPowerGuard', 'PetHostProcess', 'PetOverlayLayout', 'PetChatClient'].map(name => join(src, name + '.m')),
  ], { stdio: 'inherit' })

  // Fresh default install must open directly into authorized management without manual enabling.
  run('authorized')

  const host = await startPageServer({ homeRoot: data })
  try {
    host.setEnabled({ id: DESKTOP.scheduledTasks.pluginId, enabled: false, revision: host.catalog.revision })
  } finally {
    await host.close()
  }

  run('unauthorized')
  assert.equal(existsSync(dsh), false)
  console.log('PASS macOS scheduled tasks WKWebView integration & security suite')
} finally {
  rmSync(temp, { recursive: true, force: true })
}
