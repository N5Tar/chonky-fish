import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { DESKTOP, ROUTES } from '../../../core/contracts/spec.ts'
import { defaultDesktopHomeRoot } from '../../shared/platform/desktop-home.ts'
import { createResources } from '../../shared/resources/index.ts'
import { desktopPlugins } from '../modules/index.ts'
import { createPluginHost, createPluginGrantReader, planPlugins } from '../plugin-host.ts'
import { startPageServer } from '../page-server.ts'
import { activeMenus } from '../nav.ts'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cf-plugins-')))
const directory = join(root, DESKTOP.dataDir)
const { routes, files } = DESKTOP
const logger = { warn: () => {}, info: () => {} }
const start = (homeRoot = root) => startPageServer({ homeRoot, logger })
const startMatrixBaseline = async () => {
  const server = await start()
  if (!active(server, 'work.workspace')) set(server, 'work.workspace', true)
  if (!active(server, 'work.memories')) set(server, 'work.memories', true)
  return server
}
const get = (s, path, method = 'GET') => fetch('http://127.0.0.1:' + s.port + path, { method })
const set = (s, id, enabled) => s.setEnabled({ id, enabled, revision: s.catalog.revision })
const active = (s, id) => s.catalog.active.includes(id)
const byId = id => desktopPlugins.find(entry => entry.id === id)
const blank = { ...byId('pet.avatar'), native: undefined, start: () => {} }
const testEntry = (id, patch) => ({ ...blank, id, ...patch })

async function verifyHost() {
  const a = testEntry('a'), b = testEntry('b')
  assert.throws(() => planPlugins([a, a]), /重复/)
  assert.throws(() => planPlugins([a, { ...b, required: true }]), /授权所有者/)
  assert.throws(() => planPlugins([a, { ...b, defaultWith: a.id }]), /默认启用组/)
  assert.throws(() => planPlugins([a, { ...b, api: -1 }]), /无效/)
  assert.throws(() => planPlugins([{ ...a, requires: ['b'] }, { ...b, requires: ['a'] }]), /循环/)
  for (const patch of [{ tools: ['test'] }, { views: ['test'] }, { native: 'test' }]) {
    assert.throws(() => planPlugins([{ ...a, ...patch }, { ...b, ...patch }]), /重复/)
  }
  assert.throws(() => planPlugins([
    { ...a, paths: [{ kind: 'prefix', path: ROUTES.models }] },
    { ...b, paths: [{ kind: 'exact', path: ROUTES.modelsPage }] },
  ]), /冲突/)
  const trace = []
  const definitions = [
    testEntry('child', { requires: ['failed'] }),
    testEntry('missing', { requires: ['unknown'] }),
    testEntry('failed', { start({ track }) {
      track(() => trace.push('first'))
      track(() => trace.push('second'))
      throw new Error('error with private details')
    } }),
    testEntry('later', { requires: ['earlier'], start: () => ({ close: () => trace.push('later') }) }),
    testEntry('earlier', { start: () => ({ close: () => trace.push('earlier') }) }),
  ]
  const dir = join(root, 'contract')
  mkdirSync(dir)
  const host = createPluginHost({ definitions, directory: dir, logger })
  await host.start()
  assert.deepEqual(trace, ['second', 'first'])
  assert.deepEqual(host.catalog.active, ['earlier', 'later'])
  assert.equal(host.catalog.plugins.filter(p => p.status === 'blocked').length, 2)
  assert.doesNotMatch(JSON.stringify(host.catalog), /private details/)
  await assert.rejects(host.start(), /不可重复/)
  await Promise.all([host.close(), host.close()])
  assert.deepEqual(trace, ['second', 'first', 'later', 'earlier'])
  const upgraded = createPluginHost({ directory: dir, definitions: [
    testEntry('earlier', { permissions: ['more'] }), testEntry('later', { version: '2.0.0' }),
  ] })
  await upgraded.start()
  assert.deepEqual(upgraded.catalog.active, [])
  assert.ok(upgraded.catalog.plugins.every(p => p.error.includes('重新授权')))
  await upgraded.close()
  const lateDir = join(root, 'late')
  mkdirSync(lateDir)
  const afterReady = []
  const late = createPluginHost({ directory: lateDir, logger, definitions: [
    testEntry('async', { start({ signal }) {
      return { ready: Promise.resolve(), getFailure: () => new Error('failed after boot'), close() { afterReady.push(signal.aborted) } }
    } }),
    testEntry('downstream', { requires: ['async'], start: () => ({ close: () => afterReady.push('child') }) }),
    testEntry('other'),
  ] })
  await late.start()
  await late.settle()
  assert.deepEqual(late.catalog.active, ['other'])
  assert.deepEqual(afterReady, ['child', true])
  await late.close()
  console.log('ok 清单冲突、依赖失败、权限变更、局部回滚和逆序释放')
}

