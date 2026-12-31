import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const installer = fileURLToPath(new URL('../hooks.mjs', import.meta.url))
const entry = new URL('../pre-commit.mjs', import.meta.url).href

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'fish hook-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = { ...process.env }
  for (const name of Object.keys(env)) if (/^GIT_/i.test(name)) delete env[name]
  env.GIT_CONFIG_GLOBAL = join(cwd, 'empty-config')
  env.GIT_CONFIG_NOSYSTEM = '1'
  function run(command, args) {
    const result = spawnSync(command, args, { cwd, env, windowsHide: true, encoding: 'utf8' })
    if (result.error) throw result.error
    return result
  }
  const git = (...args) => run('git', ['-c', 'core.autocrlf=false',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args])
  const hooks = action => run(process.execPath, [installer, action])
  function ok(...args) {
    const result = git(...args)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  function put(file, text, options) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), text, options)
  }
  ok('init', '--quiet', '-b', 'main')
  put('scripts/quality/pre-commit.mjs', 'import ' + JSON.stringify(entry) + '\n')
  const installed = hooks('install')
  assert.equal(installed.status, 0, installed.stderr)
  put('package.json', '{"scripts":{"test":"exit 1","test:platform":"exit 1","test:resources":"exit 1"}}\n')
  ok('add', 'package.json')
  return { cwd, git, ok, put, hooks }
}

test('首次提交和部分暂存只检查索引，保留工作区与未提交的修改', t => {
  const { cwd, git, ok, put } = fixture(t)
  const file = 'core/modules/diary/日期 工具.mjs'
  const good = 'export const value = 1\n'
  const bad = "import 'node:fs'\n"
  put(file, bad)
  ok('add', '--', file)
  put(file, good)
  const blocked = git('commit', '-qm', 'must fail')
  assert.equal(blocked.status, 1, blocked.stderr)
  assert.match(blocked.stderr, /日期 工具\.mjs/)
  assert.match(blocked.stderr, /fish\(layers\)/)
  assert.equal(ok('show', ':' + file), bad)
  ok('add', '--', file)
  put(file, bad)
  ok('commit', '-qm', 'index is valid')
  assert.equal(ok('show', 'HEAD:' + file), good)
  assert.equal(readFileSync(join(cwd, file), 'utf8'), bad)
})

test('提交前检查拦住暂存的 React useEffect，即使工作区已经移除', t => {
  const { git, ok, put } = fixture(t)
  const file = 'app/desktop/ui/view.tsx'
  put(file, "import { useEffect as effect } from 'react'\neffect(() => {}, [])\n")
  ok('add', '--', file)
  put(file, 'export const View = () => null\n')
  const blocked = git('commit', '-qm', 'must fail')
  assert.equal(blocked.status, 1, blocked.stderr)
  assert.match(blocked.stderr, /fish\(no-use-effect\)/)
})

test('工作台 git commit --only 只检查本次提交，其他暂存问题保留并在普通提交时被拦截', t => {
  const { git, ok, put } = fixture(t)
  put('README.md', 'initial\n')
  ok('add', 'README.md')
  ok('commit', '-qm', 'initial')
  put('other.js', 'unknownFunction()\n')
  ok('add', 'other.js')
  put('README.md', 'updated\n')
  ok('commit', '--only', '-qm', 'doc only', '--', 'README.md')
  assert.equal(ok('show', 'HEAD:README.md'), 'updated\n')
  assert.equal(ok('diff', '--cached', '--name-only').trim(), 'other.js')
  const blocked = git('commit', '-qm', 'must fail')
  assert.equal(blocked.status, 1, blocked.stderr)
  assert.match(blocked.stderr, /unknownFunction/)
})

test('凭证路径和冲突标记被拦截，成功提交不改动工作区', t => {
  const { git, ok, put } = fixture(t)
  put('.env.local', 'private\n')
  ok('add', '-f', '--', '.env.local')
  assert.match(git('commit', '-qm', 'private').stderr, /凭证文件/)
  ok('rm', '--cached', '.env.local')
  put('README.md', '<<<<<<< HEAD\n')
  ok('add', 'README.md')
  assert.match(git('commit', '-qm', 'conflict').stderr, /README\.md/)
  put('README.md', 'fixed\n')
  ok('add', 'README.md')
  ok('commit', '-qm', 'fixed')
  ok('rm', 'README.md')
  ok('commit', '-qm', 'delete only')
})

test('安装卸载可重复，不覆盖或删除其他钩子，不改 core.hooksPath', t => {
  const { hooks, put, ok, cwd } = fixture(t)
  assert.equal(hooks('install').status, 0)
  assert.equal(hooks('uninstall').status, 0)
  assert.equal(hooks('uninstall').status, 0)
  const path = '.git/hooks/pre-commit'
  put(path, '# custom\n')
  for (const action of ['install', 'uninstall']) assert.equal(hooks(action).status, 1)
  assert.equal(readFileSync(join(cwd, path), 'utf8'), '# custom\n')
  ok('config', 'core.hooksPath', 'elsewhere')
  assert.match(hooks('install').stderr, /core\.hooksPath/)
  assert.equal(ok('config', '--get', 'core.hooksPath').trim(), 'elsewhere')
})
