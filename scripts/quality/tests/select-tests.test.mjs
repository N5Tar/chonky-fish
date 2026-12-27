import assert from 'node:assert/strict'
import test from 'node:test'
import manifest from '../../../package.json' with { type: 'json' }
import { selectTests } from '../algorithms/select-tests.mjs'

const guards = ['test:platform', 'test:resources']
const pr = { pr: true, platform: 'win32' }

test('文档和空变更免业务测试，对等清单和运行时 Markdown 仍需验证', () => {
  for (const paths of [[], ['docs/guide.md', 'README.md', 'core/modules/abs/README.md']]) {
    assert.deepEqual(selectTests(paths, pr), { scripts: [], manual: [], buildClient: false })
  }
  assert.deepEqual(selectTests(['docs/workbench-feature-parity.md']).scripts, ['test:parity'])
  assert.ok(selectTests(['app/desktop/work/AGENTS.md']).scripts.includes('test:desktop:work'))
  assert.ok(selectTests(['core/modules/memory/SKILL.md']).scripts.includes('test:memory'))
})

test('跨层改动合并套件，PR 涉及多个业务模块才升级到 npm test', () => {
  const diary = ['core/modules/diary/date.js', 'app/shared/storage/diary.js']
  assert.deepEqual(selectTests(diary, pr).scripts, [...guards, 'test:diary'])
  const paths = [...diary, 'app/dsh/adapters/event-engine/index.js', 'app/shared/task-adapters/github.js']
  assert.deepEqual(selectTests(paths).scripts, [...guards, 'test:diary', 'test:event-engine:all', 'test:work-tasks'])
  assert.deepEqual(selectTests(paths, pr).scripts.sort(), ['test', 'test:work-tasks'])
})

test('仅构建真实客户端输入和生成物，不为测试文件触发构建', () => {
  for (const file of ['client.js', 'app/dsh/build.mjs', 'app/dsh/ui/runtime.js', 'app/dsh/client/voice/bootstrap.js',
    'app/dsh/adapters/voice/conversation.js', 'core/contracts/spec.js', 'core/modules/avatar/algorithms/player.js',
    'core/modules/voice/service.js', 'app/shared/audio/web/capture.js', 'assets/avatar/random/manifest.json']) {
    assert.equal(selectTests([file]).buildClient, true, file)
  }
  const { scripts, buildClient } = selectTests(['app/dsh/ui/hello/tests/run-client.mjs', 'app/dsh/host/index.js'])
  assert.ok(scripts.includes('test:hello'))
  assert.equal(buildClient, false)
})

test('桌面增量按功能选测，PR 通过聚合脚本去重并保留独立任务测试', () => {
  const files = ['app/desktop/ui/work/monitor.jsx', 'app/desktop/work/tasks/delivery.js']
  assert.deepEqual(selectTests(files).scripts, [...guards, 'test:parity', 'test:jev', 'test:work-ui', 'test:work-tasks'])
  assert.deepEqual(selectTests(files, pr).scripts, [...guards, 'test:desktop:work', 'test:work-tasks'])
  const all = selectTests([...files, 'app/desktop/fish-runtime.js', 'app/desktop/ui/welcome/client.js'], pr)
  assert.deepEqual(all.scripts.sort(), [...guards, 'test:desktop', 'test:work-tasks'].sort())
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
