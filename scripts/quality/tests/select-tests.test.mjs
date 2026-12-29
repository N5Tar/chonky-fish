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
    ['core/modules/avatar/algorithms/player.js', 'test:avatar'],
    ['assets/avatar/random/manifest.json', 'test:avatar'],
    ['scripts/avatar/import-random.py', 'test:avatar'],
    ['core/modules/voice/service.js', 'test:voice'],
    ['app/shared/audio/web/capture.js', 'test:voice'],
    ['app/desktop/tests/run-abs-activity.mjs', 'test:abs'],
    ['app/desktop/ui/tests/run-social.mjs', 'test:social'],
    ['app/desktop/ui/companion/tests/run-voice-composer.mjs', 'test:voice'],
  ]) {
    assert.deepEqual(selectTests([path]), { scripts: [...guards, suite], manual: [] }, path)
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
  const files = ['app/desktop/ui/work/monitor.jsx', 'app/desktop/work/details/index.js']
  assert.deepEqual(selectTests(files).scripts, [...guards, 'test:desktop:work'])
  assert.deepEqual(selectTests(files, pr).scripts, [...guards, 'test:desktop:work'])
  const all = selectTests([...files, 'app/desktop/fish-runtime.js', 'app/desktop/ui/welcome/client.js'], pr)
  assert.deepEqual(all.scripts.sort(), [...guards, 'test:desktop'].sort())
  assert.match(all.manual.join(' '), /macOS/)
  assert.deepEqual(selectTests(['app/desktop/work/jev/manager.js'], pr).scripts, [...guards, 'test:parity', 'test:jev'])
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
