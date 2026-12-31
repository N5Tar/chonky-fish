import { createHash } from 'node:crypto'
import { posix, relative } from 'node:path'
import effectBaseline from './use-effect-baseline.json' with { type: 'json' }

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
  if (file.startsWith('core/')) {
    if (target.startsWith('app/')) return 'core 不能依赖 app，请通过端口注入'
    if (/^(?:node:)?(?:fs|http|https|http2|net|tls|dgram|child_process|sqlite|ws)(?:\/|$)/.test(target)) {
      return 'core 不能直接访问文件、网络、进程或数据库，请通过适配器注入'
    }
  }
  if (file.startsWith('app/shared/') && target.startsWith('app/') && !target.startsWith('app/shared/')) {
    return 'app/shared 不能反向依赖具体应用'
  }
  if (file.startsWith('app/desktop/') && /^app\/(?:macos|windows)\//.test(target)) {
    return 'app/desktop 不能依赖原生壳，请通过平台桥注入'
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

// Only untouched calls can remain. Consume each entry once, even for identical copies.
function effectKey(code, call) {
  let owner = call.parent
  while (owner && !['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(owner.type)) {
    owner = owner.parent
  }
  const name = owner?.id?.name ?? owner?.parent.id?.name
  const text = code.getText(call).replace(/\r\n?/g, '\n')
  return name + ':' + createHash('sha256').update(text).digest('hex').slice(0, 16)
}

function noUseEffect(context) {
  const file = source(context)
  if (!/^(?:app|core)\//.test(file)) return {}
  const code = context.sourceCode
  const remaining = new Set(effectBaseline[file])
  function reject(node) {
    context.report({ node, message: '禁止新增或改写 React useEffect。派生值在渲染时计算，操作放入事件处理器，外部订阅用 useSyncExternalStore。' })
  }

  function definition(node) {
    for (let scope = code.getScope(node); scope; scope = scope.upper) {
      const variable = scope.set.get(node.name)
      if (variable) return variable.defs[0]
    }
  }

  // Follow namespace bindings, including aliases, without banning unrelated .useEffect methods.
  function reactObject(node, seen = new Set()) {
    if (!node || seen.has(node)) return false
    seen.add(node)
    switch (node.type) {
      case 'AwaitExpression': return reactObject(node.argument, seen)
      case 'TSAsExpression': case 'TSTypeAssertion': case 'TSNonNullExpression': case 'ChainExpression':
        return reactObject(node.expression, seen)
      case 'ImportExpression': return literal(node.source) === 'react'
      case 'CallExpression': return node.callee.name === 'require' && literal(node.arguments[0]) === 'react'
      case 'MemberExpression': {
        const key = node.computed ? literal(node.property) : node.property.name
        if (key === 'React') return ['globalThis', 'window', 'self'].includes(node.object.name) && !definition(node.object)
        return key === 'default' && reactObject(node.object, seen)
      }
      case 'Identifier': {
        const def = definition(node)
        if (!def) return node.name === 'React'
        if (def.type === 'ImportBinding') return literal(def.parent?.source ?? def.node.moduleReference?.expression) === 'react'
        return def.node.type === 'VariableDeclarator' && def.node.id.type === 'Identifier' && reactObject(def.node.init, seen)
      }
      default: return false
    }
  }
  return {
    ImportDeclaration(node) {
      if (literal(node.source) !== 'react' || node.importKind === 'type') return
      for (const spec of node.specifiers) {
        if (spec.importKind === 'type' || (spec.imported?.name ?? literal(spec.imported)) !== 'useEffect') continue
        const binding = code.getDeclaredVariables(node).find(v => v.name === spec.local.name)
        if (!remaining.size || spec.local.name !== 'useEffect' || !binding?.references.length) {
          reject(spec)
          continue
        }
        for (const { identifier } of binding.references) {
          const call = identifier.parent
          if (call.type !== 'CallExpression' || call.callee !== identifier || !remaining.delete(effectKey(code, call))) reject(identifier)
        }
      }
    },
    ExportNamedDeclaration(node) {
      if (literal(node.source) !== 'react' || node.exportKind === 'type') return
      for (const spec of node.specifiers) {
        if (spec.exportKind !== 'type' && (spec.local.name ?? literal(spec.local)) === 'useEffect') reject(spec)
      }
    },
    CallExpression(node) {
      if (node.callee.name === 'useEffect' && !definition(node.callee)) reject(node.callee)
    },
    MemberExpression(node) {
      const key = node.computed ? literal(node.property) : node.property.name
      if (key === 'useEffect' && reactObject(node.object)) reject(node.property)
    },
    ObjectPattern(node) {
      const parent = node.parent
      for (const prop of node.properties) {
        if (prop.type !== 'Property' || (prop.computed ? literal(prop.key) : prop.key.name ?? literal(prop.key)) !== 'useEffect') continue
        if (reactObject(parent.init ?? parent.right)) reject(prop)
      }
    },
  }
}

// These decisions need context. Report them for review without blocking tests.
function review(context) {
  const file = source(context)
  if (!/^(?:app|core)\//.test(file) || file === 'core/contracts/spec.ts') return {}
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
        context.report({ node, message: '请检查路由是否应统一登记到 core/contracts/spec.ts' })
      }
    },
  }
}

export default {
  meta: { name: 'fish' },
  rules: { layers: { create: layers }, 'no-use-effect': { create: noUseEffect }, review: { create: review } },
}
