import assert from 'node:assert/strict'
import test from 'node:test'
import manifest from '../../../package.json' with { type: 'json' }
import { selectTests } from '../algorithms/select-tests.mjs'

const guards = ['test:platform', 'test:resources']
const pr = { pr: true, platform: 'win32' }

test('文档和空变更免业务测试，对等清单和运行时 Markdown 仍需验证', () => {
  for (const paths of [[], ['docs/guide.md', 'README.md', 'core/modules/abs/README.md']]) {
    assert.deepEqual(selectTests(paths, pr), { scripts: [], manual: [] })
  }
  assert.deepEqual(selectTests(['docs/workbench-feature-parity.md']).scripts, ['test:parity'])
  assert.ok(selectTests(['app/desktop/work/AGENTS.md']).scripts.includes('test:desktop:work'))
  assert.ok(selectTests(['core/modules/memory/SKILL.md']).scripts.includes('test:memory'))
})

test('跨层改动合并套件，PR 涉及多个业务模块才升级到 npm test', () => {
  const diary = ['core/modules/diary/date.js', 'app/shared/storage/diary.js']
  assert.deepEqual(selectTests(diary, pr).scripts, [...guards, 'test:diary'])
  const paths = [...diary, 'app/shared/adapters/perception/http.js']
  assert.deepEqual(selectTests(paths).scripts, [...guards, 'test:diary', 'test:perception'])
  assert.deepEqual(selectTests(paths, pr).scripts.sort(), ['test'])
})

test('共享资源、桌面独立用例和业务代码直接选中对应套件', () => {
  for (const [path, suite] of [
    ['core/contracts/spec.js', 'test:parity'],
    ['core/modules/avatar/algorithms/player.ts', 'test:avatar'],
    ['assets/avatar/random/manifest.json', 'test:avatar'],
    ['scripts/avatar/import-random.py', 'test:avatar'],
    ['core/modules/voice/service.ts', 'test:voice'],
    ['app/shared/audio/web/capture.js', 'test:voice'],
    ['app/desktop/tests/run-abs-activity.mjs', 'test:abs'],
    ['app/desktop/ui/tests/run-social.mjs', 'test:social'],
    ['app/desktop/ui/companion/tests/run-voice-composer.mjs', 'test:voice'],
  ]) {
    assert.deepEqual(selectTests([path]), { scripts: [...guards, suite, ...(path.endsWith('.ts') ? ['typecheck'] : [])], manual: [] }, path)
  }
})

test('删除已登记模块仍选测，未登记的删除只提示一次', () => {
  const paths = ['core/modules/diary/date.js', 'old/one.js', 'old/two.js']
  const statuses = new Map(paths.map(path => [path, 'D']))
  const { scripts, manual } = selectTests(paths, { statuses })
  assert.deepEqual(scripts, [...guards, 'test:diary'])
  assert.equal(manual.length, 1)
  assert.match(manual[0], /已删除/)
})

test('桌面增量按功能选测，PR 通过聚合脚本去重', () => {
  const files = ['app/desktop/ui/work/issues.tsx', 'app/desktop/work/store.ts']
  assert.deepEqual(selectTests(files).scripts, [...guards, 'typecheck', 'test:desktop:work'])
  assert.deepEqual(selectTests(files, pr).scripts, [...guards, 'typecheck', 'test:desktop:work'])
  assert.deepEqual(selectTests(['app/desktop/ui/work/example.jsx', files[1]], pr).scripts, [...guards, 'test:desktop:work', 'typecheck'])
  const all = selectTests([...files, 'app/desktop/fish-runtime.ts', 'app/desktop/ui/welcome/client.ts'], pr)
  assert.deepEqual(all.scripts.sort(), [...guards, 'typecheck', 'test:desktop'].sort())
  assert.match(all.manual.join(' '), /macOS/)
  assert.deepEqual(selectTests(['app/desktop/work/jev/manager.ts'], pr).scripts, [...guards, 'typecheck', 'test:parity', 'test:jev'])
})

