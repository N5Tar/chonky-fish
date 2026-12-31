import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { changes, checkDiff, ensureClean, revision, sources } from './changes.mjs'
import { lintSources, reportLint } from './lint.mjs'
import { selectTests } from './algorithms/select-tests.mjs'

function run(label, args) {
  console.log('\n> ' + label)
  const start = Date.now()
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(label + ' 失败 (' + (result.signal || result.status) + ')')
  console.log('✓ ' + label + '  ' + (Date.now() - start) + ' ms')
}

function main() {
  const [mode, ...args] = process.argv.slice(2)
  if (mode === 'typecheck') {
    const tsc = fileURLToPath(import.meta.resolve('typescript/bin/tsc'))
    for (const config of ['tsconfig.json', 'tsconfig.browser.json']) {
      run('tsc -p ' + config, [tsc, '-p', config, '--noEmit', ...args])
    }
    return
  }
  const pr = mode === 'pr'
  const standalone = mode === 'lint' || mode === 'arch'
  const { values, positionals: scope } = parseArgs({
    args, allowPositionals: !pr,
    options: {
      verbose: { type: 'boolean' }, strict: { type: 'boolean' },
      ...standalone ? {} : { base: { type: 'string', default: pr ? 'origin/main' : 'HEAD' }, plan: { type: 'boolean' } },
    },
  })
  if (standalone) {
    const files = sources(scope)
    if (scope.length && !lintSources(files).length) throw new Error('指定路径未匹配源码')
    const errors = reportLint(files, { ...values, arch: mode === 'arch' })
    if (errors.length) throw new Error(errors.join('\n'))
    return
  }

  if (pr && !values.plan) ensureClean()
  const snapshot = changes({ base: values.base, pr, scope })
  const { head, target, start, files } = snapshot
  const paths = [...files.keys()]
  console.log((values.plan ? '仅预览 · ' : '') + (pr ? 'PR 已提交差异' : '本地差异（含未跟踪文件）') +
    ' · ' + paths.length + ' 个文件\n基准 ' + values.base + ' ' + target + '\n合并基点 ' + start + '\nHEAD ' + head)
  if (!paths.length) {
    if (pr && !values.plan) throw new Error('相对基准没有 PR 改动，请核对 --base。')
    console.log('无匹配改动，未执行检查。')
    return
  }
  const { scripts, manual } = selectTests(paths, { pr, statuses: files })
  const allSources = paths.some(file => file === '.oxlintrc.json' || file.startsWith('scripts/quality/'))
  const candidates = allSources ? sources([]) : paths.filter(file => files.get(file) !== 'D')
  const steps = scripts.map(name => 'npm run ' + name)
  console.log('差异检查 · lint ' + lintSources(candidates).length + ' 个文件 · ' +
    (steps.join(' → ') || '无需业务测试'))
  for (const line of manual) console.log('待验证  ' + line)
  if (values.plan) return

  const errors = checkDiff(snapshot, scope).concat(reportLint(candidates, values))
  if (errors.length) throw new Error(errors.join('\n') + '\n静态检查未通过，未启动后续测试。')
  for (const name of scripts) {
    if (!process.env.npm_execpath) throw new Error('请通过 npm run 调用检查命令。')
    run('npm run ' + name, [process.env.npm_execpath, 'run', name])
  }
  if (pr) {
    ensureClean()
    if (revision('HEAD') !== head || revision(values.base) !== target) throw new Error('检查期间提交或基准发生变化，请重新运行。')
  }
  console.log('\n本地自动检查通过 · ' + scripts.length + ' 组测试' +
    (manual.length ? ' · 另有 ' + manual.length + ' 项待验证' : '') + (pr ? '\nHEAD ' + head : ''))
}

try { main() } catch (error) {
  console.error('检查失败 · ' + error.message)
  process.exitCode = 1
}
