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

test('只改说明文档不运行行为套件，生成物检查失败不改写 client.js', t => {
  const { put, check, cwd } = fixture(t)
  put('README.md', '标题\n=======\n')
  assert.doesNotMatch(check(0, 'changed'), /ran test:/)
  put('client.js', 'unchanged')
  put('app/dsh/build.mjs', "if (process.argv.includes('--check')) process.exit(1)\n")
  assert.match(check(1, 'changed'), /--check 失败/)
  assert.equal(readFileSync(join(cwd, 'client.js'), 'utf8'), 'unchanged')
})