test('原生测试需单独验证，不启动原生、联网或长期实验脚本', () => {
  const { scripts, manual } = selectTests([
    'app/windows/native/Program.cs', 'app/macos/Sources/Pet/WorkWindow.m',
    'app/shared/platform/perception/native/source.m', 'scripts/voice/verify-aliyun.mjs',
  ], pr)
  assert.deepEqual(scripts, [...guards, 'test:parity', 'test:jev', 'test:perception', 'test:voice:aliyun'])
  assert.match(manual.join(' '), /Windows.*macOS.*感知/)
})

test('工作台增量包含 UI 子套件，独立登记且不在选测范围内的脚本显式提示', () => {
  for (const path of ['app/desktop/ui/work/tests/run-visual-blocks.mjs', 'app/desktop/ui/work/tests/run-browser-dock.mjs']) {
    const { scripts, manual } = selectTests([path])
    assert.ok(scripts.some(name => manifest.scripts[name].includes(path)))
    assert.deepEqual(manual, [])
  }
  const { scripts, manual } = selectTests(['app/desktop/work/protocol/tests/run-installed.mjs'])
  assert.ok(!scripts.includes('test:macos:work-cli'))
  assert.match(manual.join(' '), /test:macos:work-cli/)
})

test('质量检查与依赖改动保持轻量，未登记路径提示补测且不执行任意同名脚本', () => {
  for (const file of ['package.json', 'package-lock.json', '.oxlintrc.json', 'scripts/quality/check.mjs']) {
    assert.deepEqual(selectTests([file], pr).scripts, [...guards, 'test:quality'])
  }
  const unknown = selectTests(['core/modules/perception:live/file.js'], pr)
  assert.deepEqual(unknown.scripts, guards)
  assert.match(unknown.manual.join(' '), /补测/)
})

test('app/core/scripts 下 TS/TSX 与根 tsconfig.json/tsconfig.browser.json 附加 typecheck 并去重，不扩大到纯 JS 或外部路径', () => {
  assert.deepEqual(selectTests(['tsconfig.json'], pr), { scripts: [...guards, 'typecheck'], manual: [] })
  assert.deepEqual(selectTests(['tsconfig.browser.json'], pr), { scripts: [...guards, 'typecheck'], manual: [] })
  assert.deepEqual(selectTests(['tsconfig.browser.json'], { pr: false, platform: 'darwin' }), { scripts: [...guards, 'typecheck'], manual: [] })
  assert.deepEqual(
    selectTests(['tsconfig.browser.json'], { pr: true, platform: 'darwin', statuses: new Map([['tsconfig.browser.json', 'D']]) }),
    { scripts: [...guards, 'typecheck'], manual: [] },
  )
  assert.deepEqual(
    selectTests(['tsconfig.json', 'tsconfig.browser.json'], pr),
    { scripts: [...guards, 'typecheck'], manual: [] },
  )
  assert.deepEqual(
    selectTests(['app/desktop/ui/work/algorithms/selection-actions.ts']).scripts,
    [...guards, 'typecheck', 'test:parity', 'test:jev', 'test:work-ui'],
  )
  assert.deepEqual(
    selectTests(['app/desktop/ui/work/monitor.tsx', 'app/desktop/ui/work/algorithms/selection-actions.ts', 'tsconfig.json', 'tsconfig.browser.json'], pr).scripts,
    [...guards, 'typecheck', 'test:desktop:work'],
  )
  assert.deepEqual(selectTests(['core/modules/diary/types.ts'], pr).scripts, [...guards, 'test:diary', 'typecheck'])
  assert.deepEqual(selectTests(['scripts/quality/helper.ts'], pr).scripts, [...guards, 'typecheck', 'test:quality'])
  assert.deepEqual(selectTests(['app/shared/connections/types.mts', 'app/shared/connections/types.cts']).scripts, [...guards, 'typecheck', 'test:connections'])
  assert.deepEqual(
    selectTests(['core/modules/diary/a.ts', 'core/modules/schedule/b.ts'], pr).scripts,
    ['typecheck', 'test'],
  )
  const deleted = ['app/desktop/ui/work/old.ts']
  assert.ok(selectTests(deleted, { statuses: new Map(deleted.map(path => [path, 'D'])) }).scripts.includes('typecheck'))
  for (const file of [
    'app/desktop/ui/work/example.jsx', 'core/modules/diary/date.js', 'scripts/quality/check.mjs',
    'app/desktop/tsconfig.json', 'app/desktop/tsconfig.browser.json',
    'tsconfig.build.json', 'tsconfig.browser.build.json', 'tsconfig.json.bak', 'tsconfig.browser.json.bak',
    'tsconfig..browser.json', 'tsconfigXbrowser.json', 'tsconfig.BROWSER.json',
    'docs/example.ts', 'tools/helper.ts', 'helper.ts', 'app-extra/index.ts',
    'app/desktop/work/notes.ts.md',
  ]) {
    assert.ok(!selectTests([file], pr).scripts.includes('typecheck'), file)
  }
})

