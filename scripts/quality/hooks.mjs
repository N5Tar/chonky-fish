import { execFileSync, spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Linked worktrees share .git/hooks. Older branches may not ship the checker yet.
const hook = [
  '#!/bin/sh',
  '# ChonkyFish local pre-commit',
  'entry=scripts/quality/pre-commit.mjs',
  'if [ ! -f "$entry" ] && ! git ls-files --error-unmatch -- "$entry" >/dev/null 2>&1; then',
  '  echo "pre-commit: this checkout has no ChonkyFish checker, skipping." >&2',
  '  exit 0',
  'fi',
  'exec node "$entry"',
  '',
].join('\n')

function configure(action) {
  if (!['install', 'uninstall'].includes(action)) throw new Error('需要指定 install 或 uninstall。')
  const custom = spawnSync('git', ['config', '--get', 'core.hooksPath'], { windowsHide: true })
  if (custom.status !== 1) throw new Error('无法确认 Git 使用默认钩子目录，已保留现有 core.hooksPath 配置。')
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { encoding: 'utf8', windowsHide: true }).trim()
  const dir = join(common, 'hooks')
  const file = join(dir, 'pre-commit')
  const folder = lstatSync(dir, { throwIfNoEntry: false })
  if (folder && !folder.isDirectory()) throw new Error('钩子目录不是普通目录，已停止。')
  const current = lstatSync(file, { throwIfNoEntry: false })
  if (current && (!current.isFile() || readFileSync(file, 'utf8') !== hook)) {
    throw new Error('已有其他或手动修改的 pre-commit，未覆盖或移除 ' + file)
  }
  if (action === 'uninstall') {
    if (current) unlinkSync(file)
    console.log('本仓库已停用 ChonkyFish pre-commit。')
    return
  }
  if (!current) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, hook, { mode: 0o755, flag: 'wx' })
  }
  console.log('本仓库已启用 ' + file)
}

try { configure(process.argv[2]) } catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
