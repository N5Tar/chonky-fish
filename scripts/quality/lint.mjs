import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import known from './known-undefined.json' with { type: 'json' }

const config = fileURLToPath(new URL('../../.oxlintrc.json', import.meta.url))

export function lintSources(paths) {
  return paths.filter(file => /\.(?:[mc]?[jt]s|[jt]sx)$/.test(file) &&
    file !== 'client.js' && !file.endsWith('.min.js') && !file.split('/').includes('vendor'))
}

// The baseline is four exact lines, not a blanket exception for a file or a variable.
// Consume a line only once so that even a newly duplicated occurrence fails.
export function classify(diagnostics, read = file => readFileSync(file, 'utf8')) {
  const remaining = structuredClone(known)
  const errors = [], warnings = [], existing = []
  for (const diagnostic of diagnostics) {
    const { filename, labels, code, message, severity } = diagnostic
    const { line, column } = labels?.[0]?.span ?? {}
    const entry = remaining[filename]
    const text = [filename, line, column].filter(Boolean).join(':') + '  ' + (code || 'parse') + '  ' + message
    if (code === 'eslint(no-undef)' && entry && message === "'" + entry.identifier + "' is not defined.") {
      const source = read(filename).split(/\r?\n/)[line - 1]?.trim()
      const i = entry.lines.indexOf(source)
      if (i >= 0) {
        entry.lines.splice(i, 1)
        existing.push(text)
        continue
      }
    }
    if (severity === 'warning') warnings.push(text)
    else errors.push(text)
  }
  return { errors, warnings, existing }
}

export function lint(files, { arch = false, cwd = process.cwd(), configPath = config } = {}) {
  const binary = fileURLToPath(new URL('bin/oxlint', import.meta.resolve('oxlint/package.json')))
  const flags = ['-c', configPath, '--disable-nested-config', '--format', 'json', '--no-ignore']
  if (arch) flags.push('-A', 'all', '-D', 'fish/layers', '-W', 'fish/review')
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
  return classify(findings, file => readFileSync(join(cwd, file), 'utf8'))
}

export function reportLint(paths, { arch, strict, verbose, cwd, configPath } = {}) {
  const files = lintSources(paths)
  if (!files.length) {
    console.log('未匹配 JS / TS 源码，跳过 lint。')
    return []
  }
  const { errors, warnings, existing } = lint(files, { arch, cwd, configPath })
  console.log('Oxlint · ' + files.length + ' 个文件，新增错误 ' + errors.length +
    '，已知问题 ' + existing.length + '，审查提示 ' + warnings.length)
  if (!strict) for (const message of existing) console.log('已知  ' + message)
  if (verbose) for (const message of warnings) console.log('提示  ' + message)
  else if (warnings.length) console.log('用 --verbose 查看平台判断和路由提示。')
  return strict ? errors.concat(existing) : errors
}