async function verifyWorkGrants() {
  const dir = join(root, 'work-grants')
  mkdirSync(dir)
  const file = join(dir, files.pluginState)
  const owner = 'work.workspace', visual = 'work.visual', side = 'work.inspector'
  const filesId = 'work.files', browser = 'work.browser', automation = 'work.browser.automation'
  const ids = [owner, visual, side, filesId, browser, automation]
  const definitions = ids.map(id => ({ ...byId(id), start() {} }))
  const reader = (entries = definitions, activated = ids) => createPluginGrantReader(dir, entries, new Set(activated))
  const enabled = reader()
  const row = (host, id) => host.catalog.plugins.find(item => item.id === id)
  const launch = async (entries = definitions) => {
    const host = createPluginHost({ definitions: entries, directory: dir, logger })
    await host.start()
    return host
  }
  assert.throws(() => planPlugins([{ ...byId(side), requires: [] }]), /附属插件/)
  let host = await launch()
  assert.deepEqual(host.catalog.active, ids)
  assert.ok(ids.every(id => !row(host, id).pendingRestart && enabled(byId(id))))
  assert.ok(!reader(definitions, ids.filter(id => id !== visual))(byId(owner)))
  const noBrowser = reader(definitions, ids.filter(id => id !== browser))
  assert.ok(noBrowser(byId(filesId)) && !noBrowser(byId(automation)))
  set(host, browser, false)
  assert.ok(enabled(byId(filesId)) && !enabled(byId(automation)))
  set(host, browser, true)
  assert.ok(enabled(byId(automation)))
  await host.close()

  const original = JSON.parse(readFileSync(file, 'utf8'))
  const issues = { ...byId('work.issues'), start() {} }
  assert.deepEqual(issues.requires, [owner])
  assert.deepEqual(issues.permissions, ['work.issues'])
  let issuesGrant
  for (const patch of [{}, { [issues.id]: false }, { [owner]: false }]) {
    writeFileSync(file, JSON.stringify({ schema: DESKTOP.plugins.preIssuesSchema, revision: 'previous',
      selection: { ...original.selection, ...patch } }))
    const entries = [...definitions, issues]
    host = await launch(entries)
    assert.equal(active(host, issues.id), active(host, owner) && patch[issues.id] !== false)
    if (active(host, issues.id)) {
      issuesGrant = JSON.parse(readFileSync(file, 'utf8')).selection[issues.id]
      const granted = reader(entries, [...ids, issues.id])
      assert.ok(granted(issues))
      set(host, issues.id, false)
      assert.ok(!granted(issues) && granted(byId(owner)))
    }
    await host.close()
  }
  const panel = { ...byId('work.details'), start() {} }
  for (const patch of [{}, { 'work.details': false }, { [owner]: false }]) {
    writeFileSync(file, JSON.stringify({ schema: DESKTOP.plugins.preDetailsSchema, revision: 'previous',
      selection: { ...original.selection, ...patch } }))
    host = await launch([...definitions, panel])
    assert.equal(active(host, panel.id), active(host, owner) && patch[panel.id] !== false)
    await host.close()
  }
  const providers = ['work.dsh','work.grok','work.cursor'].map(id => ({ ...byId(id), start() {} }))
  for (const patch of [{}, { 'work.grok':false }, { [owner]:false }]) {
    writeFileSync(file, JSON.stringify({ schema:DESKTOP.plugins.preProvidersSchema, revision:'previous',
      selection:{ ...original.selection, ...patch } }))
    host = await launch([...definitions,...providers])
    for (const provider of providers) assert.equal(active(host, provider.id), active(host, owner) && patch[provider.id] !== false)
    await host.close()
  }
  assert.equal(byId('work.computer'), undefined)
  const codex = { ...byId('work.codex'), start() {} }
  const withCodex = [...definitions, codex]
  rmSync(file)
  host = await launch(withCodex)
  assert.ok(active(host, codex.id))
  await host.close()
  const prior = JSON.parse(readFileSync(file, 'utf8'))
  for (const schema of [DESKTOP.plugins.preCleanupSchema, DESKTOP.plugins.schema]) {
    for (const patch of [{}, { [owner]: false }, { [codex.id]: false }]) {
      const expected = { ...prior.selection, ...patch }
      const selection = schema === DESKTOP.plugins.schema ? { ...expected, 'work.computer': 'a'.repeat(64) } : expected
      writeFileSync(file, JSON.stringify({ schema, revision: 'previous', selection }))
      host = await launch(withCodex)
      assert.equal(active(host, codex.id), !Object.keys(patch).length)
      await host.close()
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(saved.schema, DESKTOP.plugins.schema)
      assert.deepEqual(saved.selection, expected)
    }
  }
  const background = { ...byId('work.background'), start() {} }
  for (const patch of [{}, { [background.id]: false }, { [owner]: false }]) {
    writeFileSync(file, JSON.stringify({ schema: DESKTOP.plugins.preBackgroundSchema, revision: 'previous',
      selection: { ...original.selection, ...patch } }))
    host = await launch([...definitions, background])
    assert.equal(active(host, background.id), active(host, owner) && patch[background.id] !== false)
    await host.close()
  }
  const episodes = { ...byId('work.memories'), start() {} }
  for (const patch of [{}, { [episodes.id]: false }, { [owner]: false }]) {
    const selection = { ...original.selection }
    delete selection[episodes.id]
    writeFileSync(file, JSON.stringify({ schema: DESKTOP.plugins.preEpisodesSchema, revision: 'pre-episodes',
      selection: { ...selection, ...patch } }))
    host = await launch([...definitions, episodes])
    assert.equal(active(host, episodes.id), active(host, owner) && patch[episodes.id] !== false)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).schema, DESKTOP.plugins.schema)
    await host.close()
  }
  const chatDeps = ['companion.state', 'companion.persona', 'companion.chat'].map(id => ({ ...byId(id), start() {} }))
  const handoff = { ...byId('work.handoff'), start() {} }
  const report = { ...byId('work.handoff.report'), start() {} }
  const withHandoff = [...definitions, ...chatDeps, handoff]
  const withHandoffAndReport = [...withHandoff, report]
  rmSync(file)
  host = await launch(withHandoffAndReport)
  assert.equal(active(host, handoff.id), true)
  assert.equal(active(host, report.id), true)
  const handoffReportBase = JSON.parse(readFileSync(file, 'utf8')).selection
  const handoffBase = { ...handoffReportBase }
  delete handoffBase[report.id]
  await host.close()
  const missingHandoff = { ...handoffBase }
  delete missingHandoff[handoff.id]
  for (const [name, schema, selection, expectedHandoff, expectedReport, expectReauth] of [
    ['preWorkHandoff missing both with deps enabled', DESKTOP.plugins.preWorkHandoffSchema, missingHandoff, true, true, false],
    ['preWorkHandoff explicit false preserved', DESKTOP.plugins.preWorkHandoffSchema, { ...missingHandoff, [handoff.id]: false }, false, false, false],
    ['preWorkHandoff missing companion.chat stays off', DESKTOP.plugins.preWorkHandoffSchema, { ...missingHandoff, 'companion.chat': false }, false, false, false],
    ['preWorkHandoff missing work.workspace stays off', DESKTOP.plugins.preWorkHandoffSchema, { ...missingHandoff, [owner]: false }, false, false, false],
    ['preWorkHandoff stale fingerprint requires re-auth', DESKTOP.plugins.preWorkHandoffSchema, { ...missingHandoff, [handoff.id]: 'a'.repeat(64) }, false, false, true],
    ['preWorkHandoffReport missing report with handoff enabled', DESKTOP.plugins.preWorkHandoffReportSchema, handoffBase, true, true, false],
    ['preWorkHandoffReport explicit false preserved', DESKTOP.plugins.preWorkHandoffReportSchema, { ...handoffBase, [report.id]: false }, true, false, false],
    ['preWorkHandoffReport handoff false keeps report off', DESKTOP.plugins.preWorkHandoffReportSchema, { ...handoffBase, [handoff.id]: false }, false, false, false],
    ['preWorkHandoffReport stale fingerprint requires re-auth', DESKTOP.plugins.preWorkHandoffReportSchema, { ...handoffBase, [report.id]: 'c'.repeat(64) }, true, false, 'report'],
    ['current schema missing report is not recreated', DESKTOP.plugins.schema, handoffBase, true, false, false],
    ['current schema missing key is not recreated', DESKTOP.plugins.schema, missingHandoff, false, false, false],
    ['legacy schema missing companion.chat stays off', DESKTOP.plugins.legacySchema, { [owner]: original.selection[owner], 'companion.chat': false }, false, false, false],
  ]) {
    writeFileSync(file, JSON.stringify({ schema, revision: 'handoff-' + schema, selection }))
    host = await launch(withHandoffAndReport)
    assert.equal(active(host, handoff.id), expectedHandoff, name + ' (handoff)')
    assert.equal(active(host, report.id), expectedReport, name + ' (report)')
    if (expectReauth === true) assert.match(row(host, handoff.id).error, /重新授权/, name)
    if (expectReauth === 'report') assert.match(row(host, report.id).error, /重新授权/, name)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).schema, DESKTOP.plugins.schema, name)
    await host.close()
  }
  // Disabling report independently keeps work.handoff enabled and active.
  writeFileSync(file, JSON.stringify({ schema: DESKTOP.plugins.schema, revision: 'report-toggle', selection: handoffReportBase }))
  host = await launch(withHandoffAndReport)
  assert.equal(active(host, handoff.id), true)
  assert.equal(active(host, report.id), true)
  set(host, report.id, false)
  await host.close()
  host = await launch(withHandoffAndReport)
  assert.equal(active(host, handoff.id), true)
  assert.equal(active(host, report.id), false)
  await host.close()
  assert.equal(byId('work.tasks'), undefined)
  // Scheduled tasks management default-enable and upgrade matrix.
  const stDeps = ['companion.schedule', DESKTOP.scheduledTasks.pluginId].map(id => ({ ...byId(id), start() {} }))
  const stDefinitions = [...definitions, ...chatDeps, ...stDeps]
  const stDefaultOff = ['companion.pi', 'companion.codex', 'work.notice', 'connections.cua', 'work.cua', 'companion.cua-tools']
  rmSync(file)
  host = await launch(stDefinitions)
  assert.equal(active(host, 'companion.schedule'), true)
  assert.equal(active(host, DESKTOP.scheduledTasks.pluginId), true)
  const stBaseSelection = JSON.parse(readFileSync(file, 'utf8')).selection
  await host.close()
  const stMissing = { ...stBaseSelection }
  delete stMissing[DESKTOP.scheduledTasks.pluginId]
  for (const [name, schema, selection, expectedSchedule, expectedManage, expectReauth] of [
    ['preScheduledTasks missing key with schedule enabled', DESKTOP.plugins.preScheduledTasksSchema, stMissing, true, true, false],
    ['preScheduledTasks explicit false preserved', DESKTOP.plugins.preScheduledTasksSchema, { ...stMissing, [DESKTOP.scheduledTasks.pluginId]: false }, true, false, false],
    ['preScheduledTasks schedule false keeps manage off', DESKTOP.plugins.preScheduledTasksSchema, { ...stMissing, 'companion.schedule': false }, false, false, false],
    ['preScheduledTasks stale fingerprint requires re-auth', DESKTOP.plugins.preScheduledTasksSchema, { ...stMissing, [DESKTOP.scheduledTasks.pluginId]: 'd'.repeat(64) }, true, false, true],
    ['legacy schema with schedule enabled enables manage', DESKTOP.plugins.legacySchema, { 'companion.schedule': stBaseSelection['companion.schedule'] }, true, true, false],
    ['legacy schema with schedule false keeps manage off', DESKTOP.plugins.legacySchema, { 'companion.schedule': false }, false, false, false],
    ['current schema missing key is not recreated', DESKTOP.plugins.schema, stMissing, true, false, false],
  ]) {
    writeFileSync(file, JSON.stringify({ schema, revision: 'st-' + schema, selection }))
    host = await launch(stDefinitions)
    assert.equal(active(host, 'companion.schedule'), expectedSchedule, name + ' (schedule)')
    assert.equal(active(host, DESKTOP.scheduledTasks.pluginId), expectedManage, name + ' (manage)')
    if (expectReauth) assert.match(row(host, DESKTOP.scheduledTasks.pluginId).error, /重新授权/, name)
    for (const id of stDefaultOff) {
      if (byId(id)) assert.equal(active(host, id), false, name + ' default-off ' + id)
    }
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).schema, DESKTOP.plugins.schema, name)
    await host.close()
  }
  // Independent disable persists across restart without disabling companion.schedule.
  writeFileSync(file, JSON.stringify({ schema: DESKTOP.plugins.schema, revision: 'st-toggle', selection: stBaseSelection }))
  host = await launch(stDefinitions)
  assert.equal(active(host, 'companion.schedule'), true)
  assert.equal(active(host, DESKTOP.scheduledTasks.pluginId), true)
  set(host, DESKTOP.scheduledTasks.pluginId, false)
  await host.close()
  host = await launch(stDefinitions)
  assert.equal(active(host, 'companion.schedule'), true)
  assert.equal(active(host, DESKTOP.scheduledTasks.pluginId), false)
  await host.close()
  // Corrupt selection fails closed (recovery mode never auto-enables scheduled-tasks).
  writeFileSync(file, '{')
  host = await launch(stDefinitions)
  assert.equal(active(host, DESKTOP.scheduledTasks.pluginId), false)
  assert.match(row(host, DESKTOP.scheduledTasks.pluginId).error, /损坏/)
  assert.deepEqual(host.catalog.active, [])
  await host.close()
  for (const schema of [DESKTOP.plugins.preTasksSchema, DESKTOP.plugins.schema]) {
    for (const value of ['b'.repeat(64), false]) {
      writeFileSync(file, JSON.stringify({ schema, revision: 'retire-tasks-' + schema,
        selection: { ...original.selection, [issues.id]: issuesGrant, 'work.tasks': value } }))
      host = await launch([...definitions, episodes, issues])
      assert.equal(active(host, owner), true)
      assert.equal(active(host, issues.id), true)
      assert.equal(active(host, browser), true)
      const upgraded = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(upgraded.schema, DESKTOP.plugins.schema)
      assert.equal(Object.hasOwn(upgraded.selection, 'work.tasks'), false)
      assert.equal(upgraded.selection[owner], original.selection[owner])
      assert.equal(upgraded.selection[issues.id], issuesGrant)
      await host.close()
      host = await launch([...definitions, episodes, issues])
      assert.equal(host.catalog.revision, upgraded.revision)
      assert.equal(Object.hasOwn(JSON.parse(readFileSync(file, 'utf8')).selection, 'work.tasks'), false)
      await host.close()
    }
  }
  const usage = { ...byId('work.usage'), start() {} }
  for (const patch of [{}, { [usage.id]: false }, { [owner]: false }]) {
    writeFileSync(file, JSON.stringify({ schema: DESKTOP.plugins.preUsageSchema, revision: 'previous',
      selection: { ...original.selection, ...patch } }))
    host = await launch([...definitions, usage])
    assert.equal(active(host, usage.id), active(host, owner) && patch[usage.id] !== false)
    await host.close()
  }
  const terminal = { ...byId('work.terminal'), start() {} }
  for (const patch of [{}, { [terminal.id]: false }, { [owner]: false }]) {
    writeFileSync(file, JSON.stringify({ schema: DESKTOP.plugins.preTerminalSchema, revision: 'previous',
      selection: { ...original.selection, ...patch } }))
    host = await launch([...definitions, terminal])
    assert.equal(active(host, terminal.id), active(host, owner) && patch[terminal.id] !== false)
    await host.close()
  }
  const additions = ['work.attachments', 'work.dictation'].map(id => ({ ...byId(id), start() {} }))
  for (const patch of [{}, { 'work.dictation': false }, { [owner]: false }, { [side]: false }]) {
    writeFileSync(file, JSON.stringify({ schema: DESKTOP.plugins.preComposerSchema, revision: 'previous',
      selection: { ...original.selection, ...patch } }))
    host = await launch([...definitions, ...additions])
    assert.equal(active(host, 'work.attachments'), active(host, owner))
    assert.equal(active(host, 'work.dictation'), active(host, owner) && patch['work.dictation'] !== false)
    await host.close()
    const updated = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(updated.schema, DESKTOP.plugins.schema)
    delete updated.selection['work.attachments']
    writeFileSync(file, JSON.stringify(updated))
    host = await launch([...definitions, ...additions])
    assert.ok(!active(host, 'work.attachments'))
    await host.close()
  }
  const legacy = selection => writeFileSync(file, JSON.stringify({
    schema: DESKTOP.plugins.legacySchema, revision: 'old', selection,
  }))
  for (const attached of [{}, { [side]: false, [visual]: false }]) {
    legacy({ [owner]: original.selection[owner], ...attached })
    assert.ok(!enabled(byId(owner)))
    host = await launch()
    assert.deepEqual(host.catalog.active, ids)
    assert.ok(enabled(byId(automation)))
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.schema, DESKTOP.plugins.schema)
    assert.deepEqual(saved.selection, original.selection)
    assert.notEqual(saved.revision, 'old')
    await host.close()
    host = await launch()
    assert.equal(host.catalog.revision, saved.revision)
    await host.close()
  }
  legacy({ [owner]: original.selection[owner], [automation]: false })
  host = await launch()
  assert.deepEqual(host.catalog.active, ids.slice(0, -1))
  await host.close()
  for (const disabled of [false, '0'.repeat(64)]) {
    legacy({ [owner]: disabled })
    host = await launch()
    assert.deepEqual(host.catalog.active, [])
    assert.ok(!row(host, automation).enabled)
    await host.close()
  }
  // Once upgraded, lost grants and changed permissions must not be re-created.
  writeFileSync(file, JSON.stringify({ ...original, selection: { [owner]: original.selection[owner] } }))
  host = await launch()
  assert.deepEqual(host.catalog.active, [])
  assert.throws(() => set(host, automation, true), /请先启用/)
  assert.ok(!enabled(byId(owner)))
  assert.match(row(host, owner).error, /重新授权/)
  assert.deepEqual(row(host, owner).includes.map(item => item.id), ids.slice(1))
  set(host, owner, true)
  assert.equal(row(host, owner).error, undefined)
  await host.close()
  host = await launch()
  assert.deepEqual(host.catalog.active, ids)
  set(host, automation, false)
  set(host, owner, false)
  assert.ok(!enabled(byId(side)) && !enabled(byId(filesId)))
  assert.deepEqual(row(host, owner).includes.map(item => item.id), [visual, side])
  set(host, owner, true)
  assert.ok(!row(host, automation).enabled)
  await host.close()

  const upgraded = definitions.map(entry => entry.id === side ? { ...entry, version: '2.0.0' }
    : entry.id === visual || entry.id === browser ? { ...entry, permissions: [...entry.permissions, 'added'] } : entry)
  for (const id of [visual, side]) {
    const changed = definitions.map((entry, i) => entry.id === id ? upgraded[i] : entry)
    assert.ok(!reader(changed)(byId(owner)))
    host = await launch(changed)
    assert.deepEqual(host.catalog.active, [])
    assert.match(row(host, owner).error, /重新授权/)
    await host.close()
  }
  host = await launch(upgraded)
  set(host, owner, true)
  await host.close()
  host = await launch(upgraded)
  assert.deepEqual(host.catalog.active, [owner, visual, side, filesId])
  assert.match(row(host, browser).error, /重新授权/)
  set(host, browser, true)
  await host.close()
  host = await launch(upgraded)
  assert.deepEqual(host.catalog.active, ids.slice(0, -1))
  await host.close()
  console.log('ok 工作台合并授权、旧版升级、附属权限变化、独立停用与重启')
}

