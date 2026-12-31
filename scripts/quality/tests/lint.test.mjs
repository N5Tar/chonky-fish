import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import baseline from '../use-effect-baseline.json' with { type: 'json' }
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

test('普通 lint 和架构检查均阻止引入或间接取用 React useEffect', t => {
  const blocked = {
    'named.jsx': "import { useEffect } from 'react'; useEffect(() => {}, [])",
    'renamed.tsx': "import { useEffect as run } from 'react'; run(() => {})",
    'default.js': "import R from 'react'; const effect = R.useEffect",
    'namespace.ts': "import * as R from 'react'; function f() { const Alias = R; Alias?.['useEffect']() }",
    'require.cjs': "const { useEffect: run } = require('react')",
    'dynamic.mjs': "const R = await import('react'); R[`useEffect`]()",
    'destructure.js': "import React from 'react'; const { 'useEffect': effect } = React",
    'equals.ts': "import R = require('react'); R.useEffect(() => {})",
    'forward.mts': "export { useEffect as run } from 'react'",
    'cast.ts': "import React from 'react'; (React as typeof React).useEffect(() => {})",
  }
  const sources = Object.fromEntries(Object.entries(blocked).map(([name, text]) => ['app/desktop/ui/' + name, text]))
  for (const arch of [false, true]) {
    const { errors } = scan(t, {
      ...sources,
      'app/desktop/ui/tests/demo.jsx': blocked['named.jsx'],
      'app/desktop/ui/types.ts': "import type { useEffect } from 'react'; export type Effect = typeof useEffect",
      'app/desktop/ui/store.js': "import React from 'react'; function f(React) { React.useEffect() }",
      'app/desktop/ui/local.js': 'function f(useEffect) { useEffect() }',
      'app/desktop/ui/view.tsx': "import { useEffectEvent, useSyncExternalStore } from 'react'; const v = <div>useEffect()</div> // React.useEffect",
      'app/desktop/ui/text.js': "const label = 'useEffect()'; const store = { useEffect() {} }; store.useEffect()",
    }, arch)
    const actual = errors.map(error => error.split(':')[0]).sort()
    assert.deepEqual(actual, Object.keys(sources).sort(), errors.join('\n'))
    for (const error of errors) assert.match(error, /fish\(no-use-effect\)/)
  }
})

test('登记清零后，原 useLocale 调用、改写和复制都不能重新引入 useEffect', t => {
  assert.deepEqual(baseline, {})
  const call = 'useEffect(() => onLocaleChange(set), [])'
  const component = (name, body) => "import { useEffect } from 'react'\r\nexport function " + name + "(set, onLocaleChange) {\r\n" + body + "\r\n}"
  const fixtures = {
    'app/desktop/ui/i18n.js': component('useLocale', call),
    'app/desktop/ui/i18n.ts': component('useLocale', call),
    'app/desktop/ui/other.js': component('useLocale', call.replace('[]', '[set]')),
    'app/desktop/ui/copy.tsx': component('Other', call),
  }
  for (const arch of [false, true]) {
    const { errors } = scan(t, fixtures, arch)
    assert.equal(errors.length, Object.keys(fixtures).length, errors.join('\n'))
    for (const file of Object.keys(fixtures)) assert.ok(errors.some(error => error.includes(file + ':1:')))
  }
})

test('架构检查也拦住直接使用全局 React 和 useEffect', t => {
  const { errors } = scan(t, {
    'app/desktop/ui/globals.jsx': 'React.useEffect(() => {}); useEffect(() => {}); globalThis.React.useEffect(() => {})',
  }, true)
  assert.equal(errors.length, 3, errors.join('\n'))
})
