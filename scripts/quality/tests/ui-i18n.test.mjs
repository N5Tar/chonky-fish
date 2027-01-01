import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const ZH_DICT_PATH = 'app/shared/i18n/messages/zh-CN.json'
const EN_DICT_PATH = 'app/shared/i18n/messages/en.json'

const TARGET_FILES = Object.freeze([
  'app/desktop/ui/work/activity.ts',
  'app/desktop/ui/work/timeline.ts',
  'app/desktop/ui/work/background.ts',
  'app/desktop/ui/work/branch-toolbar.ts',
  'app/desktop/ui/work/browser-panel.tsx',
  'app/desktop/ui/work/algorithms/activity.ts',
  'app/desktop/ui/work/algorithms/background.ts',
  'app/desktop/ui/work/algorithms/turn-fold.ts',
])

const ALGORITHMS_ACTIVITY_FILE = 'app/desktop/ui/work/algorithms/activity.ts'

// Legacy Codex step titles that predate typed metadata/output in stored history.
const ALLOWED_OLD_LABELS = new Map([
  ['执行命令', 'command'],
  ['文件修改', 'edit'],
  ['分析', 'reasoning'],
  ['搜索网页', 'web'],
  ['MCP 工具', 'mcp'],
  ['执行步骤', 'tool'],
])

const ALLOWED_TITLE_COMPARISONS = new Set(['分析', '压缩上下文'])
const HAN_RE = /\p{Script=Han}/u
const TRANSLATE_CALLEES = new Set(['t', 'translate'])

const normalizePath = filePath => filePath.replaceAll('\\', '/')

function scriptKindFor(filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (/\.(?:[cm]?js)$/.test(filePath)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function parseSource(filePath, content) {
  return ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKindFor(filePath))
}

function locationOf(sourceFile, node) {
  const { line, character } = ts.getLineAndCharacterOfPosition(sourceFile, node.getStart(sourceFile))
  return { line: line + 1, column: character + 1 }
}

function isMessageTitleAccess(node) {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'message' &&
    node.name.text === 'title'
  )
}

function isAllowedOldLabelKey(node, sourceFile) {
  if (!ts.isStringLiteral(node)) return false
  const tuple = node.parent
  if (!tuple || !ts.isArrayLiteralExpression(tuple)) return false
  if (tuple.elements.length !== 2 || tuple.elements[0] !== node) return false
  const mappedKind = tuple.elements[1]
  if (!ts.isStringLiteral(mappedKind) || ALLOWED_OLD_LABELS.get(node.text) !== mappedKind.text) return false

  const entries = tuple.parent
  if (!entries || !ts.isArrayLiteralExpression(entries)) return false
  const mapInit = entries.parent
  if (
    !mapInit ||
    !ts.isNewExpression(mapInit) ||
    !ts.isIdentifier(mapInit.expression) ||
    mapInit.expression.text !== 'Map' ||
    mapInit.arguments?.length !== 1 ||
    mapInit.arguments[0] !== entries
  ) {
    return false
  }

  const decl = mapInit.parent
  if (
    !decl ||
    !ts.isVariableDeclaration(decl) ||
    !ts.isIdentifier(decl.name) ||
    decl.name.text !== 'OLD_LABELS' ||
    decl.initializer !== mapInit
  ) {
    return false
  }

  const declList = decl.parent
  if (!declList || !ts.isVariableDeclarationList(declList) || (declList.flags & ts.NodeFlags.Const) === 0) {
    return false
  }

  const stmt = declList.parent
  if (!stmt || !ts.isVariableStatement(stmt) || stmt.parent !== sourceFile) return false
  return !stmt.modifiers?.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword)
}

