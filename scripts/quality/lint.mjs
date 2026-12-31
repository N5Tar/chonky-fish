import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const config = fileURLToPath(new URL('../../.oxlintrc.json', import.meta.url))

export function lintSources(paths) {
  return paths.filter(file => /\.(?:[mc]?[jt]s|[jt]sx)$/.test(file) &&
    !file.endsWith('.min.js') && !file.split('/').includes('vendor'))
}

function classify(diagnostics) {
  const errors = [], warnings = []
  for (const diagnostic of diagnostics) {
    const { filename, labels, code, message, severity } = diagnostic
    const { line, column } = labels?.[0]?.span ?? {}
    const text = [filename, line, column].filter(Boolean).join(':') + '  ' + (code || 'parse') + '  ' + message
    if (severity === 'warning') warnings.push(text)
    else errors.push(text)
  }
  return { errors, warnings }
}

export function lint(files, { arch = false, cwd = process.cwd(), configPath = config } = {}) {
  const binary = fileURLToPath(new URL('bin/oxlint', import.meta.resolve('oxlint/package.json')))
  const flags = ['-c', configPath, '--disable-nested-config', '--format', 'json', '--no-ignore']
  if (arch) flags.push('-A', 'all', '-D', 'fish/layers', '-D', 'fish/no-use-effect', '-W', 'fish/review')
  const findings = []
  // Limit argv length on Windows. Pass paths as distinct arguments even when they contain spaces.
  for (let start = 0; start < files.length;) {
    let end = start, size = 0
    while (end < files.length && size < 16000) size += files[end++].length + 3
    const batch = files.slice(start, end)
    const result = spawnSync(process.execPath, [binary, ...flags, '--', ...batch], {
      cwd, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    })
    if (result.error) throw result.error
    let report
    try { report = JSON.parse(result.stdout) } catch {
      throw new Error(result.stderr || result.stdout || 'Oxlint 未输出有效报告')
    }
    if (report.number_of_files !== batch.length || (result.status !== 0 &&
      (result.status !== 1 || !report.diagnostics.some(d => d.severity === 'error')))) {
      throw new Error(result.stderr || 'Oxlint 未正常完成，扫描 ' + report.number_of_files + '/' + batch.length + ' 个文件')
    }
    findings.push(...report.diagnostics)
    start = end
  }
  return classify(findings)
}

export function reportLint(paths, { arch, verbose, cwd, configPath } = {}) {
  const files = lintSources(paths)
  if (!files.length) {
    console.log('未匹配 JS / TS 源码，跳过 lint。')
    return []
  }
  const { errors, warnings } = lint(files, { arch, cwd, configPath })
  console.log('Oxlint · ' + files.length + ' 个文件，错误 ' + errors.length + '，审查提示 ' + warnings.length)
  if (verbose) for (const message of warnings) console.log('提示  ' + message)
  else if (warnings.length) console.log('用 --verbose 查看平台判断和路由提示。')
  return errors
}