async function verifyAppearanceUpgrade() {
  const directory = join(root, 'appearance-upgrade')
  mkdirSync(directory)
  const path = join(directory, files.pluginState)
  const ids = ['desktop.plugins', 'desktop.appearance']
  const definitions = ids.map(id => ({ ...byId(id), start() {} }))
  const launch = async () => {
    const host = createPluginHost({ definitions, directory, logger })
    await host.start()
    const enabled = active(host, ids[1])
    await host.close()
    return enabled
  }
  assert.ok(await launch())
  const owner = JSON.parse(readFileSync(path, 'utf8')).selection[ids[0]]
  for (const [selection, enabled] of [[{ [ids[0]]: owner }, true], [{ [ids[0]]: owner, [ids[1]]: false }, false], [{}, false]]) {
    writeFileSync(path, JSON.stringify({ schema: DESKTOP.plugins.preAppearanceSchema, revision: 'old', selection }))
    assert.equal(await launch(), enabled)
    assert.equal(await launch(), enabled)
  }
}

async function verifyToggles() {
  const first = await start()
  try {
    await assert.rejects(start(), /另一桌面宿主/)
    assert.deepEqual(first.catalog.active, planPlugins(desktopPlugins).filter(p => p.defaultEnabled).map(p => p.id))
    assert.equal((await get(first, routes.plugins)).status, 200)
    assert.equal((await get(first, routes.plugins, 'POST')).status, 405)
    assert.equal((await get(first, '/desktop/host-status')).status, 404)
    assert.throws(() => set(first, 'desktop.plugins', false), /不可修改/)
    const revision = first.catalog.revision
    set(first, 'desktop.ui-kit', false)
    assert.throws(() => first.setEnabled({ id: 'desktop.ui-kit', enabled: true, revision }), /已变更/)
    assert.equal((await get(first, routes.uiKitPage)).status, 200)
    set(first, 'desktop.ui-kit', true)
    assert.ok(!first.catalog.plugins.find(p => p.id === 'desktop.ui-kit').pendingRestart)
    assert.ok(!active(first, 'companion.pi'))
    assert.ok(!active(first, 'companion.codex'))
    assert.ok(active(first, 'work.workspace') && active(first, 'work.browser.automation'))
    for (const id of ['work.codex', 'work.agy', 'work.dsh', 'work.grok', 'work.cursor']) assert.ok(active(first, id))
    assert.ok(!active(first, 'work.notice'))
    assert.ok(active(first, 'work.handoff'))
    assert.ok(active(first, 'work.handoff.report'))
    for (const id of ['connections.cua', 'work.cua', 'companion.cua-tools']) assert.ok(!active(first, id))
    set(first, 'work.notice', true)
    set(first, 'companion.pi', true)
    set(first, 'companion.codex', true)
    set(first, 'connections.cua', true)
    set(first, 'work.cua', true)
    set(first, 'companion.cua-tools', true)
    assert.ok(active(first, DESKTOP.scheduledTasks.pluginId))
  } finally { await first.close() }

  let count = 0
  for (const definition of desktopPlugins.filter(entry => !entry.required)) {
    const { id, views, tools, paths } = definition
    const previous = await startMatrixBaseline()
    try {
      assert.ok(active(previous, id), id)
      set(previous, id, false)
      assert.ok(active(previous, id))
    } finally { await previous.close() }
    const server = await startMatrixBaseline()
    try {
      assert.ok(!active(server, id))
      const expected = new Set()
      for (const entry of planPlugins(desktopPlugins)) {
        if (entry.id !== id && entry.requires.every(dep => expected.has(dep))) expected.add(entry.id)
      }
      assert.deepEqual(new Set(server.catalog.active), expected, id)
      for (const { path } of paths) assert.equal((await get(server, path)).status, 404, id + ' ' + path)
      for (const name of tools) assert.equal(server.runtime.tools.has(name), false, name)
      const menu = activeMenus(server.hostContext).map(([view]) => view)
      for (const view of views) {
        assert.ok(!menu.includes(view))
        const path = view === 'home' ? routes.page : routes.page + '?view=' + view
        assert.equal((await get(server, path)).status, 404, id)
      }
      if (id === 'connections.models') {
        assert.equal((await get(server, ROUTES.mcpPage)).status, 200)
        assert.ok(!active(server, 'companion.pi'))
        assert.equal((await server.runtime.send('没有模型')).ok, false)
      }
      if (id === 'companion.proactive' || id === 'companion.chat') {
        assert.ok(active(server, 'companion.schedule'))
        assert.equal((await get(server, ROUTES.schedule)).status, 200)
        assert.equal((await get(server, routes.schedulePage)).status, 200)
      }
      if (id === 'connections.mcp') assert.equal((await get(server, ROUTES.modelsPage)).status, 200)
      if (id === 'desktop.home') assert.equal((await get(server, routes.page + '?view=chat')).status, 200)
      if (id === 'companion.voice') assert.ok(!(await get(server, routes.page + '?view=chat').then(r => r.text())).includes(routes.voiceBundle))
      if (id === 'companion.chat') assert.equal(server.runtime.send, undefined)
      if (id === 'pet.avatar') assert.ok(!active(server, 'pet.quick-chat'))
      set(server, id, true)
      count++
    } finally { await server.close() }
    assert.deepEqual(server.runtime.routes.list(), [])
    assert.deepEqual(server.runtime.tools.available(), [])
  }
  assert.equal(existsSync(join(directory, files.workDirectory)), false)
  console.log('ok ' + count + ' 个可选插件逐个停用、重启、验证依赖、页面、工具和接口')
}