function cover(suite, seen = new Set()) {
  for (const part of (manifest.scripts[suite] || '').split('&&')) {
    const child = part.trim().match(/^npm run (test:[\w:-]+)$/)?.[1]
    if (child && !seen.has(child)) cover(child, seen.add(child))
  }
  return seen
}
const coreBusiness = new Set([...cover('test')].filter(s => !guards.includes(s)))
const tsConfigs = new Set(['tsconfig.json', 'tsconfig.browser.json'])
const expectsTs = p => !p.startsWith('docs/') && p !== 'LICENSE' &&
  (!p.endsWith('.md') || /^app\/desktop\/work\/(?:AGENTS\.md|skills\/)|^core\/modules\/memory\/SKILL\.md$/.test(p)) &&
  (tsConfigs.has(p) || /^(?:app|core|scripts)\/.+\.(?:[cm]?ts|tsx)$/.test(p))

test('四个单文件映射迁移为 TS/TSX/MTS/CTS 后保留专属套件，不丢不重不误扩', () => {
  const stems = [
    ['core/contracts/spec', 'js', 'test:parity', ['mjs', 'cjs', 'jsx']],
    ['app/desktop/tests/run-abs-activity', 'mjs', 'test:abs', ['js', 'cjs', 'jsx']],
    ['app/desktop/ui/tests/run-social', 'mjs', 'test:social', ['js', 'cjs', 'jsx']],
    ['app/desktop/ui/companion/tests/run-voice-composer', 'mjs', 'test:voice', ['js', 'cjs', 'jsx']],
  ]
  for (const [stem, origExt, suite, rejected] of stems) {
    for (const isPr of [false, true]) {
      for (const platform of ['darwin', 'win32']) {
        const opts = { pr: isPr, platform }
        assert.deepEqual(selectTests([`${stem}.${origExt}`], opts), { scripts: [...guards, suite], manual: [] })
        for (const ext of ['ts', 'tsx', 'mts', 'cts']) {
          const file = `${stem}.${ext}`
          const res = selectTests([file], opts)
          assert.ok(res.scripts.includes(suite), file)
          assert.equal(res.scripts.filter(s => s === 'typecheck').length, 1, file)
          assert.equal(new Set(res.scripts).size, res.scripts.length, file)
          assert.deepEqual(res.manual, [], file)
          assert.deepEqual(selectTests([file], { ...opts, statuses: new Map([[file, 'D']]) }), res)
        }
        for (const ext of rejected) {
          const res = selectTests([`${stem}.${ext}`], opts)
          assert.ok(!res.scripts.includes(suite) && !res.scripts.includes('typecheck'), `${stem}.${ext}`)
        }
      }
    }
    const expected = coreBusiness.has(suite) ? ['test', 'typecheck'] : [...guards, 'typecheck', suite, 'test:diary']
    assert.deepEqual(selectTests([`${stem}.ts`, 'core/modules/diary/date.ts'], pr).scripts.sort(), expected.sort())
  }
})

