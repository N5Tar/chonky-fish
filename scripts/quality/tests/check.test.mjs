import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../check.mjs', import.meta.url))

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'fish-quality-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = { ...process.env, npm_execpath: join(cwd, 'runner.cjs') }
  for (const name of Object.keys(env)) if (/^GIT_/i.test(name)) delete env[name]
  const options = { cwd, env, windowsHide: true, encoding: 'utf8' }
  function git(...args) {
    return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
      '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], options).trim()
  }
  function put(path, text) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), text)
  }
  function commit() {
    git('add', '-A')
    git('commit', '--quiet', '-m', 'fixture')
  }
  function check(expected, ...args) {
    const result = spawnSync(process.execPath, [cli, ...args], options)
    const output = result.stdout + result.stderr
    assert.equal(result.status, expected, output)
    return output
  }
  git('init', '--quiet', '-b', 'main')
  put('package.json', '{"scripts":{}}')
  put('core/modules/diary/date.js', 'export const value = 1\n')
  put('runner.cjs', [
    "if (process.argv[2] !== 'run') process.exit(2)",
    "console.log('ran', process.argv[3])",
    "if (process.env.FAIL === process.argv[3]) process.exit(3)",
    "if (process.env.DRIFT) require('node:fs').writeFileSync('dirty', 'test')",
  ].join('\n'))
  commit()
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  return { cwd, env, put, git, commit, check }
}

test('差异包括暂存、未暂存、删除和未跟踪文件，预览不执行脚本', t => {
  const { cwd, git, put, check } = fixture(t)
  renameSync(join(cwd, 'core/modules/diary/date.js'), join(cwd, 'new.js'))
  git('add', '-A')
  put('package.json', '{"scripts":{},"private":true}\n')
  put('core/modules/schedule/新 文件.js', 'export const a = 2\n')
  const plan = check(0, 'changed', '--plan')
  assert.match(plan, /4 个文件/)
  for (const suite of ['test:diary', 'test:quality', 'test:schedule']) assert.ok(plan.includes(suite))
  assert.doesNotMatch(plan, /ran test:/)
  const scoped = check(0, 'changed', '--plan', 'core/modules/schedule')
  assert.doesNotMatch(scoped, /test:diary|test:quality/)
  assert.match(check(1, 'changed', '--base', 'missing'), /找不到 Git 基准/)
})

test('脏工作区不能作为 PR 通过，缺少测试接线、敏感文件和冲突标记阻止运行', t => {
  const { put, check } = fixture(t)
  put('app/windows/tests/run-bad.mjs', 'export {}\n')
  put('notes.md', '<<<<<<< HEAD\n')
  put('.env.local', 'placeholder')
  assert.match(check(1, 'pr'), /未提交/)
  const output = check(1, 'changed')
  assert.match(output, /新增测试入口/)
  assert.match(output, /凭证文件/)
  assert.match(output, /冲突标记/)
  assert.doesNotMatch(output, /ran test:/)
  put('package.json', '{"scripts":{"test:example":"node app/windows/tests/run-bad.mjs"}}\n')
  assert.doesNotMatch(check(0, 'changed', 'app/windows'), /未接入/)
})

test('PR 绑定合并基点和 HEAD，捕获测试失败及检查中工作区变化', t => {
  const { git, put, check, env, commit } = fixture(t)
  assert.match(check(1, 'pr'), /没有 PR 改动/)
  const initial = git('rev-parse', 'HEAD')
  put('core/modules/diary/date.js', 'export const value = 2\n')
  commit()
  const output = check(0, 'pr')
  assert.ok(output.includes(initial) && output.includes(git('rev-parse', 'HEAD')))
  assert.match(output, /ran test:diary/)
  env.FAIL = 'test:platform'
  const failed = check(1, 'pr')
  assert.match(failed, /test:platform 失败/)
  assert.doesNotMatch(failed, /ran test:diary|自动检查通过/)
  delete env.FAIL
  env.DRIFT = '1'
  assert.match(check(1, 'pr'), /未提交/)
})

test('说明文档免行为测试，变更共享音频无需额外构建入口', t => {
  const { put, check } = fixture(t)
  put('README.md', '标题\n=======\n')
  assert.doesNotMatch(check(0, 'changed'), /ran test:/)
  put('app/shared/audio/web/capture.js', 'export const sampleRate = 16000\n')
  const output = check(0, 'changed')
  assert.match(output, /ran test:voice/)
  assert.doesNotMatch(output, /build\.mjs|npm run build/)
})

test('TS/TSX 与根 tsconfig.json 预览并调用 typecheck，且保留 lint 和行为测试', t => {
  const { cwd, put, commit, check } = fixture(t)
  put('core/modules/diary/date.js', 'export const value = 2\n')
  const jsPlan = check(0, 'changed', '--plan')
  assert.match(jsPlan, /test:diary/)
  assert.doesNotMatch(jsPlan, /typecheck/)
  put('app/desktop/ui/work/sample.tsx', 'export const view = (label: string) => <span title={label} />\n')
  put('tsconfig.json', '{}\n')
  const plan = check(0, 'changed', '--plan')
  assert.match(plan, /lint 2 个文件/)
  assert.equal(plan.match(/npm run typecheck/g)?.length, 1, plan)
  assert.match(plan, /npm run test:work-ui/)
  assert.doesNotMatch(plan, /ran /)
  const changed = check(0, 'changed')
  assert.match(changed, /Oxlint · 2 个文件/)
  assert.match(changed, /ran test:diary/)
  assert.match(changed, /ran typecheck/)
  assert.match(changed, /ran test:work-ui/)
  commit()
  const prPlan = check(0, 'pr', '--plan')
  assert.equal(prPlan.match(/npm run typecheck/g)?.length, 1, prPlan)
  assert.match(prPlan, /npm run test:desktop:work/)
  assert.doesNotMatch(prPlan, /ran /)
  const prOutput = check(0, 'pr')
  assert.match(prOutput, /Oxlint · 2 个文件/)
  assert.match(prOutput, /ran test:diary/)
  assert.match(prOutput, /ran typecheck/)
  assert.match(prOutput, /ran test:desktop:work/)
  rmSync(join(cwd, 'app/desktop/ui/work/sample.tsx'))
  const deletedPlan = check(0, 'changed', '--plan')
  assert.match(deletedPlan, /lint 0 个文件/)
  assert.equal(deletedPlan.match(/npm run typecheck/g)?.length, 1, deletedPlan)
  assert.match(deletedPlan, /npm run test:work-ui/)
})

test('类型检查允许宿主 Node API，同时拒绝页面和传递依赖泄漏的 Node 全局', t => {
  const { put, check } = fixture(t)
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const config = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8'))
  config.compilerOptions.typeRoots = [join(root, 'node_modules/@types')]
  put('tsconfig.json', JSON.stringify(config))
  put('tsconfig.browser.json', readFileSync(join(root, 'tsconfig.browser.json'), 'utf8'))
  put('app/desktop/work/host.ts', "import { resolve } from 'node:path'; export const dir = resolve(process.cwd())")
  put('app/desktop/work/shared.ts', 'export const bytes = Buffer.from("x")')
  put('app/desktop/ui/work/page.tsx', "import { bytes } from '../../work/shared.ts'; export const value = process.pid + bytes.length")
  const output = check(1, 'typecheck', '--pretty', 'false')
  assert.match(output, /shared\.ts.*Buffer/)
  assert.match(output, /page\.tsx.*process/)
  assert.doesNotMatch(output, /host\.ts\(/)
  assert.match(output, /tsconfig\.browser\.json.*失败/)
})
