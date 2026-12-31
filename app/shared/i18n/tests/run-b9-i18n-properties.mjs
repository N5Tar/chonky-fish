/**
 * Batch 9 i18n group permanent property & regression tests.
 * Fixed-seed deterministic generator + independent oracles; no dependency on .ai/.
 *
 * Historical mapping (from commit subjects and existing suite contracts):
 * - 03290b9 (add Chinese/English UI language settings across workbench, companion, and native shells):
 *   dictionary parity, placeholder parity, draft.suffix empty-en exception, resolveLocale,
 *   isLocalePreference, atomic locale.json storage & fallback on missing/corrupt/invalid files.
 * - run-i18n.mjs:
 *   explicit/system/invalid locale resolution, cleanSelectedCount interpolation, missing key fallback.
 * - run-b5-main-properties.mjs:
 *   health.cliUnavailable (no CJK leak in en), sidebar.scratch, empty.startScratch.
 * - run-b5-spells-properties.mjs:
 *   issues.* symmetry, non-empty, no CJK leak in en, placeholder equality.
 * - run-b6-chat-properties.mjs:
 *   composer.pasteOverflow, composer.send, app.title.
 * - run-b7-pages-properties.mjs:
 *   companion.nav.home.
 * - Hardening invariants verified here:
 *   prototype-key safety (has/t/formatTemplate/readLocalePreference), Object.prototype.locale
 *   poisoning resistance in isolated child process, non-string keys, Object.create(null) inputs,
 *   temp-file cleanup on failed renameSync, and browser-isolation bundling + VM execution.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { build } from 'esbuild'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import {
  LOCALE_OPTIONS,
  SUPPORTED_LOCALES,
  createI18n,
  dictionaries,
  extractPlaceholders,
  formatTemplate,
  isLocalePreference,
  resolveLocale,
} from '../index.ts'
import {
  detectSystemLocale,
  readLocalePreference,
  readResolvedLocale,
  writeLocalePreference,
} from '../storage.ts'

const SEED = 0xb9182026
const I18N_ROOT = fileURLToPath(new URL('..', import.meta.url))
const PROTO_KEYS = Object.freeze([
  '__proto__',
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
])
const NON_ASCII_WHITESPACE = Object.freeze([
  '\u00a0', '\u1680', '\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005',
  '\u2006', '\u2007', '\u2008', '\u2009', '\u200a', '\u2028', '\u2029', '\u202f',
  '\u205f', '\u3000', '\ufeff',
])

function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let x = Math.imul(state ^ (state >>> 15), 1 | state)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 0x100000000
  }
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

// Independent specification oracles (deliberately simple regex / literal logic).
function oracleResolveLocale(preference, systemLocale = 'zh-CN') {
  if (preference === 'zh-CN' || preference === 'en') return preference
  let raw = ''
  if (typeof systemLocale === 'string') {
    raw = systemLocale
  } else if (systemLocale) {
    try { raw = String(systemLocale) } catch { raw = '' }
  }
  return raw.trim().toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'
}

function oracleFormatTemplate(template, params) {
  if (!params || typeof template !== 'string') return template
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) =>
    Object.hasOwn(params, key) && params[key] != null ? String(params[key]) : match)
}

function oracleExtractPlaceholders(template) {
  if (typeof template !== 'string') return []
  const seen = new Set()
  for (const match of template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) seen.add(match[1])
  return [...seen].sort()
}

function oracleDetectSystemLocale(env) {
  const posix = /^(c|posix)(\.|$)/i
  const host = env.CHONKYFISH_SYSTEM_LOCALE || ''
  if (host && !posix.test(host)) return host
  const fallback = env.LC_ALL || env.LC_MESSAGES || env.LANG || ''
  if (fallback && !posix.test(fallback)) return fallback
  return DESKTOP.locale.fallback
}

function randomToken(rng) {
  const fragments = [
    'plain text ',
    '中文',
    '  ',
    '\n',
    '{',
    '}',
    '{}',
    '{{',
    '}}',
    '{a}',
    '{count}',
    '{mod}',
    '{_x1}',
    '{9}',
    '{bad-key}',
    '{a.b}',
    '{中文}',
    '{a{b}}',
    '{{count}}',
    '{unclosed',
    'unopened}',
    '$&',
    '$1',
    '$$',
    '{toString}',
    '{constructor}',
    '{__proto__}',
    '{valueOf}',
    '{hasOwnProperty}',
    '{empty}',
    '{zero}',
    '{nil}',
    '{undef}',
    '{bool}',
  ]
  if (rng() < 0.15) {
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_'
    const n = randInt(rng, 1, 8)
    let name = ''
    for (let i = 0; i < n; i++) name += alphabet[randInt(rng, 0, alphabet.length - 1)]
    return `{${name}}`
  }
  return pick(rng, fragments)
}

function randomTemplate(rng) {
  const count = randInt(rng, 0, 8)
  let out = ''
  for (let i = 0; i < count; i++) out += randomToken(rng)
  return out
}

function randomParams(rng) {
  const mode = randInt(rng, 0, 5)
  if (mode === 0) return undefined
  if (mode === 1) return null
  const values = ['val', '', 0, -42, 3.14, NaN, false, true, null, undefined, '$&$1$$$`$\'', '<b>鱼</b>']
  if (mode === 2) {
    const obj = Object.create(null)
    for (const k of ['a', 'count', 'mod', '_x1', '9', 'empty', 'zero', 'nil', 'undef', 'bool']) {
      if (rng() < 0.6) obj[k] = pick(rng, values)
    }
    return obj
  }
  if (mode === 3) return ['first', 'second', null, 'fourth']
  const proto = { a: 'INHERITED', count: 'INHERITED', toString: () => 'PROTO_STR' }
  const obj = Object.create(proto)
  for (const k of ['a', 'count', 'mod', '_x1', '9', 'empty', 'zero', 'nil', 'undef', 'bool', 'toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
    if (rng() < 0.45) obj[k] = pick(rng, values)
  }
  if (rng() < 0.3) {
    Object.defineProperty(obj, '__proto__', { value: 'OWN_PROTO', enumerable: true, configurable: true })
  }
  return obj
}

test('b9-i18n: constants and isLocalePreference match spec and reject non-preferences', () => {
  assert.deepEqual([...LOCALE_OPTIONS], [...DESKTOP.locale.options])
  assert.deepEqual([...SUPPORTED_LOCALES], [...DESKTOP.locale.supported])
  assert.equal(Object.isFrozen(LOCALE_OPTIONS), true)
  assert.equal(Object.isFrozen(SUPPORTED_LOCALES), true)

  for (const valid of ['system', 'zh-CN', 'en']) {
    assert.equal(isLocalePreference(valid), true)
  }
  const invalid = [
    '', ' ', ' system', 'system ', 'zh', 'zh-cn', 'ZH-CN', 'zh-TW', 'EN', 'en-US', 'fr', 'ja',
    null, undefined, 0, 1, true, false, Symbol('en'), new String('en'),
    {}, [], Object.create(null), { locale: 'en' }, ...PROTO_KEYS,
  ]
  for (const bad of invalid) {
    assert.equal(isLocalePreference(bad), false, `expected false for ${typeof bad === 'symbol' ? String(bad.description) : typeof bad === 'object' && bad !== null ? Object.prototype.toString.call(bad) : String(bad)}`)
  }
})

test('b9-i18n: resolveLocale satisfies oracle, Unicode whitespace, idempotence, and null-proto safety', () => {
  const rng = makeRng(SEED)
  const prefs = ['system', 'zh-CN', 'en', 'invalid', '', 'zh', 'EN', null, undefined, 123, {}, ...PROTO_KEYS]
  const wsList = ['', ' ', '\t', '\r', '\n', '\v', '\f', ...NON_ASCII_WHITESPACE]
  const bases = ['', 'z', 'Z', 'h', 'H', 'zh', 'ZH', 'Zh', 'zH', 'zh-CN', 'zh-Hans-CN', 'zh_TW.UTF-8', 'en-US', 'ja-JP', 'fr-FR', 'azh', 'z\u200bh', 'kzh', 'ZH_HK', 'c.utf8', 'POSIX', '鱼']

  for (const ws of wsList) {
    for (const base of bases) {
      const sys = ws + base
      for (const pref of ['system', 'zh-CN', 'en', 'invalid']) {
        const got = resolveLocale(pref, sys)
        assert.equal(got, oracleResolveLocale(pref, sys), `mismatch pref=${pref} sys=${JSON.stringify(sys)}`)
        assert.ok(SUPPORTED_LOCALES.includes(got))
        assert.equal(resolveLocale(got, 'ja-JP'), got)
        assert.equal(resolveLocale(got, 'zh-CN'), got)
      }
    }
  }

  // Non-string systemLocale edge cases (including Object.create(null) hardening).
  assert.equal(resolveLocale('system', undefined), 'zh-CN')
  assert.equal(resolveLocale('system', null), 'en')
  assert.equal(resolveLocale('system', false), 'en')
  assert.equal(resolveLocale('system', 0), 'en')
  assert.equal(resolveLocale('system', 42), 'en')
  assert.equal(resolveLocale('system', Symbol('zh')), 'en')
  assert.equal(resolveLocale('system', {}), 'en')
  assert.equal(resolveLocale('system', Object.create(null)), 'en')
  assert.equal(resolveLocale('system', { toString: () => 'zh-HK' }), 'zh-CN')
  assert.equal(resolveLocale('zh-CN', Object.create(null)), 'zh-CN')
  assert.equal(resolveLocale('en', Object.create(null)), 'en')

  for (let i = 0; i < 1000; i++) {
    const pref = pick(rng, prefs)
    const ws = pick(rng, wsList)
    const sys = rng() < 0.15 ? pick(rng, [undefined, null, 0, '', {}, []]) : ws + pick(rng, bases)
    const got = resolveLocale(pref, sys)
    assert.equal(got, oracleResolveLocale(pref, sys))
    assert.equal(resolveLocale(got, pick(rng, bases)), got)
  }
})

test('b9-i18n: formatTemplate and extractPlaceholders match regex oracles over 2500 generated inputs', () => {
  const rng = makeRng(SEED ^ 0x13579bdf)

  // Non-string templates and special literals.
  for (const nonStr of [null, undefined, 0, 123, false, {}, []]) {
    assert.equal(formatTemplate(nonStr, { a: 1 }), nonStr)
    assert.deepEqual(extractPlaceholders(nonStr), [])
  }
  assert.equal(formatTemplate('{{count}}', { count: 3 }), '{3}')
  assert.equal(formatTemplate('{a{b}}', { a: 'X', b: 'Y' }), '{aY}')
  assert.equal(formatTemplate('{bad-{ok}}', { ok: 'YES' }), '{bad-YES}')
  assert.equal(formatTemplate('{x}', { x: '$&$1$$$`$\'' }), '$&$1$$$`$\'')
  assert.equal(formatTemplate('foo {0}', 'abc'), 'foo a')
  assert.equal(formatTemplate('{a} {b}', JSON.parse('{"a":1,"__proto__":"p"}')), '1 {b}')
  assert.equal(formatTemplate('{__proto__}', JSON.parse('{"__proto__":"OWN"}')), 'OWN')
  assert.equal(formatTemplate('{toString}', {}), '{toString}')
  assert.equal(formatTemplate('{constructor}', {}), '{constructor}')

  // Single getter read per matched occurrence.
  let reads = 0
  const tracked = {}
  Object.defineProperty(tracked, 'mod', {
    enumerable: true,
    get() {
      reads++
      return '⌘'
    },
  })
  assert.equal(formatTemplate('{mod} + {mod}', tracked), '⌘ + ⌘')
  assert.equal(reads, 2)

  // Fresh array returned by extractPlaceholders (caller mutation cannot leak).
  const first = extractPlaceholders('{b} {a} {b}')
  assert.deepEqual(first, ['a', 'b'])
  first.push('MUTATED')
  assert.deepEqual(extractPlaceholders('{b} {a} {b}'), ['a', 'b'])

  for (let i = 0; i < 2500; i++) {
    const template = randomTemplate(rng)
    const params = randomParams(rng)
    const expectedText = oracleFormatTemplate(template, params)
    const actualText = formatTemplate(template, params)
    assert.equal(actualText, expectedText, `formatTemplate mismatch on ${JSON.stringify(template)}`)
    assert.equal(formatTemplate(template, {}), template)
    assert.equal(formatTemplate(template, null), template)
    assert.equal(formatTemplate(template, undefined), template)

    const expectedNames = oracleExtractPlaceholders(template)
    const actualNames = extractPlaceholders(template)
    assert.deepEqual(actualNames, expectedNames, `extractPlaceholders mismatch on ${JSON.stringify(template)}`)
    for (const name of actualNames) assert.match(name, /^[a-zA-Z0-9_]+$/)
  }
})

test('b9-i18n: dictionaries and createI18n match key-by-key, preserve empty en draft.suffix, and isolate prototypes', () => {
  const rng = makeRng(SEED ^ 0x2468ace0)
  assert.equal(Object.isFrozen(dictionaries), true)
  assert.equal(Object.isFrozen(dictionaries['zh-CN']), true)
  assert.equal(Object.isFrozen(dictionaries.en), true)

  const zhDict = dictionaries['zh-CN']
  const enDict = dictionaries.en
  const zhKeys = Object.keys(zhDict)
  const enKeys = Object.keys(enDict)
  assert.deepEqual([...enKeys].sort(), [...zhKeys].sort())

  const zh = createI18n('zh-CN')
  const en = createI18n('en')
  assert.equal(Object.isFrozen(zh), true)
  assert.equal(Object.isFrozen(en), true)
  assert.equal(zh.locale, 'zh-CN')
  assert.equal(en.locale, 'en')
  assert.equal(createI18n('system').locale, 'zh-CN')
  assert.equal(createI18n('invalid').locale, 'zh-CN')
  assert.equal(createI18n('en').t('draft.suffix'), '')
  assert.equal(createI18n('zh-CN').t('draft.suffix'), '做些什么？')

  // Historical key contracts from existing suites (03290b9, b5-main, b5-spells, b6-chat, b7-pages).
  assert.equal(zh.t('settings.worktrees.cleanSelectedCount', { count: 3 }), '清理所选（3）')
  assert.equal(en.t('settings.worktrees.cleanSelectedCount', { count: 3 }), 'Clean selected (3)')
  assert.equal(zh.t('health.cliUnavailable'), '未找到可用的官方签名 CLI，请检查本机安装。')
  assert.equal(/[\u4e00-\u9fff]/.test(en.t('health.cliUnavailable')), false)
  assert.equal(zh.t('sidebar.scratch'), '无项目')
  assert.equal(en.t('sidebar.scratch'), 'No project')
  assert.equal(zh.t('empty.startScratch'), '无项目开始')
  assert.equal(en.t('empty.startScratch'), 'Start without project')
  assert.equal(en.t('composer.pasteOverflow', { max: 42 }), 'Pasting exceeds the draft length limit (42). Shorten the text and try again.')
  assert.equal(typeof zh.t('companion.nav.home'), 'string')
  assert.equal(typeof en.t('companion.nav.home'), 'string')

  // Verify every single key in both dictionaries.
  for (const key of zhKeys) {
    assert.equal(key in Object.prototype, false, `dictionary contains prototype key ${key}`)
    const zhVal = zhDict[key]
    const enVal = enDict[key]
    assert.equal(typeof zhVal, 'string')
    assert.equal(typeof enVal, 'string')
    assert.ok(zhVal.length > 0, `empty zh-CN.${key}`)
    if (key !== 'draft.suffix') assert.ok(enVal.length > 0, `empty en.${key}`)
    if (key.startsWith('issues.')) assert.equal(/[\u4e00-\u9fff]/.test(enVal), false, `CJK leak in en.${key}`)

    const zhPh = oracleExtractPlaceholders(zhVal)
    const enPh = oracleExtractPlaceholders(enVal)
    assert.deepEqual(enPh, zhPh, `placeholder mismatch on ${key}`)
    assert.deepEqual(extractPlaceholders(zhVal), zhPh)
    assert.deepEqual(extractPlaceholders(enVal), enPh)

    assert.equal(zh.has(key), true)
    assert.equal(en.has(key), true)
    assert.strictEqual(zh.t(key), zhVal)
    assert.strictEqual(en.t(key), enVal)

    if (zhPh.length > 0) {
      const params = Object.create(null)
      for (const name of zhPh) params[name] = pick(rng, [0, '', 'x$&y', '中文', '123', null, undefined])
      assert.strictEqual(zh.t(key, params), oracleFormatTemplate(zhVal, params), `zh interpolation mismatch on ${key}`)
      assert.strictEqual(en.t(key, params), oracleFormatTemplate(enVal, params), `en interpolation mismatch on ${key}`)
    }
  }

  // Prototype keys, missing keys with interpolation, and non-string keys.
  for (const protoKey of PROTO_KEYS) {
    assert.equal(zh.has(protoKey), false, `zh.has(${protoKey}) must be false`)
    assert.equal(en.has(protoKey), false, `en.has(${protoKey}) must be false`)
    assert.strictEqual(zh.t(protoKey), protoKey)
    assert.strictEqual(en.t(protoKey), protoKey)
  }
  assert.equal(en.t('missing {name}', { name: 'fish' }), 'missing fish')
  assert.equal(zh.t('missing {name}', { name: '鱼' }), 'missing 鱼')
  assert.equal(zh.has(123), false)
  assert.equal(zh.t(123), 123)
  assert.equal(zh.has(null), false)
  assert.equal(zh.t(null), null)
  assert.equal(zh.has(undefined), false)
  assert.equal(zh.t(undefined), undefined)
  const sym = Symbol('k')
  assert.equal(zh.has(sym), false)
  assert.equal(zh.t(sym), sym)
  assert.equal(zh.has({ toString: () => 'app.title' }), true)
  assert.equal(zh.t({ toString: () => 'app.title' }), zhDict['app.title'])
})

test('b9-i18n: storage env precedence, stateful atomic persistence, failure cleanup, and proto poisoning immunity', t => {
  const rng = makeRng(SEED ^ 0x55aa33cc)
  const dir = mkdtempSync(join(tmpdir(), 'cf-b9-i18n-'))
  const savedEnv = {
    CHONKYFISH_SYSTEM_LOCALE: process.env.CHONKYFISH_SYSTEM_LOCALE,
    LC_ALL: process.env.LC_ALL,
    LC_MESSAGES: process.env.LC_MESSAGES,
    LANG: process.env.LANG,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(dir, { recursive: true, force: true })
  })

  // Env var precedence sequences.
  const envChoices = [undefined, '', 'C', 'c', 'C.UTF-8', 'POSIX', 'posix.UTF-8', 'zh_CN.UTF-8', 'en_US.UTF-8', 'ca_ES.UTF-8', 'ja_JP.UTF-8']
  for (let i = 0; i < 200; i++) {
    const nextEnv = {
      CHONKYFISH_SYSTEM_LOCALE: pick(rng, envChoices),
      LC_ALL: pick(rng, envChoices),
      LC_MESSAGES: pick(rng, envChoices),
      LANG: pick(rng, envChoices),
    }
    for (const [k, v] of Object.entries(nextEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    assert.equal(detectSystemLocale(), oracleDetectSystemLocale(nextEnv))
  }

  // Stateful persistence sequence on nested non-existent directory.
  const nestedDir = join(dir, 'nested', 'cfg')
  const file = join(nestedDir, DESKTOP.files.locale)
  let model = DESKTOP.locale.defaultPreference
  assert.equal(readLocalePreference(file), model)

  for (let step = 0; step < 80; step++) {
    const action = randInt(rng, 0, 4)
    if (action <= 1) {
      const next = pick(rng, LOCALE_OPTIONS)
      assert.equal(writeLocalePreference(file, next), next)
      model = next
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, locale: next })
      assert.equal(readLocalePreference(file), model)
      const sys = pick(rng, ['zh-CN', 'en-US', 'ja-JP', undefined])
      const expectedResolved = sys === undefined
        ? oracleResolveLocale(model, detectSystemLocale())
        : oracleResolveLocale(model, sys)
      assert.deepEqual(readResolvedLocale(file, sys), { locale: model, resolvedLocale: expectedResolved })
    } else if (action === 2) {
      const bad = pick(rng, ['klingon', 'fr', '', null, 123, '__proto__', 'toString', Object.create(null)])
      assert.throws(() => writeLocalePreference(file, bad), /Invalid locale preference/)
      assert.equal(readLocalePreference(file), model)
    } else {
      mkdirSync(nestedDir, { recursive: true })
      const corrupt = pick(rng, [
        '{broken',
        '[]',
        'null',
        '"en"',
        '123',
        '{}',
        '{"version":1,"locale":"fr"}',
        '{"__proto__":{"locale":"en"}}',
        '{"locale":"toString"}',
        '{"locale":"__proto__"}',
      ])
      writeFileSync(file, corrupt)
      model = DESKTOP.locale.defaultPreference
      assert.equal(readLocalePreference(file), model)
    }
    const leftovers = readdirSync(nestedDir).filter(name => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [], 'no leftover .tmp files permitted')
  }

  // Failed renameSync (target path is an existing directory) must throw and remove its .tmp file.
  const failDir = join(dir, 'rename-fail')
  const targetAsDir = join(failDir, 'locale.json')
  mkdirSync(targetAsDir, { recursive: true })
  assert.throws(() => writeLocalePreference(targetAsDir, 'en'))
  const failLeftovers = readdirSync(failDir).filter(name => name.endsWith('.tmp'))
  assert.deepEqual(failLeftovers, [], 'temp file must be cleaned up when rename fails')
  assert.equal(readLocalePreference(targetAsDir), DESKTOP.locale.defaultPreference)

  // Object.prototype.locale poisoning resistance in an isolated child process.
  const emptyJson = join(dir, 'empty.json')
  writeFileSync(emptyJson, '{}')
  const storageUrl = pathToFileURL(join(I18N_ROOT, 'storage.ts')).href
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import assert from 'node:assert/strict';
       import { readLocalePreference } from ${JSON.stringify(storageUrl)};
       Object.prototype.locale = 'en';
       assert.equal(readLocalePreference(${JSON.stringify(emptyJson)}), 'system');`,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(child.status, 0, child.stderr || child.stdout)
})

test('b9-i18n: browser isolation — zero Node globals or node:* imports in runtime bundle', async () => {
  const browserFiles = [
    'index.ts',
    'algorithms/locale.ts',
    'messages/zh-CN.ts',
    'messages/en.ts',
  ]
  for (const rel of browserFiles) {
    const src = readFileSync(join(I18N_ROOT, rel), 'utf8')
    assert.equal(/\bfrom\s+['"]node:/.test(src), false, `${rel} must not import node:*`)
    assert.equal(/\bprocess\./.test(src), false, `${rel} must not reference process.*`)
    assert.equal(/\bBuffer\b/.test(src), false, `${rel} must not reference Buffer`)
    assert.equal(/\brequire\s*\(/.test(src), false, `${rel} must not call require()`)
  }

  const result = await build({
    entryPoints: [join(I18N_ROOT, 'index.ts')],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    globalName: 'ChonkyFishI18n',
    target: 'safari16',
    charset: 'utf8',
    metafile: true,
  })
  const inputs = Object.keys(result.metafile.inputs)
  assert.equal(inputs.some(p => p.includes('storage.ts')), false, 'storage.ts must never enter browser bundle')
  const code = result.outputFiles[0].text
  assert.equal(code.includes('node:fs'), false)
  assert.equal(code.includes('node:crypto'), false)

  // Execute in an isolated VM context without any Node globals.
  const sandbox = vm.createContext(Object.create(null))
  vm.runInContext(code, sandbox)
  const mod = sandbox.ChonkyFishI18n
  // The bundled dictionaries must retain every key and its order, including empty translations.
  for (const locale of SUPPORTED_LOCALES) {
    assert.equal(JSON.stringify(mod.dictionaries[locale]), JSON.stringify(dictionaries[locale]))
    assert.equal(Object.isFrozen(mod.dictionaries[locale]), true)
    const host = createI18n(locale)
    const browser = mod.createI18n(locale)
    for (const [key, text] of Object.entries(dictionaries[locale])) {
      const params = Object.fromEntries(extractPlaceholders(text).map((name, i) => [name, i + '{literal}🐟']))
      assert.equal(browser.t(key, params), host.t(key, params), key)
    }
  }
  assert.equal(mod.isLocalePreference('en'), true)
  assert.equal(mod.resolveLocale('system', 'zh-Hans'), 'zh-CN')
  assert.equal(mod.createI18n('en').t('draft.suffix'), '')
  assert.equal(mod.createI18n('zh-CN').t('settings.worktrees.cleanSelectedCount', { count: 7 }), '清理所选（7）')
  assert.deepEqual([...mod.extractPlaceholders('{b}-{a}-{b}')], ['a', 'b'])
})
