import { posix, relative } from 'node:path'
import manifest from '../../package.json' with { type: 'json' }

const hostGlobals = new Set(['fetch', 'WebSocket', 'XMLHttpRequest', 'document'])

function source(context) {
  const file = relative(context.cwd, context.filename).replaceAll('\\', '/')
  return file.includes('/tests/') ? '' : file
}

function literal(node) {
  if (node?.type === 'Literal') return node.value
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked
}

// Resolve the target before checking layers. An import may cross several ../ segments.
function forbiddenImport(file, specifier) {
  const name = specifier.replaceAll('\\', '/').split(/[?#]/, 1)[0]
  const target = name.startsWith('.') ? posix.join(posix.dirname(file), name) : name
  if (target === 'index.js' || target === 'client.js' || name === manifest.name || name.startsWith(manifest.name + '/')) {
    return '不能通过包入口反向依赖 DSH'
  }
  if (file.startsWith('core/')) {
    if (target.startsWith('app/')) return 'core 不能依赖 app，请通过端口注入'
    if (/^(?:node:)?(?:fs|http|https|http2|net|tls|dgram|child_process|sqlite|ws)(?:\/|$)/.test(target)) {
      return 'core 不能直接访问文件、网络、进程或数据库，请通过适配器注入'
    }
  }
  if (file.startsWith('app/shared/') && /^app\/(?:desktop|dsh|macos|windows)\//.test(target)) {
    return 'app/shared 不能反向依赖具体应用'
  }
  if (file.startsWith('app/desktop/') && /^app\/(?:macos|windows|dsh)\//.test(target)) {
    return 'app/desktop 不能依赖 DSH 或原生壳，请通过平台桥注入'
  }
}

function layers(context) {
  const file = source(context)
  if (!/^(?:core|app\/(?:shared|desktop))\//.test(file)) return {}
  const core = file.startsWith('core/')
  function check(node) {
    const name = literal(node)
    if (typeof name !== 'string') return
    const message = forbiddenImport(file, name)
    if (message) context.report({ node, message: message + ' (' + name + ')' })
  }
  function checkGlobal(node, name) {
    if (context.sourceCode.isGlobalReference(node)) {
      context.report({ node, message: 'core 不能直接使用 ' + name + '，请通过端口注入' })
    }
  }
  return {
    ImportDeclaration(node) { check(node.source) },
    ExportNamedDeclaration(node) { check(node.source) },
    ExportAllDeclaration(node) { check(node.source) },
    ImportExpression(node) { check(node.source) },
    CallExpression(node) {
      if (node.callee.name === 'require') check(node.arguments[0])
    },
    TSImportEqualsDeclaration(node) { check(node.moduleReference.expression) },
    Identifier(node) {
      if (core && hostGlobals.has(node.name)) checkGlobal(node, node.name)
    },
    MemberExpression(node) {
      if (!core) return
      const key = node.computed ? literal(node.property) : node.property.name
      if ((node.object.name === 'process' && key === 'platform') ||
        (node.object.name === 'globalThis' && hostGlobals.has(key))) {
        checkGlobal(node.object, node.object.name + '.' + key)
      }
    },
  }
}

// These decisions need context. Report them for review without blocking tests.
function review(context) {
  const file = source(context)
  if (!/^(?:app|core)\//.test(file) || file === 'core/contracts/spec.js') return {}
  return {
    BinaryExpression(node) {
      if (!file.startsWith('app/desktop/') || !['===', '!==', '==', '!='].includes(node.operator)) return
      const [member, value] = node.left.type === 'MemberExpression' ? [node.left, node.right] : [node.right, node.left]
      if (member.object?.name === 'process' && member.property?.name === 'platform' && ['win32','darwin'].includes(literal(value))) {
        context.report({ node, message: '请确认平台判断未限制共享功能' })
      }
    },
    Literal(node) {
      if (typeof node.value === 'string' && node.value.startsWith('/chonkyfish/')) {
        context.report({ node, message: '请检查路由是否应统一登记到 core/contracts/spec.js' })
      }
    },
  }
}

export default {
  meta: { name: 'fish' },
  rules: { layers: { create: layers }, review: { create: review } },
}
