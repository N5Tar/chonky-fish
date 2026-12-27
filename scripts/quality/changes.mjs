import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

const git = (...args) => execFileSync('git', ['--literal-pathspecs', ...args], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 32 * 1024 * 1024,
})
const names = (...args) => git(...args).split('\0').filter(Boolean)

export function sources(scope) {
  return names('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...scope).filter(existsSync)
}

export function ensureClean() {
  if (git('status', '--porcelain=v1', '-z', '--untracked-files=normal')) {
    throw new Error('PR 检查只验证已提交版本。工作区有未提交文件，请先用 npm run check:changed。')
  }
}

export function revision(ref) {
  try { return git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim() }
  catch { throw new Error('找不到 Git 基准 ' + ref + '，请更新本地引用或用 --base 指定有效提交。') }
}

export function changes({ base, pr, scope }) {
  const head = revision('HEAD')
  const target = revision(base)
  const start = git('merge-base', target, head).trim()
  const range = pr ? [start, head] : [start]
  // Treat renames as deletion + addition to select tests for both modules.
  const pairs = names('diff', '--no-renames', '--name-status', '-z', ...range, '--', ...scope)
  const files = new Map()
  for (let i = 0; i < pairs.length; i += 2) files.set(pairs[i + 1], pairs[i])
  if (!pr) {
    for (const file of names('ls-files', '--others', '--exclude-standard', '-z', '--', ...scope)) files.set(file, 'A')
  }
  return { head, target, start, files, range }
}

export function sensitivePath(file) {
  return /(^|\/)(?:\.ai\/|\.env(?!\.example$)(?:\.|$)|id_rsa$|id_ed25519$)|\.(?:pfx|p12|key)$/i.test(file)
}

export function checkDiff({ range, files }, scope) {
  const problems = []
  try { git('diff', '--check', ...range, '--', ...scope) }
  catch (error) { problems.push(error.stdout?.trim() || error.stderr?.trim() || error.message) }
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const commands = Object.values(pkg.scripts).join(' ').split(/\s+/).map(token => token.replace(/^\.\//, ''))
  const windows = 'app/windows/tests/run.mjs'
  const windowsList = commands.includes(windows) && existsSync(windows) ? readFileSync(windows, 'utf8') : ''
  for (const [file, status] of files) {
    if (status === 'D') continue
    if (sensitivePath(file)) {
      problems.push(file + '  请移除本机数据或凭证文件')
    }
    if (status !== 'A') continue
    if (/(?:^|\/)tests\/(?:.*\/)?run(?:-[^/]*)?\.[cm]?[jt]s$|\.(?:spec|test)\.[cm]?[jt]sx?$/.test(file) &&
        !commands.includes(file) && !windowsList.includes("'" + file + "'")) {
      problems.push(file + '  新增测试入口未接入 package.json 或 Windows 测试清单')
    }
    if (/\.(?:[cm]?[jt]sx?|md|json|html|css|m|h|cs)$/.test(file) &&
        /^(?:<<<<<<< |>>>>>>> )/m.test(readFileSync(file, 'utf8'))) {
      problems.push(file + '  检测到合并冲突标记')
    }
  }
  return problems
}
