/**
 * Explicit offline maintenance CLI for the workbench SQLite database.
 * Read-only check by default; in-place VACUUM runs only with explicit --apply.
 * Never falls back to HOME, CHONKYFISH_DESKTOP_HOME, LOCALAPPDATA, or default product root.
 */
import { parseArgs } from 'node:util'
import { MaintenanceError, maintainWorkStorage } from '../app/desktop/work/storage-maintenance.ts'

const USAGE = [
  '用法: node scripts/work-storage-maintenance.mjs --home-root <绝对路径> [--apply] [--json] [--help]',
  '',
  '选项:',
  '  --home-root <路径>  显式指定产品根目录（必填，绝不使用默认真实 home）',
  '  --apply             显式执行原位 VACUUM 压实（默认仅只读检查）',
  '  --json              以 JSON 输出报告',
  '  --help              显示帮助',
].join('\n')

function formatReport(result) {
  const { plan } = result
  const lines = [
    `模式: ${result.mode} | 结果: ${result.action} (${result.reason})`,
    `版本: ${result.schemaVersion} (期望 ${result.expectedSchemaVersion}) | 日志模式: ${result.journalMode} | auto_vacuum: ${result.autoVacuum}`,
    `大小: ${plan.fileBytes} B | 空页: ${plan.freelistCount}/${plan.pageCount} (${plan.freelistBytes} B, ${(plan.freelistRatio * 100).toFixed(2)}%)`,
    `磁盘可用: ${plan.freeDiskBytes ?? 'unknown'} B | 需求余量: ${plan.requiredDiskBytes ?? 'unknown'} B`,
  ]
  if (result.action === 'compacted') {
    lines.push(`压实后: ${result.afterBytes} B | 释放: ${result.savedBytes} B`)
  }
  lines.push(`耗时: ${result.elapsedMs} ms`)
  return lines.join('\n')
}

function main() {
  process.umask(0o077)
  const { values, positionals } = parseArgs({
    strict: true,
    allowPositionals: false,
    options: {
      'home-root': { type: 'string' },
      apply: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  })
  if (values.help) {
    process.stdout.write(USAGE + '\n')
    return
  }
  if (positionals.length || values['home-root'] === undefined) {
    throw new MaintenanceError('INVALID_ROOT', '必须显式传入 --home-root，且不接受位置参数。')
  }
  // Pass only DSH_HOME for lexical overlap refusal; never read HOME/CHONKYFISH_DESKTOP_HOME/LOCALAPPDATA.
  const result = maintainWorkStorage({
    homeRoot: values['home-root'],
    apply: values.apply,
    env: process.env.DSH_HOME ? { DSH_HOME: process.env.DSH_HOME } : {},
  })
  process.stdout.write((values.json ? JSON.stringify(result) : formatReport(result)) + '\n')
}

try {
  main()
} catch (error) {
  const code = error instanceof MaintenanceError ? error.code : 'MAINTENANCE_ERROR'
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(JSON.stringify({ ok: false, code, error: message, ...(error?.details ? { details: error.details } : {}) }) + '\n')
  process.exitCode = 1
}
