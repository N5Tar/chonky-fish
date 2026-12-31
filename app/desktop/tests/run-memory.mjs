/** 桌面记忆装配、旧技能保留与旧资料兼容。 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DESKTOP, FILES, HOME_DIR } from '../../../core/contracts/spec.ts'
import { createFishRuntime } from '../fish-runtime.ts'
import { install as installMemory } from '../modules/memory.ts'
import { startPageServer } from '../page-server.ts'

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error })
  }
}

function makeTempHome(prefix = 'chonkyfish-desktop-me-') {
  // realpathSync: macOS /var 是指向 /private/var 的符号链接，skills-file 会拒绝含符号链接祖先的目录。
  return mkdtempSync(join(realpathSync(tmpdir()), prefix))
}

await test('技能插件停用时不写旧索引，不调用技能服务或自行写库', async () => {
  const home = makeTempHome()
  const paths = { memory: join(home, 'memory'), skills: join(home, 'skills'), workspace: home }
  const runtime = createFishRuntime({
    sessionFile: join(home, 'session.json'),
    sendTurn: async () => ({ text: '收到' }),
  })
  let writes = 0
  try {
    const memory = await installMemory(runtime, {
      resources: { paths, spec: { PRESET: 'chonkyfish' }, getConfig: () => ({ memory: { enabled: true } }) },
      isActive: id => id !== 'companion.skills',
      skillsService: { run: async () => { writes += 1 } },
    })
    runtime.track(memory.close)
    await runtime.send('你好')
    await runtime.close()
    assert.equal(writes, 0)
    assert.equal(existsSync(paths.skills), false)
    assert.equal(existsSync(paths.memory), false)
  } finally {
    await runtime.close()
    rmSync(home, { recursive: true, force: true })
  }
})

await test('全新启动和对话不创建旧事件库、记忆技能或会话索引', async () => {
  const home = makeTempHome()
  const server = await startPageServer({
    homeRoot: home,
    sendTurn: async text => ({ text: `收到：${text}` }),
    logger: { warn: () => {} },
  })
  try {
    const base = `http://127.0.0.1:${server.port}`
    assert.equal(existsSync(join(home, HOME_DIR, FILES.skills, 'memory.json')), false)
    const skillsList = await (await fetch(`${base}/chonkyfish/skills`)).json()
    assert.equal(skillsList.ok, true)
    assert.equal(skillsList.data.items.some(item => item.skillId === 'memory'), false)

    const turnRes = await fetch(`${base}/desktop/turn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '我最近很喜欢 Minecraft' }),
    })
    assert.equal(turnRes.status, 200)
    assert.deepEqual(await turnRes.json(), { ok: true, text: '收到：我最近很喜欢 Minecraft' })

    assert.equal(existsSync(join(home, HOME_DIR, 'events.db')), false)
    assert.ok(server.modules.memory.episodes)
    await server.modules.memory.close()
    assert.equal(existsSync(join(home, HOME_DIR, FILES.memory, 'sessions')), false)
  } finally {
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
})

await test('旧插件偏好与旧库不影响聊天、记忆、本机感知和用户自定义技能', async () => {
  const home = makeTempHome()
  const options = { homeRoot: home, sendTurn: async () => ({ text: '收到' }), logger: { warn() {} } }
  let second
  try {
    const first = await startPageServer(options)
    const active = first.catalog.active
    try {
      await first.runtime.send('今天天气不错')
    } finally {
      await first.close()
    }

    const file = join(home, DESKTOP.dataDir, DESKTOP.files.pluginState)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    saved.selection['companion.events'] = true
    writeFileSync(file, JSON.stringify(saved))
    const database = join(home, HOME_DIR, 'events.db')
    writeFileSync(database, 'legacy data')
    const before = statSync(database)
    // 修改已有 memory 技能，验证重启不会覆盖用户自定义内容
    const memorySkillPath = join(home, HOME_DIR, FILES.skills, 'memory.json')
    mkdirSync(join(home, HOME_DIR, FILES.skills), { recursive: true })
    const customSkill = { skillId: 'memory', snapshots: [{ guide: '自定义补充' }] }
    writeFileSync(memorySkillPath, JSON.stringify(customSkill))

    second = await startPageServer(options)
    assert.deepEqual(second.catalog.active, active)
    assert.ok(second.modules.memory.episodes)
    assert.ok(second.modules.perception.getService())
    assert.equal(second.modules.events, undefined)
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(file, 'utf8')).selection, 'companion.events'), false)
    const base = 'http://127.0.0.1:' + second.port
    assert.equal((await fetch(base + '/chonkyfish/events')).status, 404)
    const afterRestartSkill = JSON.parse(readFileSync(memorySkillPath, 'utf8'))
    assert.deepEqual(afterRestartSkill, customSkill)
    const skills = args => second.runtime.tools.execute('fish_skill', args).then(JSON.parse)
    const listed = await skills({ action: 'list' })
    assert.equal(listed.ok, true)
    assert.doesNotMatch(JSON.stringify(listed), /"memory"|自定义补充/)
    assert.equal((await skills({ action: 'read', skillId: 'memory', section: 'guide' })).error.code, 'NOT_FOUND')

    await second.runtime.send('我超爱吃豚骨拉面')
    assert.equal(second.runtime.getMessages().at(-1).text, '收到')
    await second.close()
    second = null
    assert.equal(statSync(database).mtimeMs, before.mtimeMs)
    assert.equal(readFileSync(database, 'utf8'), 'legacy data')
    assert.equal(existsSync(join(home, HOME_DIR, FILES.perception, FILES.perceptionDatabase)), true)
  } finally {
    await second?.close()
    rmSync(home, { recursive: true, force: true })
  }
})

for (const item of results) {
  if (!item.ok) {
    console.error('FAIL', item.name)
    console.error(item.error)
    process.exitCode = 1
  } else {
    console.log('ok', item.name)
  }
}
if (results.some(item => !item.ok)) process.exit(1)
console.log(`${results.length} passed`)