test('确定性属性测试覆盖 TS 漏选/误选/去重/不吞行为测试/删除/PR 聚合与返回独立性', () => {
  const seed = 0x20261230
  let state = seed
  const rand = () => {
    state = (state + 0x6d2b79f5) >>> 0
    const t = Math.imul(state ^ (state >>> 15), 1 | state)
    return (((t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t) ^ ((t + Math.imul(t ^ (t >>> 7), 61 | t)) >>> 14)) >>> 0
  }
  const pick = list => list[rand() % list.length]
  const dirs = [
    'app/desktop/ui/work/algorithms', 'app/desktop/ui/work', 'app/desktop/work', 'app/desktop/work/jev',
    'app/desktop/work/memories', 'app/desktop/ui/conversation', 'app/desktop/ui/companion/algorithms',
    'app/desktop/ui/welcome', 'app/desktop/storage', 'app/shared/adapters/diary', 'app/shared/storage/tasks',
    'app/shared/channels/social', 'app/shared/connections', 'app/shared/voice', 'app/shared/audio',
    'app/shared/platform/voice', 'app/shared/platform/perception/native', 'app/shared/platform',
    'app/shared/resources', 'app/shared/cua', 'app/shared/i18n', 'app/windows/native', 'app/macos/Sources',
    'app/unregistered', 'core/modules/diary', 'core/modules/schedule', 'core/modules/abs',
    'core/modules/skills-file', 'core/modules/computer', 'core/modules/issues', 'core/other',
    'scripts/quality', 'scripts/abs-iteration', 'scripts/voice', 'scripts/avatar', 'scripts/misc',
    'assets/avatar/random', 'docs', 'tools', 'app-extra',
  ]
  const exts = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.d.mts', '.d.cts', '.js', '.jsx', '.mjs', '.cjs', '.md', '.ts.md', '.TS']
  const specials = [
    'tsconfig.json', 'tsconfig.browser.json', 'app/desktop/tsconfig.json', 'app/desktop/tsconfig.browser.json',
    'tsconfig.build.json', 'tsconfig.browser.build.json', 'tsconfig.json.bak', 'tsconfig.browser.json.bak',
    'tsconfig..browser.json', 'tsconfigXbrowser.json', 'tsconfig.BROWSER.json', 'package.json',
    'package-lock.json', '.oxlintrc.json', 'assets/assets.json', 'LICENSE', 'docs/workbench-feature-parity.md',
    'docs/example.ts', 'root.ts', 'app/desktop/work/AGENTS.md', 'app/desktop/work/skills/guide.md',
    'core/modules/memory/SKILL.md', 'app/desktop/work/cua.ts', 'app/desktop/work/cua-helper.mts',
    'app/desktop/ui/work/tests/run-visual-blocks.mjs', 'app/desktop/work/protocol/tests/run-installed.mjs',
    'app/desktop/tests/episodic-012/search.test.mjs', 'core/modules/perception/tests/run-collector.mjs',
    'app/desktop/work/tests/run-cua.mjs', 'app/desktop/work/tests/run-memory-pipeline.mjs',
    'app/desktop/work/tests/run-agent-roles-cli.mjs',
  ]
  for (let i = 0; i < 300; i++) {
    const paths = Array.from({ length: 1 + (rand() % 8) }, (_, j) =>
      (rand() % 10 < 3) ? pick(specials) : `${pick(dirs)}/${rand() % 7 === 0 ? 'tests/' : ''}f${j % 4}${pick(exts)}`)
    const statuses = (rand() % 5 < 3) ? new Map(paths.map(p => [p, pick(['A', 'M', 'D'])])) : undefined
    const opts = { pr: (rand() & 1) === 1, platform: pick(['darwin', 'win32', 'linux']), statuses }
    const ctx = `seed=0x${seed.toString(16)} i=${i} pr=${opts.pr} platform=${opts.platform} paths=${JSON.stringify(paths)}`
    const res = selectTests(paths, opts)
    const wantTs = paths.some(expectsTs)
    assert.equal(res.scripts.includes('typecheck'), wantTs, ctx)
    assert.equal(new Set(res.scripts).size, res.scripts.length, ctx)
    assert.equal(new Set(res.manual).size, res.manual.length, ctx)
    const covered = new Set()
    for (const suite of res.scripts) cover(suite, covered)
    if (res.scripts.includes('test:desktop:work') || covered.has('test:desktop:work')) covered.add('test:memory-pipeline')
    for (const suite of res.scripts) assert.ok(!covered.has(suite), `${suite} covered in ${res.scripts} (${ctx})`)
    const cmp = paths.filter(p => !tsConfigs.has(p) && !manifest.scripts['test:memory:topics'].includes(p))
    const asJs = cmp.map(p => expectsTs(p) ? p.replace(/\.(?:[cm]?ts|tsx)$/, '.js') : p)
    const jsStatus = new Map(cmp.map((p, k) => [asJs[k], statuses?.get(p) === 'D' ? 'D' : 'M']))
    const tsStatus = new Map(cmp.map((p, k) => [p, jsStatus.get(asJs[k])]))
    const tsRes = selectTests(cmp, { pr: opts.pr, platform: opts.platform, statuses: tsStatus })
    const jsRes = selectTests(asJs, { pr: opts.pr, platform: opts.platform, statuses: jsStatus })
    assert.deepEqual(tsRes.scripts.filter(s => s !== 'typecheck'), jsRes.scripts, ctx)
    const norm = list => list.map(m => m.replace(/\.(?:[cm]?ts|tsx)"$/, '.js"'))
    assert.deepEqual(norm(tsRes.manual), norm(jsRes.manual), ctx)
    for (const cfg of ['tsconfig.json', 'tsconfig.browser.json']) {
      const withCfg = selectTests([...paths, cfg], opts)
      assert.equal(withCfg.scripts.filter(s => s === 'typecheck').length, 1, `${cfg} ${ctx}`)
      assert.deepEqual(withCfg.scripts.filter(s => s !== 'typecheck' && !guards.includes(s)), res.scripts.filter(s => s !== 'typecheck' && !guards.includes(s)), `${cfg} ${ctx}`)
    }
    const local = selectTests(paths, { pr: false, platform: opts.platform, statuses })
    const bizCount = [...new Set(local.scripts.flatMap(s => [s, ...cover(s)]))].filter(s => coreBusiness.has(s)).length
    if (opts.pr && bizCount > 1) assert.ok(res.scripts.includes('test') && res.scripts.includes('typecheck') === wantTs, ctx)
    const delRes = selectTests(paths, { pr: opts.pr, platform: opts.platform, statuses: new Map(paths.map(p => [p, 'D'])) })
    assert.deepEqual(delRes.scripts, res.scripts, ctx)
    assert.ok(delRes.manual.filter(m => m.includes('已删除')).length <= 1, ctx)
    assert.deepEqual(selectTests([...paths, ...paths], opts), res, ctx)
    assert.deepEqual(selectTests((function* () { yield* paths })(), opts), res, ctx)
  }
  const paths = ['app/desktop/ui/work/a.ts']
  const statuses = new Map([['app/other/b.ts', 'M']])
  const first = selectTests(paths, { statuses })
  first.scripts.push('fake')
  first.manual.push('fake')
  assert.deepEqual(selectTests(paths, { statuses }).manual, [])
  assert.ok(!selectTests(paths, { statuses }).scripts.includes('fake'))
  paths.push('app/other/b.ts')
  assert.match(selectTests(paths, { statuses }).manual.join(' '), /补测/)
  statuses.set('app/other/b.ts', 'D')
  assert.match(selectTests(paths, { statuses }).manual.join(' '), /已删除/)
})

test('共享 HTTP 正文和跨模块回归入口必须选中读写测试，重复路径不重复执行', () => {
  const suite = 'test:shared:io'
  const files = manifest.scripts[suite].match(/app\/shared\/\S+\.mjs/g)
  assert.equal(files.length, 2)
  for (const file of [...files, 'app/shared/http/json-body.js', 'app/shared/http/json-body.ts']) {
    const scripts = [...guards, ...(file.endsWith('.ts') ? ['typecheck'] : []), suite]
    assert.deepEqual(selectTests([file, file]), { scripts, manual: [] })
  }
  assert.ok(cover('test').has(suite))
})