function isAllowedTitleComparison(node) {
  if (!ts.isStringLiteral(node) || !ALLOWED_TITLE_COMPARISONS.has(node.text)) return false
  const parent = node.parent
  if (!parent || !ts.isBinaryExpression(parent)) return false
  if (parent.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return false
  return (
    (parent.right === node && isMessageTitleAccess(parent.left)) ||
    (parent.left === node && isMessageTitleAccess(parent.right))
  )
}

function isAllowedChineseLiteral(filePath, sourceFile, node) {
  if (normalizePath(filePath) !== ALGORITHMS_ACTIVITY_FILE) return false
  return isAllowedOldLabelKey(node, sourceFile) || isAllowedTitleComparison(node)
}

function literalTextOf(node) {
  if (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateHead(node) ||
    ts.isTemplateMiddle(node) ||
    ts.isTemplateTail(node) ||
    ts.isJsxText(node)
  ) {
    return node.text
  }
  return undefined
}

function findHardcodedChinese(filePath, content) {
  const sourceFile = parseSource(filePath, content)
  const findings = []

  function visit(node) {
    const text = literalTextOf(node)
    if (text !== undefined && HAN_RE.test(text) && !isAllowedChineseLiteral(filePath, sourceFile, node)) {
      const { line, column } = locationOf(sourceFile, node)
      findings.push({
        file: normalizePath(filePath),
        line,
        column,
        kind: ts.SyntaxKind[node.kind],
        text: text.trim().slice(0, 80),
      })
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return findings
}

function collectStaticKeyLiterals(expr, sourceFile, out) {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    const { line, column } = locationOf(sourceFile, expr)
    out.push({ key: expr.text, line, column })
    return
  }
  if (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isTypeAssertionExpression(expr) ||
    ts.isNonNullExpression(expr) ||
    ts.isSatisfiesExpression(expr)
  ) {
    collectStaticKeyLiterals(expr.expression, sourceFile, out)
    return
  }
  if (ts.isConditionalExpression(expr)) {
    collectStaticKeyLiterals(expr.whenTrue, sourceFile, out)
    collectStaticKeyLiterals(expr.whenFalse, sourceFile, out)
    return
  }
  if (
    ts.isBinaryExpression(expr) &&
    (expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    collectStaticKeyLiterals(expr.left, sourceFile, out)
    collectStaticKeyLiterals(expr.right, sourceFile, out)
  }
}

function findTranslationKeys(filePath, content) {
  const sourceFile = parseSource(filePath, content)
  const refs = []

  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      TRANSLATE_CALLEES.has(node.expression.text) &&
      node.arguments.length > 0
    ) {
      const extracted = []
      collectStaticKeyLiterals(node.arguments[0], sourceFile, extracted)
      for (const entry of extracted) {
        refs.push({ file: normalizePath(filePath), callee: node.expression.text, ...entry })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return refs
}

function findMissingTranslationKeys(refs, zhDict, enDict) {
  const missing = []
  for (const ref of refs) {
    const inZh = Object.hasOwn(zhDict, ref.key) && typeof zhDict[ref.key] === 'string'
    const inEn = Object.hasOwn(enDict, ref.key) && typeof enDict[ref.key] === 'string'
    if (!inZh || !inEn) {
      const locales = []
      if (!inZh) locales.push('zh-CN.json')
      if (!inEn) locales.push('en.json')
      missing.push({ ...ref, missingIn: locales })
    }
  }
  return missing
}

function readJsonDictionary(relPath) {
  const data = JSON.parse(readFileSync(resolve(REPO_ROOT, relPath), 'utf8'))
  assert.ok(data && typeof data === 'object' && !Array.isArray(data), `${relPath} must be a JSON object`)
  return data
}

function formatChineseFindings(findings) {
  return findings.map(f => `${f.file}:${f.line}:${f.column} (${f.kind}) ${JSON.stringify(f.text)}`).join('\n')
}

function formatMissingKeys(missing) {
  return missing
    .map(m => `${m.file}:${m.line}:${m.column} ${m.callee}('${m.key}') missing in ${m.missingIn.join(', ')}`)
    .join('\n')
}

test('共享工作台 UI 目标文件不含未允许的硬编码中文', () => {
  const findings = []
  for (const relPath of TARGET_FILES) {
    const content = readFileSync(resolve(REPO_ROOT, relPath), 'utf8')
    findings.push(...findHardcodedChinese(relPath, content))
  }
  assert.equal(findings.length, 0, formatChineseFindings(findings))
})

test('目标文件的静态 t / translate 翻译键在 zh-CN.json 与 en.json 中均存在', () => {
  const zhDict = readJsonDictionary(ZH_DICT_PATH)
  const enDict = readJsonDictionary(EN_DICT_PATH)
  const refs = []
  for (const relPath of TARGET_FILES) {
    const content = readFileSync(resolve(REPO_ROOT, relPath), 'utf8')
    refs.push(...findTranslationKeys(relPath, content))
  }
  assert.ok(refs.length > 0, 'expected static t/translate key references in target files')
  const missing = findMissingTranslationKeys(refs, zhDict, enDict)
  assert.equal(missing.length, 0, formatMissingKeys(missing))
})

test('检测新增中文展示（字符串、模板片段、JSX 文本及属性），忽略注释、正则与非汉字分隔符', () => {
  const displayViolations = [
    ['app/desktop/ui/work/activity.ts', "el('span', '加载失败')"],
    ['app/desktop/ui/work/background.ts', 'const msg = `共 ${count} 项`'],
    ['app/desktop/ui/work/background.ts', 'const msg = `a${x}中间${y}b`'],
    ['app/desktop/ui/work/browser-panel.tsx', 'export const V = () => <div>待确认改动</div>'],
    ['app/desktop/ui/work/browser-panel.tsx', 'export const V = () => <button aria-label="关闭窗口" />'],
    ['app/desktop/ui/work/timeline.ts', "const label = '\\u5f85\\u786e\\u8ba4'"],
    ['app/desktop/ui/work/algorithms/activity.ts', "export const label = '执行命令'"],
    ['app/desktop/ui/work/algorithms/activity.ts', "const out = message.title === '分析' ? '分析' : ''"],
  ]
  for (const [file, code] of displayViolations) {
    const findings = findHardcodedChinese(file, code)
    assert.ok(findings.length > 0, `expected violation in ${file}: ${code}`)
  }

  const templateFindings = findHardcodedChinese(
    'app/desktop/ui/work/background.ts',
    'const msg = `开始${a}中间${b}结束`',
  )
  assert.equal(templateFindings.length, 3, formatChineseFindings(templateFindings))

  const ignoredSafeCases = [
    ['app/desktop/ui/work/timeline.ts', '// 这是单行中文注释\n/* 多行\n中文注释 */\nexport const ok = true'],
    ['app/desktop/ui/work/browser-panel.tsx', 'export const V = () => <div>{/* JSX 中文注释 */}</div>'],
    ['app/desktop/ui/work/activity.ts', 'export const re = /待确认[:：]/u'],
    ['app/desktop/ui/work/activity.ts', "export const parts = (subject: string) => subject.split('、')"],
    ['app/desktop/ui/work/branch-toolbar.ts', "export const sep = ' · ' + '×' + '−' + '⌘⇧L'"],
    [
      'app/desktop/ui/work/algorithms/activity.ts',
      'export function render(pendingText: string, externalTitle: string) { return externalTitle || pendingText }',
    ],
  ]
  for (const [file, code] of ignoredSafeCases) {
    const findings = findHardcodedChinese(file, code)
    assert.equal(findings.length, 0, formatChineseFindings(findings))
  }
})

test('检测用“待确认”中文前缀判断状态会报错', () => {
  const cases = [
    ['app/desktop/ui/work/activity.ts', "const pending = item.title?.startsWith('待确认')"],
    ['app/desktop/ui/work/activity.ts', "const pending = label.startsWith('待确认：')"],
    ['app/desktop/ui/work/algorithms/activity.ts', "if (message.title === '待确认') return true"],
    ['app/desktop/ui/work/algorithms/activity.ts', 'if (item.title.startsWith(`待确认${sep}`)) return true'],
  ]
  for (const [file, code] of cases) {
    const findings = findHardcodedChinese(file, code)
    assert.ok(findings.length > 0, `expected status-prefix violation in ${file}: ${code}`)
  }
})

test('仅允许 algorithms/activity.ts 中的合法历史协议值，拒绝越界与变体', () => {
  const validLegacy = [
    'const OLD_LABELS = new Map<string, string>([',
    "  ['执行命令', 'command'],",
    "  ['文件修改', 'edit'],",
    "  ['分析', 'reasoning'],",
    "  ['搜索网页', 'web'],",
    "  ['MCP 工具', 'mcp'],",
    "  ['执行步骤', 'tool'],",
    '])',
    'export function classify(message: { role?: string; title?: string; text?: string; kind?: string; provider?: string }, externalText: string) {',
    "  if (message.role === 'step' && message.title === '分析' && message.text === '' && !message.kind) return null",
    "  if (message.provider === 'codex' && message.kind === 'tool' && message.title === '压缩上下文') return 'compaction'",
    '  return { kind: message.title !== undefined ? OLD_LABELS.get(message.title) : undefined, externalText }',
    '}',
  ].join('\n')
  assert.deepEqual(findHardcodedChinese(ALGORITHMS_ACTIVITY_FILE, validLegacy), [])

  const invalidCases = [
    [
      'app/desktop/ui/work/activity.ts',
      "const OLD_LABELS = new Map<string, string>([['执行命令', 'command']])",
    ],
    [
      ALGORITHMS_ACTIVITY_FILE,
      "export const OLD_LABELS = new Map<string, string>([['执行命令', 'command']])",
    ],
    [
      ALGORITHMS_ACTIVITY_FILE,
      "function f() { const OLD_LABELS = new Map<string, string>([['执行命令', 'command']]); return OLD_LABELS }",
    ],
    [
      ALGORITHMS_ACTIVITY_FILE,
      "let OLD_LABELS = new Map<string, string>([['执行命令', 'command']])",
    ],
    [
      ALGORITHMS_ACTIVITY_FILE,
      "const OLD_LABELS = new Map<string, string>([['新步骤', 'tool']])",
    ],
    [
      ALGORITHMS_ACTIVITY_FILE,
      "const OLD_LABELS = new Map<string, string>([['执行命令', '执行命令']])",
    ],
    [
      ALGORITHMS_ACTIVITY_FILE,
      "if (item.title === '分析') return null",
    ],
    [
      ALGORITHMS_ACTIVITY_FILE,
      "if (message.title === '搜索网页') return null",
    ],
    [
      ALGORITHMS_ACTIVITY_FILE,
      "message.title = '分析'",
    ],
    [
      ALGORITHMS_ACTIVITY_FILE,
      "if (message.title.startsWith('分析')) return null",
    ],
    [
      ALGORITHMS_ACTIVITY_FILE,
      'if (message.title === `分析`) return null',
    ],
    [
      ALGORITHMS_ACTIVITY_FILE,
      "const label = '压缩上下文'",
    ],
  ]
  for (const [file, code] of invalidCases) {
    const findings = findHardcodedChinese(file, code)
    assert.ok(findings.length > 0, `expected legacy allowlist rejection in ${file}: ${code}`)
  }
})

test('静态翻译键检查覆盖 t / translate 字面量、三元和空值合并，并安全识别缺失键', () => {
  const sample = [
    "t('ok.key')",
    "translate(flag ? 'ok.a' : 'missing.b')",
    "t(dyn ?? 'missing.c')",
    "t('toString')",
    "translate('prefix.' + dyn)",
    "obj.t('ignored.method')",
  ].join('\n')
  const refs = findTranslationKeys('app/desktop/ui/work/activity.ts', sample)
  assert.deepEqual(
    refs.map(ref => ref.key),
    ['ok.key', 'ok.a', 'missing.b', 'missing.c', 'toString'],
  )
  const missing = findMissingTranslationKeys(
    refs,
    { 'ok.key': '好', 'ok.a': '甲', 'missing.c': '丙' },
    { 'ok.key': 'OK', 'ok.a': 'A' },
  )
  assert.deepEqual(
    missing.map(m => ({ key: m.key, missingIn: m.missingIn })),
    [
      { key: 'missing.b', missingIn: ['zh-CN.json', 'en.json'] },
      { key: 'missing.c', missingIn: ['en.json'] },
      { key: 'toString', missingIn: ['zh-CN.json', 'en.json'] },
    ],
  )
})