async function verifyRecovery() {
  const server = await start()
  try {
    for (const item of desktopPlugins) if (!item.required) set(server, item.id, false)
  } finally { await server.close() }
  const privateHome = join(root, 'empty')
  const privateDir = join(privateHome, DESKTOP.dataDir)
  mkdirSync(privateDir, { recursive: true })
  writeFileSync(join(privateDir, files.pluginState), readFileSync(join(directory, files.pluginState)))
  const resources = createResources({ env: {}, homeRoot: privateHome })
  const empty = await start(privateHome)
  try {
    assert.deepEqual(empty.catalog.active, ['desktop.plugins'])
    assert.equal(existsSync(resources.paths.home), false)
    assert.equal((await get(empty, routes.runtime)).status, 404)
    assert.equal((await get(empty, routes.page)).status, 404)
    assert.equal((await get(empty, routes.plugins)).status, 200)
    assert.deepEqual(empty.runtime.tools.available(), [])
    set(empty, 'companion.state', true)
  } finally { await empty.close() }
  mkdirSync(join(resources.paths.migration, 'transactions', 'broken'), { recursive: true })
  writeFileSync(join(resources.paths.migration, 'transactions', 'broken', 'transaction.json'), '{')
  const frozen = await start(privateHome)
  try {
    assert.deepEqual(frozen.catalog.active, ['desktop.plugins'])
    assert.equal(existsSync(resources.paths.hello), false)
    assert.equal((await get(frozen, ROUTES.state)).status, 404)
  } finally { await frozen.close() }
  writeFileSync(join(directory, files.pluginState), '{')
  writeFileSync(join(directory, files.running), '{}')
  const broken = await start()
  try {
    assert.ok(broken.catalog.interrupted)
    assert.deepEqual(broken.catalog.active, ['desktop.plugins'])
    assert.equal((await get(broken, routes.plugins)).status, 200)
    set(broken, 'desktop.home', true)
  } finally { await broken.close() }
  const repaired = await start()
  try {
    assert.ok(!repaired.catalog.interrupted)
    assert.deepEqual(repaired.catalog.active, ['desktop.plugins', 'desktop.home'])
  } finally { await repaired.close() }
  console.log('ok 空宿主、导入中断、授权损坏、强退恢复、逐项重新授权')
}

