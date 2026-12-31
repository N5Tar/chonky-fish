/**
 * ChonkyFish（大肥鱼）· 资源管理模块测试。
 *
 *   node app/shared/resources/tests/run-resources.mjs
 *
 * 覆盖：homeRoot 解析优先级 / home 布局（无任何旧目录迁移）/ 默认 config /
 * 配置消毒与 clamp / updateConfig 深合并与原子写 / clientState / spec 冻结。
 *
 * 全部用 mkdtempSync 建临时产品根，测完清理。
 */
import assert from 'node:assert/strict'
import { createLocalDiaryProvider } from '../../storage/diary.ts'
import { createCollectionPreferences } from '../../storage/perception/preferences.ts'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defaultDesktopHomeRoot } from '../../platform/desktop-home.ts'
import { createResources } from '../index.ts'
import {
  ASSETS,
  DEFAULT_CONFIG,
  FILES,
  HOME_DIR,
  LIMITS,
  PRESET,
  ROUTES,
  STORAGE_KEYS,
  VERSIONS,
  WORKSPACE_DIR,
} from '../../../../core/contracts/spec.ts'

const results = []
function test(name, fn) {
  try {
    const value = fn()
    if (value && typeof value.then === 'function') {
      return value.then(
        () => results.push({ name, ok: true }),
        (error) => results.push({ name, ok: false, error }),
      )
    }
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error })
  }
  return Promise.resolve()
}

