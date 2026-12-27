import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { classify, lint, lintSources } from '../lint.mjs'
import known from '../known-undefined.json' with { type: 'json' }

function scan(t, sources, arch = false) {
  const cwd = mkdtempSync(join(tmpdir(), 'fish-lint-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const [file, text] of Object.entries(sources)) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), text)
  }
  return lint(lintSources(Object.keys(sources)), { cwd, arch })
}

test('Oxlint 拦截未定义变量、语法错误，保留同名子目录 client.js', t => {
  const { errors } = scan(t, {
    'client.js': 'badRoot()',
    'app/desktop/ui/client.js': 'badCall()',
    'core/modules/diary/有 空格.mjs': 'const x =',
    'app/shared/audio/web/assets/vendor.min.js': 'badVendor()',
  })
  assert.equal(errors.length, 2, errors.join('\n'))
  assert.match(errors.join('\n'), /app\/desktop\/ui\/client\.js:1:1.*badCall/)
  assert.match(errors.join('\n'), /有 空格\.mjs/)
})

test('架构规则覆盖 JSX、TS、MJS、动态导入、转导出和 require，跳过测试夹具与注释', t => {
  const { errors, warnings } = scan(t, {
    'core/modules/memory/a.mjs': "import 'node:fs/promises'; require('ws')",
    'core/contracts/b.ts': "export * from '../../app/shared/storage/index.js'",
    'app/shared/c.js': "export {a} from '../desktop/ui/a.js'",
    'app/desktop/ui/d.jsx': "const view = <div/>; import('../../windows/shell.js')",
    'app/desktop/work/e.ts': "import type { F } from '../../macos/foo.ts'",
    'core/contracts/f.mjs': "import '../../index.js'; import '@local/chonkyfish-dashboard/client'",
    'app/shared/adapters/win.js': "require('..\\\\..\\\\windows\\\\host.js')",
    'core/modules/example/global.ts': "fetch(url); globalThis.fetch(url); process.platform; new WebSocket(url)",
    'core/modules/example/port.js': "export const read = fetch => fetch(url); const other = api.fetch",
    'core/modules/social/tests/run-demo.mjs': "import 'node:fs'",
    'app/desktop/ui/g.js': "// import '../../macos/foo.js'\nimport '../../shared/data.js'; unknown()",
    'app/desktop/ui/h.js': "if (process.platform === 'darwin') show('/chonkyfish/view')",
  }, true)
  assert.equal(errors.length, 13, errors.join('\n'))
  for (const error of errors) assert.match(error, /fish\(layers\)/)
  assert.equal(warnings.length, 2)
})

test('历史问题逐行匹配，复制、改写或新增同名错误仍被阻断', () => {
  const [filename, { identifier, lines }] = Object.entries(known)[0]
  const input = [1, 2, 3].map(line => ({
    code: 'eslint(no-undef)', message: "'" + identifier + "' is not defined.", filename, labels: [{ span: { line } }],
  }))
  const result = classify(input, () => [lines[0], lines[0], lines[0] + ' // modified'].join('\n'))
  assert.equal(result.existing.length, 1)
  assert.equal(result.errors.length, 2)
})