async function verifyControl() {
  const user = join(root, 'parent')
  const env = { ...process.env, HOME: user, USERPROFILE: user, CFFIXED_USER_HOME: user, LOCALAPPDATA: join(user, 'Local'),
    DSH_HOME: join(user, 'cli'), CHONKYFISH_DESKTOP_PARENT: '1' }
  const home = defaultDesktopHomeRoot({ env })
  env.CHONKYFISH_DESKTOP_HOME = home
  mkdirSync(env.DSH_HOME, { recursive: true })
  writeFileSync(join(env.DSH_HOME, 'marker'), 'CLI')
  // 模拟系统中可发现的运行中宿主，不启动或查询本机进程。
  writeFileSync(join(user, 'pgrep'), '#!/bin/sh\n: > "$HOME/probed"\necho 123\n', { mode: 0o700 })
  env.PATH = user + delimiter + env.PATH
  mkdirSync(join(home, 'companion'), { recursive: true })
  writeFileSync(join(home, 'companion', 'state.json'), JSON.stringify({ state: { name: '隔离测试鱼' } }))
  const child = spawn(process.execPath, [fileURLToPath(new URL('../page-server.ts', import.meta.url))], {
    env,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const timeout = setTimeout(() => child.kill('SIGKILL'), DESKTOP.plugins.startupTimeoutMs)
  const exited = once(child, 'exit')
  let catalog, result, drained = false, sawDefaultList = false, sawAfterDisable = false
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (line.startsWith('PLUGINS=')) catalog = JSON.parse(line.slice('PLUGINS='.length))
      if (line.startsWith('PORT=')) {
        assert.ok(catalog)
        assert.equal(Object.hasOwn(catalog, 'readOnly'), false)
        const port = Number(line.slice('PORT='.length))
        for (const id of ['companion.tools', 'companion.tasks', 'companion.voice', 'desktop.migration', 'work.dsh', 'work.handoff', 'work.handoff.report', DESKTOP.scheduledTasks.pluginId]) {
          assert.ok(catalog.active.includes(id), id)
        }
        assert.ok(!catalog.active.includes('companion.codex'))
        const response = await get({ port }, ROUTES.state)
        const { state, generation } = await response.json()
        assert.equal(state.name, '隔离测试鱼')
        const save = () => fetch('http://127.0.0.1:' + port + ROUTES.state, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ generation, state: { name: '桌面鱼' } }),
        })
        assert.equal((await save()).status, 204)
        assert.equal((await save()).status, 409)
        assert.equal((await (await get({ port }, ROUTES.state)).json()).state.name, '桌面鱼')
        child.stdin.write(JSON.stringify({ type: DESKTOP.scheduledTasks.command,
          requestId: 'default-list', revision: catalog.revision, input: { action: 'list' } }) + '\n')
      }
      if (line.startsWith(DESKTOP.scheduledTasks.reply + '=')) {
        const reply = JSON.parse(line.slice(DESKTOP.scheduledTasks.reply.length + 1))
        if (reply.requestId === 'default-list') {
          assert.equal(reply.ok, true, JSON.stringify(reply))
          assert.ok(Array.isArray(reply.items))
          sawDefaultList = true
          child.stdin.write(JSON.stringify({ type: 'plugins.set', revision: catalog.revision, id: DESKTOP.scheduledTasks.pluginId, enabled: false }) + '\n')
        } else if (reply.requestId === 'after-disable') {
          assert.equal(reply.ok, false)
          assert.equal(reply.error.code, 'DISABLED')
          sawAfterDisable = true
          child.stdin.end()
        } else {
          assert.fail('Unexpected scheduledTasks reply: ' + line)
        }
      }
      if (line.startsWith('PLUGIN_RESULT=')) {
        result = JSON.parse(line.slice('PLUGIN_RESULT='.length))
        assert.ok(result.ok)
        assert.equal(result.revision, catalog.revision)
        assert.ok(catalog.plugins.find(p => p.id === DESKTOP.scheduledTasks.pluginId).pendingRestart)
        child.stdin.write(JSON.stringify({ type: DESKTOP.scheduledTasks.command,
          requestId: 'after-disable', revision: catalog.revision, input: { action: 'list' } }) + '\n')
      }
      if (line === 'SHUTDOWN=OK') drained = true
    }
    assert.equal((await exited)[0], 0)
    assert.ok(drained && result.ok && sawDefaultList && sawAfterDisable)
    assert.ok(existsSync(join(home, 'desktop', files.pluginState)))
    assert.deepEqual(readdirSync(env.DSH_HOME), ['marker'])
    assert.equal(readFileSync(join(env.DSH_HOME, 'marker'), 'utf8'), 'CLI')
    assert.equal(existsSync(join(user, 'probed')), false)
    assert.equal(existsSync(join(home, DESKTOP.dataDir, files.running)), false)
  } finally { clearTimeout(timeout); if (child.exitCode === null) child.kill() }
  console.log('ok 独立 CLI 存在时陪伴可写、工作台授权有效，原生管道握手与自动排空')
}

try {
  await verifyHost()
  await verifyWorkGrants()
  await verifyAppearanceUpgrade()
  await verifyToggles()
  await verifyRecovery()
  await verifyControl()
} finally { rmSync(root, { recursive: true, force: true }) }
