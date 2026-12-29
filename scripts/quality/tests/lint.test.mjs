import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { lint, lintSources } from '../lint.mjs'

function scan(t, sources, arch = false) {
  const cwd = mkdtempSync(join(tmpdir(), 'fish-lint-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  for (const [file, text] of Object.entries(sources)) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), text)
  }
  return lint(lintSources(Object.keys(sources)), { cwd, arch })
}

test('Oxlint 检查根目录和子目录同名源码，忽略压缩的第三方文件', t => {
  const { errors } = scan(t, {
    'client.js': 'badRoot()',
    'app/desktop/ui/client.js': 'badCall()',
    'core/modules/diary/有 空格.mjs': 'const x =',
    'app/shared/audio/web/assets/vendor.min.js': 'badVendor()',
  })
  assert.equal(errors.length, 3, errors.join('\n'))
  assert.match(errors.join('\n'), /client\.js:1:1.*badRoot/)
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
    'core/contracts/f.mjs': "import '../../app/desktop/page-server.js'; import '../../app/windows/host/main.mjs'",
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

test('未定义变量的每处调用均阻断检查', t => {
  const { errors } = scan(t, { 'app/desktop/example.js': 'missing()\nmissing()' })
  assert.equal(errors.length, 2)
  for (const line of [1, 2]) assert.ok(errors.some(error => error.includes('example.js:' + line + ':1') && error.includes('missing')))
})