function makeHome() {
  const root = mkdtempSync(join(tmpdir(), 'chonkyfish-resources-'))
  return {
    homeRoot: root,
    home: join(root, HOME_DIR),
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/* ------------------------------------------------------------------ */
/* spec                                                               */
/* ------------------------------------------------------------------ */

await test('spec: 资源规格冻结且字段齐全', () => {
  for (const value of [FILES, ROUTES, LIMITS, VERSIONS, STORAGE_KEYS, ASSETS, DEFAULT_CONFIG]) {
    assert.ok(Object.isFrozen(value))
  }
  assert.ok(Object.isFrozen(DEFAULT_CONFIG.proactive))
  assert.ok(Object.isFrozen(ASSETS.poses))
  assert.equal(PRESET, 'chonkyfish')
  assert.equal(HOME_DIR, 'companion')
  assert.equal(WORKSPACE_DIR, '小鱼塘')
})

await test('spec: localStorage key 只有当前版本（不含 legacy）', () => {
  assert.deepEqual(Object.keys(STORAGE_KEYS).sort(), ['panelState', 'session', 'workspace'])
  assert.equal('legacySession' in STORAGE_KEYS, false)
  assert.equal('legacyPanelStates' in STORAGE_KEYS, false)
})

/* ------------------------------------------------------------------ */
/* homeRoot / paths                                                     */
/* ------------------------------------------------------------------ */

await test('homeRoot: 显式目录优先于桌面环境变量和系统默认值，忽略 CLI 目录', () => {
  const workspace = makeHome()
  try {
    const user = workspace.homeRoot
    const env = { HOME: user, LOCALAPPDATA: join(user, 'Local'), DSH_HOME: join(user, 'cli') }
    assert.equal(defaultDesktopHomeRoot({ env, host: 'darwin' }), join(user, '.chonkyfish'))
    assert.equal(defaultDesktopHomeRoot({ env: { LOCALAPPDATA: 'C:\\Users\\Fish\\AppData\\Local' }, host: 'win32' }),
      'C:\\Users\\Fish\\AppData\\Local\\ChonkyFish')
    const product = process.platform === 'win32' ? join(env.LOCALAPPDATA, 'ChonkyFish') : join(user, '.chonkyfish')
    assert.equal(createResources({ env }).paths.state, join(product, 'companion', 'state.json'))
    env.CHONKYFISH_DESKTOP_HOME = join(user, 'custom')
    assert.equal(createResources({ env }).homeRoot, env.CHONKYFISH_DESKTOP_HOME)
    assert.equal(createResources({ env, homeRoot: user }).paths.state, join(user, 'companion', 'state.json'))
    env.CHONKYFISH_DESKTOP_HOME = '  '
    assert.equal(createResources({ env }).homeRoot, product)
  } finally {
    workspace.cleanup()
  }
})

await test('paths: 所有文件都在 home 下，工作区在 home/小鱼塘', () => {
  const resources = createResources({ homeRoot: join(tmpdir(), 'product') })
  const home = join(tmpdir(), 'product', HOME_DIR)
  assert.equal(resources.home, home)
  assert.deepEqual(resources.paths, {
    home,
    config: join(home, FILES.config),
    hello: join(home, FILES.hello),
    state: join(home, FILES.state),
    proactive: join(home, FILES.proactive),
    tasks: join(home, FILES.tasks),
    abs: join(home, FILES.abs),
    absActivityDatabase: join(home, FILES.abs, FILES.absActivityDatabase),
    skills: join(home, FILES.skills),
    perception: join(home, FILES.perception),
    perceptionDatabase: join(home, FILES.perception, FILES.perceptionDatabase),
    perceptionPreferences: join(home, FILES.perception, FILES.perceptionPreferences),
    voice: join(home, FILES.voice),
    voiceDatabase: join(home, FILES.voice, FILES.voiceDatabase),
    voiceCredentials: join(home, FILES.voice, FILES.voiceCredentials),
    diary: join(home, '日记'),
    memory: join(home, FILES.memory),
    schedule: join(home, FILES.schedule),
    models: join(home, FILES.models),
    mcp: join(home, FILES.mcp),
    cua: join(home, FILES.cua),
    personalProfile: join(home, '个人资料'),
    workspace: join(home, WORKSPACE_DIR),
    social: join(home, 'social'),
    socialConfig: join(home, 'social', 'config.json'),
    socialIdentities: join(home, 'social', 'identities.json'),
    socialInbox: join(home, 'social', 'inbox'),
    socialBindings: join(home, 'social', 'session-bindings.json'),
    socialMainDeliveries: join(home, 'social', 'main-deliveries.json'),
    socialReplies: join(home, 'social', 'replies.json'),
    socialPeerBindings: join(home, 'social', 'peer-bindings.json'),
    socialChannelReplies: join(home, 'social', 'channel-replies.json'),
    socialWebhooks: join(home, 'social', 'dingtalk-webhooks.json'),
    socialOperations: join(home, 'social', 'operations.json'),
    socialWorkspace: join(home, 'social', '会话'),
    migration: join(home, FILES.migration),
  })
  // 没有任何 legacy 路径字段
  assert.equal('legacyWorkspace' in resources.paths, false)
})

/* ------------------------------------------------------------------ */
/* layout                                                              */
/* ------------------------------------------------------------------ */

await test('layout: 建 home/工作区目录和默认 config.json，不碰旧路径', async () => {
  const workspace = makeHome()
  try {
    const resources = createResources({ homeRoot: workspace.homeRoot })
    const layout = await resources.ensureLayout()
    assert.equal(layout.home, workspace.home)
    assert.equal(layout.workspace, join(workspace.home, WORKSPACE_DIR))
    assert.equal(existsSync(workspace.home), true)
    assert.equal(existsSync(join(workspace.home, WORKSPACE_DIR)), true)
    assert.equal(existsSync(resources.paths.diary), true)
    assert.equal(existsSync(resources.paths.personalProfile), true)
    assert.equal(existsSync(resources.paths.voice), true)
    assert.equal(existsSync(resources.paths.memory), true)
    assert.equal(existsSync(resources.paths.config), true)
    // 工作区不在产品根直属目录下
    assert.equal(existsSync(join(workspace.homeRoot, WORKSPACE_DIR)), false)
    const config = JSON.parse(readFileSync(resources.paths.config, 'utf8'))
    assert.equal(config.version, VERSIONS.config)
    assert.equal(config.proactive.enabled, DEFAULT_CONFIG.proactive.enabled)
  } finally {
    workspace.cleanup()
  }
})

await test('layout: 可重复执行（幂等），且不覆盖已存在的 config.json', async () => {
  const workspace = makeHome()
  try {
    const resources = createResources({ homeRoot: workspace.homeRoot })
    await resources.ensureLayout()
    writeFileSync(resources.paths.config, JSON.stringify({ proactive: { enabled: false } }), 'utf8')
    await resources.ensureLayout()
    const config = resources.getConfig()
    assert.equal(config.proactive.enabled, false)
    // home 下只有预期文件，没有旧路径产物
    const names = readdirSync(workspace.home).sort()
    assert.ok(names.includes(FILES.config))
    assert.ok(names.includes(WORKSPACE_DIR))
  } finally {
    workspace.cleanup()
  }
})

await test('layout: 不读取或迁移 CLI 目录中的旧资料', async () => {
  const workspace = makeHome()
  try {
    const cli = join(workspace.homeRoot, 'cli')
    const old = join(cli, 'chonkyfish')
    mkdirSync(join(old, WORKSPACE_DIR), { recursive: true })
    writeFileSync(join(old, WORKSPACE_DIR, 'old.txt'), 'old')
    writeFileSync(join(old, FILES.config), JSON.stringify({ proactive: { enabled: !DEFAULT_CONFIG.proactive.enabled } }))
    writeFileSync(join(old, FILES.state), 'old state')
    const resources = createResources({ env: { CHONKYFISH_DESKTOP_HOME: workspace.homeRoot, DSH_HOME: cli } })
    await resources.ensureLayout()
    assert.equal(resources.getConfig().proactive.enabled, DEFAULT_CONFIG.proactive.enabled)
    assert.equal(existsSync(resources.paths.state), false)
    assert.equal(readFileSync(join(old, FILES.state), 'utf8'), 'old state')
    assert.deepEqual(readdirSync(cli), ['chonkyfish'])
    assert.deepEqual(readdirSync(resources.paths.workspace), [])
  } finally {
    workspace.cleanup()
  }
})

/* ------------------------------------------------------------------ */
/* config                                                              */
/* ------------------------------------------------------------------ */

await test('config: 文件缺失/坏 JSON 时回退默认值', () => {
  const workspace = makeHome()
  try {
    const resources = createResources({ homeRoot: workspace.homeRoot })
    assert.deepEqual(resources.getConfig(), JSON.parse(JSON.stringify({
      version: VERSIONS.config,
      abs: DEFAULT_CONFIG.abs,
      skills: { enabled: true },
      perception: { enabled: true, rawTtlMs: 3600000, summaryTtlMs: 604800000 },
      proactive: { enabled: true },
      diary: {
        enabled: true,
        maxContentChars: 50000,
      },
      memory: { enabled: true },
      voice: DEFAULT_CONFIG.voice,
    })))
    mkdirSync(workspace.home, { recursive: true })
    writeFileSync(resources.paths.config, '{not-json', 'utf8')
    assert.equal(resources.getConfig().proactive.enabled, true)
  } finally {
    workspace.cleanup()
  }
})

await test('config: 越界/非法字段被 clamp 或回退', () => {
  const workspace = makeHome()
  try {
    mkdirSync(workspace.home, { recursive: true })
    writeFileSync(
      createResources({ homeRoot: workspace.homeRoot }).paths.config,
      JSON.stringify({
        proactive: { enabled: 'yes' },
        eventEngine: { enabled: true },
        unknown: true,
      }),
      'utf8',
    )
    const config = createResources({ homeRoot: workspace.homeRoot }).getConfig()
    assert.equal(config.proactive.enabled, true)
    assert.equal(Object.hasOwn(config, 'eventEngine'), false)
    assert.equal('unknown' in config, false)
  } finally {
    workspace.cleanup()
  }
})

await test('config: diary 字段消毒 / clamp', () => {
  const workspace = makeHome()
  try {
    mkdirSync(workspace.home, { recursive: true })
    writeFileSync(
      createResources({ homeRoot: workspace.homeRoot }).paths.config,
      JSON.stringify({
        diary: {
          enabled: 'yes',
          enabledPresets: ['chonkyfish', '  ', 42, 'chonkyfish', 'other'],
          maxContentChars: 999999,
          schedule: { hour: 20 },
        },
      }),
      'utf8',
    )
    const config = createResources({ homeRoot: workspace.homeRoot }).getConfig()
    assert.equal(config.diary.enabled, true)
    assert.equal('enabledPresets' in config.diary, false, 'legacy preset restrictions are ignored')
    assert.equal(config.diary.maxContentChars, 200000)
    assert.equal('schedule' in config.diary, false)
  } finally {
    workspace.cleanup()
  }
})

await test('config: legacy diary enabledPresets is ignored on read and update', async () => {
  const workspace = makeHome()
  try {
    const resources = createResources({ homeRoot: workspace.homeRoot })
    await resources.ensureLayout()
    assert.equal('enabledPresets' in DEFAULT_CONFIG.diary, false)
    const initial = JSON.parse(readFileSync(resources.paths.config, 'utf8'))
    assert.equal('enabledPresets' in initial.diary, false)
    initial.diary.enabledPresets = ['restricted-preset']
    writeFileSync(resources.paths.config, JSON.stringify(initial), 'utf8')
    assert.equal('enabledPresets' in resources.getConfig().diary, false)
    for (const enabledPresets of [[], ['other'], 'chonkyfish', null]) {
      const next = await resources.updateConfig({ diary: { enabledPresets, maxContentChars: 60000 } })
      assert.deepEqual(next.diary, { enabled: true, maxContentChars: 60000 })
      assert.deepEqual(next.skills, initial.skills)
      assert.deepEqual(next.abs, initial.abs)
      assert.equal('enabledPresets' in JSON.parse(readFileSync(resources.paths.config, 'utf8')).diary, false)
    }
  } finally {
    workspace.cleanup()
  }
})

await test('config: updateConfig 深合并并原子落盘，重新读取可见', async () => {
  const workspace = makeHome()
  try {
    const resources = createResources({ homeRoot: workspace.homeRoot })
    await resources.ensureLayout()
    const next = await resources.updateConfig({ proactive: { enabled: false }, diary: { maxContentChars: 60000 } })
    assert.equal(next.proactive.enabled, false)
    assert.equal(next.diary.maxContentChars, 60000)
    const reopened = createResources({ homeRoot: workspace.homeRoot })
    assert.equal(reopened.getConfig().proactive.enabled, false)
    assert.equal(reopened.getConfig().diary.maxContentChars, 60000)
    // 落盘仍是合法 JSON（2 空格缩进 + 换行）
    const raw = readFileSync(resources.paths.config, 'utf8')
    assert.ok(raw.endsWith('\n'))
    assert.doesNotThrow(() => JSON.parse(raw))
  } finally {
    workspace.cleanup()
  }
})

await test('config: 非法 patch 不抛错，按消毒规则回退', async () => {
  const workspace = makeHome()
  try {
    const resources = createResources({ homeRoot: workspace.homeRoot })
    const next = await resources.updateConfig({ proactive: { enabled: 'nope' }, eventEngine: 'obsolete' })
    assert.equal(next.proactive.enabled, true)
    assert.equal(Object.hasOwn(next, 'eventEngine'), false)
  } finally {
    workspace.cleanup()
  }
})

await test('getConfig serves a stable pre-migration snapshot during maintenance', async () => {
  const workspace = makeHome()
  try {
    const resources = createResources({ homeRoot: workspace.homeRoot })
    await resources.ensureLayout()
    await resources.updateConfig({ skills: { enabled: true } })
    const before = resources.getConfig()
    resources.setMigrationMaintenance(true)
    writeFileSync(resources.paths.config, JSON.stringify({ ...before, skills: { enabled: false } }))
    assert.equal(resources.getConfig().skills.enabled, true)
    resources.setMigrationMaintenance(false)
    assert.equal(resources.getConfig().skills.enabled, false)
  } finally {
    workspace.cleanup()
  }
})

await test('migration gate: waits for admitted writes and rejects new writes during maintenance', async () => {
  const resources = createResources({ homeRoot: join(tmpdir(), 'product') })
  let release
  const admitted = resources.withMigrationWrite(() => new Promise(resolve => { release = resolve }))
  resources.setMigrationMaintenance(true)
  await assert.rejects(async () => resources.withMigrationWrite(async () => {}), error => error.code === 'MIGRATION_BUSY')
  await assert.rejects(() => resources.updateConfig({ proactive: { enabled: false } }), error => error.code === 'MIGRATION_BUSY')
  let drained = false, readStarted = false
  const waitingRead = resources.withMigrationRead(() => { readStarted = true; return 'consistent read' })
  const wait = resources.waitForMigrationWrites().then(() => { drained = true })
  await Promise.resolve()
  assert.equal(drained, false)
  assert.equal(readStarted, false)
  release()
  await Promise.all([admitted, wait])
  assert.equal(drained, true)
  resources.setMigrationMaintenance(false)
  assert.equal(await waitingRead, 'consistent read')
  assert.equal(readStarted, true)
})

/* ------------------------------------------------------------------ */
/* clientState                                                         */
/* ------------------------------------------------------------------ */

await test('clientState: 路径/路由/预设齐全且不含 token、不含 legacy', () => {
  const resources = createResources({ homeRoot: join(tmpdir(), 'product') })
  const state = resources.clientState()
  assert.equal(state.home, resources.home)
  assert.equal(state.homeRoot, join(tmpdir(), 'product'))
  assert.equal(state.preset, PRESET)
  assert.deepEqual(state.routes, ROUTES)
  assert.deepEqual(state.paths, {
    workspace: resources.paths.workspace,
    personalProfile: resources.paths.personalProfile,
    workspaceParent: resources.home,
    workspaceName: WORKSPACE_DIR,
  })
  assert.equal('token' in state, false)
  assert.equal('legacyWorkspace' in state.paths, false)
})

await test('config updates serialize merge and CAS without changing ABS mode', async () => {
  const workspace = makeHome()
  try {
    const resources = createResources({ homeRoot: workspace.homeRoot })
    await resources.ensureLayout()
    const old = resources.configRevision()
    const mode = resources.getConfig().abs.mode
    await Promise.all([
      resources.updateConfig({ abs: { timeScale: 2 } }),
      resources.updateConfig({ abs: { restHours: { enabled: true, start: '22:00', end: '07:00' } } }),
    ])
    assert.equal(resources.getConfig().abs.timeScale, 2)
    assert.equal(resources.getConfig().abs.restHours.start, '22:00')
    assert.equal(resources.getConfig().abs.mode, mode)
    await assert.rejects(resources.updateConfig({ abs: { timeScale: 3 } }, { expectedRevision: old }), error => error.code === 'STALE_TARGET' && error.outcome === 'not_applied')
    const revision = resources.configRevision()
    const results = await Promise.allSettled([
      resources.updateConfig({ abs: { timeScale: 4 } }, { expectedRevision: revision }),
      resources.updateConfig({ abs: { timeScale: 5 } }, { expectedRevision: revision }),
    ])
    assert.deepEqual(results.map(x => x.status), ['fulfilled', 'rejected'])
  } finally { workspace.cleanup() }
})

await test('voice config: sanitize defaults and deep merge voice preferences', async () => {
  const workspace = makeHome()
  try {
    const resources = createResources({ homeRoot: workspace.homeRoot })
    await resources.ensureLayout()
    const config = await resources.updateConfig({ voice: { endSilenceMs: 1800, tts: { voiceId: 'Microsoft Huihui Desktop' } } })
    assert.equal(config.voice.version, 1)
    assert.equal(config.voice.endSilenceMs, 1800)
    assert.equal(config.voice.tts.voiceId, 'Microsoft Huihui Desktop')
    assert.equal(config.voice.tts.rate, 0)
    assert.equal(config.voice.replyAudioEnabled, true)
    assert.equal(config.voice.tts.credentialRef, null)
    const aliyun = await resources.updateConfig({ voice: { tts: { providerId: 'aliyun-qwen-tts', credentialRef: 'DASHSCOPE_API_KEY', region: 'ap-southeast-1', workspaceId: 'workspace_123', voiceId: 'longanhuan_v3.1' } } })
    assert.equal(aliyun.voice.tts.providerId, 'aliyun-qwen-tts')
    assert.equal(aliyun.voice.tts.modelId, 'qwen-audio-3.1-tts-flash')
    const invalidCredential = await resources.updateConfig({ voice: { tts: { credentialRef: 'SECRET_VALUE' } } })
    assert.equal(invalidCredential.voice.tts.credentialRef, null)
    assert.notEqual(JSON.stringify(invalidCredential.voice).includes('SECRET_VALUE'), true)
  } finally { workspace.cleanup() }
})

await test('voice config: preserve unsupported future schema across other updates', async () => {
  const workspace = makeHome()
  try {
    const resources = createResources({ homeRoot: workspace.homeRoot })
    await resources.ensureLayout()
    const future = { version: 7, futurePolicy: { vendor: 'future', raw: [1, 2, 3] } }
    await resources.updateConfig({ voice: future })
    const updated = await resources.updateConfig({ proactive: { enabled: false } })
    assert.deepEqual(updated.voice, future)
    await assert.rejects(resources.updateConfig({ voice: { version: 1 } }), error => error.code === 'VOICE_CONFIG_UNSUPPORTED' && error.outcome === 'not_applied')
    assert.deepEqual(resources.getConfig().voice, future)
  } finally { workspace.cleanup() }
})

await test('维护屏障属性：等待已接纳的偏好写入，拒绝日记和配置写入，读取只见恢复后的版本', async () => {
  const workspace = makeHome()
  let seed = 0x9b1701
  function next() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed >>> 12
  }
  const r = createResources({ homeRoot: workspace.homeRoot })
  const date = '2026-12-31'
  const diary = createLocalDiaryProvider({ directory: r.paths.diary, ...r })
  const restore = createLocalDiaryProvider({ directory: r.paths.diary })
  try {
    await r.ensureLayout()
    for (let i = 0; i < 24; i++) {
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      const enabled = Boolean(next() % 2)
      const failSync = next() % 3 === 0
      const prefs = createCollectionPreferences(r.paths.perceptionPreferences, {
        ...r,
        async syncDirectory() {
          entered.resolve()
          await release.promise
          if (failSync) throw new Error('injected after rename')
        },
      })
      const write = prefs.write(enabled)
      await Promise.race([entered.promise, write])
      r.setMigrationMaintenance(true)
      let drained = false
      const barrier = r.waitForMigrationAccesses().then(() => { drained = true })
      const pending = []
      const revision = r.configRevision()
      for (let j = 0; j < 12; j++) {
        const op = next() % 5
        if (op < 2) {
          pending.push(op ? diary.read(date) : prefs.read())
          continue
        }
        const rejected = () => op === 2 ? prefs.write(!enabled)
          : op === 3 ? diary.write({ date, content: 'blocked' }, true)
            : r.updateConfig({ abs: { timeScale: 0 } })
        await assert.rejects(async () => rejected(), { code: 'MIGRATION_BUSY' })
      }
      assert.equal(drained, false)
      release.resolve()
      if (failSync) await assert.rejects(write, { code: 'PREFERENCE_WRITE_FAILED' })
      else assert.equal(await write, enabled)
      await barrier
      assert.equal(r.configRevision(), revision)
      const content = '恢复 ' + i
      await restore.write({ date, content }, true)
      r.setMigrationMaintenance(false)
      for (const value of await Promise.all(pending)) {
        if (typeof value === 'boolean') assert.equal(value, enabled)
        else assert.equal(value.content.trim(), content)
      }
      assert.equal(await prefs.createIfAbsent(!enabled), false)
      assert.equal(await prefs.read(), enabled)
    }
  } finally {
    r.setMigrationMaintenance(false)
    workspace.cleanup()
  }
})

/* -------------------------------------------------------------- report */

await new Promise((resolve) => setTimeout(resolve, 10))
const failures = results.filter((item) => !item.ok)
for (const failure of failures) {
  console.error('✗ ' + failure.name)
  if (failure.error) console.error(failure.error)
}
if (failures.length > 0) {
  console.error(`resources: ${results.length - failures.length}/${results.length} passed`)
  process.exitCode = 1
} else {
  console.log(`resources: ${results.length}/${results.length} passed`)
}
