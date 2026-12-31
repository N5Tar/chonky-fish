import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Script } from 'node:vm'
import { buildSync } from 'esbuild'
import { DESKTOP } from '../../../../../core/contracts/spec.ts'
import { splitVisualBlocks } from '../markdown/algorithms/visual-blocks.ts'
import { tooltipPlacement } from '../algorithms/link-tooltip.ts'
import { visualHead } from '../visual-head.mjs'
import pierreLight from '@pierre/highlights/themes/pierre-light'

// Deterministic Mulberry32 PRNG (fixed seed for reproducible property tests).
function makeRng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
  }
}
const pick = (rng, list) => list[Math.floor(rng() * list.length)]
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1))

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url))
let cachedBundle
async function loadModules() {
  if (cachedBundle) return cachedBundle
  const entry = `
export { destination, imageSource, referenceHref, linkProseFiles } from './app/desktop/ui/work/markdown/algorithms/destination.ts'
export { tableClipboard } from './app/desktop/ui/work/markdown/algorithms/table.ts'
export { readableSyntaxTheme } from './app/desktop/ui/work/markdown/algorithms/code-theme.ts'
export { visualHeight, usesViewportHeight, visualZoom } from './app/desktop/ui/work/markdown/algorithms/visual-layout.ts'
export { openVisual, saveVisual } from './app/desktop/ui/work/markdown/visual-channel.ts'
`
  const built = buildSync({
    stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    define: {
      __IMAGE_SCHEME__: JSON.stringify(DESKTOP.work.imageScheme),
      __WORK_PATH_LIMIT__: String(DESKTOP.work.maxPathChars),
      __VISUAL_LAYOUT__: JSON.stringify(DESKTOP.work.visualLayout),
      __VISUAL_PREVIEW__: JSON.stringify(DESKTOP.work.visualPreview),
      __VISUAL_SCHEME__: JSON.stringify(DESKTOP.work.visualScheme),
    },
  }).outputFiles[0].text
  const dir = mkdtempSync(join(tmpdir(), 'cf-b5-md-props-'))
  try {
    const file = join(dir, 'bundle.mjs')
    writeFileSync(file, built)
    cachedBundle = await import(pathToFileURL(file).href)
    return cachedBundle
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Independent reference implementations (oracles).
const oracleSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const oracleWide = /\p{Emoji_Presentation}|\ufe0f|\p{Regional_Indicator}|\u20e3|[\u1100-\u115f\u2e80-\u3029\u302e-\u3098\u309b-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{16fe3}\u{16ff0}-\u{191d2}\u{1aff0}-\u{1b2fb}\u{20000}-\u{2fffd}\u{30000}-\u{3fffd}]/u
function oracleWidth(text) {
  let n = 0
  for (const { segment } of oracleSegmenter.segment(text)) n += oracleWide.test(segment) ? 2 : 1
  return n
}
function oracleLuminance(channel) {
  const v = channel / 255
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
}
function oracleDarken(color) {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color)
  if (!m) return color
  const min = ['#1ca1c7', '#636363', '#1a85d4'].includes(color.toLowerCase()) ? 6 : 4.5
  let rgb = [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16))
  while ((0.69 + 0.05) / (0.2126 * oracleLuminance(rgb[0]) + 0.7152 * oracleLuminance(rgb[1]) + 0.0722 * oracleLuminance(rgb[2]) + 0.05) < min) {
    rgb = rgb.map(c => Math.floor(c * 0.96))
  }
  return '#' + rgb.map(c => c.toString(16).padStart(2, '0')).join('') + (m[2] || '')
}
function plainText(node) {
  if (node.type === 'text') return node.value
  return (node.children || []).map(plainText).join('')
}

// Lightweight DOM stub for tableClipboard tests.
function withDomStub(fn) {
  const saved = {
    Node: globalThis.Node,
    HTMLElement: globalThis.HTMLElement,
    HTMLImageElement: globalThis.HTMLImageElement,
    HTMLTableSectionElement: globalThis.HTMLTableSectionElement,
    getComputedStyle: globalThis.getComputedStyle,
  }
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 }
  class MockHTMLElement {
    constructor() { this.hidden = false; this.style = { textAlign: '' }; this.dataset = {} }
  }
  class MockHTMLImageElement extends MockHTMLElement {
    constructor(alt = '') { super(); this.alt = alt }
  }
  class MockHTMLTableSectionElement extends MockHTMLElement {
    constructor(localName, rows) { super(); this.localName = localName; this.rows = rows }
    matches(sel) { return sel.split(',').some(part => part.trim() === this.localName) }
  }
  globalThis.HTMLElement = MockHTMLElement
  globalThis.HTMLImageElement = MockHTMLImageElement
  globalThis.HTMLTableSectionElement = MockHTMLTableSectionElement
  globalThis.getComputedStyle = el => ({ direction: el._dir || 'ltr' })
  try {
    return fn({
      text: data => ({ nodeType: 3, data }),
      el(tag, children = [], opts = {}) {
        const Base = tag === 'img' ? MockHTMLImageElement : MockHTMLElement
        const node = new Base()
        node.nodeType = 1
        node.tagName = tag.toUpperCase()
        node.localName = tag.toLowerCase()
        node.hidden = Boolean(opts.hidden)
        node.alt = opts.alt || ''
        node.colSpan = opts.colSpan ?? 1
        node.rowSpan = opts.rowSpan ?? 1
        node.style = { textAlign: opts.textAlign || '' }
        node.dataset = opts.dataset || {}
        const attrs = { ...opts.attrs }
        if (opts.align) attrs.align = opts.align
        // HTMLTableCellElement.align reflects the content attribute.
        Object.defineProperty(node, 'align', { get: () => attrs.align ?? '' })
        if (opts.dataset && Object.hasOwn(opts.dataset, 'markdownCopy')) {
          attrs['data-markdown-copy'] = opts.dataset.markdownCopy
        }
        node.attrs = attrs
        node.childNodes = children
        node.children = children
        node.hasAttribute = k => Object.hasOwn(attrs, k)
        node.getAttribute = k => Object.hasOwn(attrs, k) ? attrs[k] : null
        node.matches = sel => sel.split(',').some(part => {
          part = part.trim()
          if (part === '[aria-hidden="true"]') return attrs['aria-hidden'] === 'true'
          return part === node.localName
        })
        return node
      },
      table(sectionsSpec, dir = 'ltr') {
        const rows = []
        const sections = []
        let rowIndex = 0
        for (const [secTag, secRows] of sectionsSpec) {
          const sectionRows = []
          const section = new MockHTMLTableSectionElement(secTag, sectionRows)
          for (const cells of secRows) {
            const tr = { parentNode: section, rowIndex: rowIndex++, cells }
            sectionRows.push(tr)
            rows.push(tr)
          }
          sections.push(section)
        }
        return { _dir: dir, rows, children: sections }
      },
    })
  } finally {
    Object.assign(globalThis, saved)
  }
}

test('splitVisualBlocks 属性：透明/不透明标签边界、流式隐藏源码、围栏长度与取消回退', () => {
  const rng = makeRng(0xb5a11)
  const opaqueTags = ['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'pre', 'code']
  for (let i = 0; i < 80; i++) {
    const tag = pick(rng, opaqueTags)
    const decoy = `</${tag.slice(0, 2)}></html>`
    const body = `<${tag}>${'x'.repeat(randInt(rng, 0, 12))}${decoy}</${tag}>`
    const comment = `<!-- </html> ${i} -->`
    const doc = `<!doctype html><html><head><title>看板 &amp; ${i}</title></head><body>${comment}${body}<span data-x="</html>">ok</span></body></html>`
    const prefix = `说明${i}\n`
    const suffix = `\n尾注${i}`
    const parsed = splitVisualBlocks(prefix + doc + suffix, false)
    assert.deepEqual(parsed, [
      { type: 'markdown', text: prefix },
      { type: 'visual', html: doc, title: tag === 'title' ? `看板 & ${i}` : `看板 & ${i}`, streaming: false },
      { type: 'markdown', text: suffix },
    ])
    // Streaming cut inside opaque block must keep streaming=true and never drop bytes.
    const cut = randInt(rng, '<!doctype html'.length, doc.length - 1)
    const partial = doc.slice(0, cut)
    const streamed = splitVisualBlocks(prefix + partial, true)
    assert.equal(streamed.length, 2)
    assert.equal(streamed[1].type, 'visual')
    assert.equal(streamed[1].streaming, true)
    assert.equal(streamed[1].html, partial)
  }
  // Cancelled unclosed document containing tildes must use a strictly longer tilde fence.
  for (let tildes = 1; tildes <= 8; tildes++) {
    const broken = `<html><body><script>${'~'.repeat(tildes)}`
    const fallback = splitVisualBlocks(broken, false)
    assert.equal(fallback.length, 1)
    assert.equal(fallback[0].type, 'markdown')
    const fence = fallback[0].text.match(/^\n\n(~+)html\n/)[1]
    assert.ok(fence.length > Math.max(2, tildes), `fence ${fence.length} <= ${tildes}`)
    assert.ok(fallback[0].text.endsWith('\n' + fence))
  }
  // Shorter closing fence never ends a longer opening fence; trailing text rejects html fence.
  for (let len = 4; len <= 7; len++) {
    const opener = '`'.repeat(len)
    const shortCloser = '`'.repeat(len - 1)
    const incomplete = `${opener}fish-html\n<b>hi</b>\n${shortCloser}`
    assert.equal(splitVisualBlocks(incomplete, false), null)
    const pending = splitVisualBlocks(incomplete, true)
    assert.equal(pending[0].streaming, true)
    const complete = `${incomplete}\n${opener}`
    assert.deepEqual(splitVisualBlocks(complete, false), [
      { type: 'visual', html: `<b>hi</b>\n${shortCloser}\n`, title: 'HTML 预览', streaming: false },
    ])
  }
  // Non-document html fences and prose/code/escaped contexts stay Markdown.
  assert.equal(splitVisualBlocks('~~~html\n<!-- note --><html><body>x\n~~~', false), null)
  assert.equal(splitVisualBlocks('~~~fish-html\n<!-- note --><html><body>x\n~~~', false), null)
  assert.equal(splitVisualBlocks('~~~html\n<html><body>ok</body></html>\ntrail\n~~~', false), null)
  assert.equal(splitVisualBlocks('`<html><body>x</body></html>`', false), null)
  assert.equal(splitVisualBlocks('\\<html><body>x</body></html>', false), null)
  assert.equal(splitVisualBlocks('> <html><body>x</body></html>', false), null)
})

test('destination 与 linkProseFiles 属性：协议白名单、路径编码、行号边界与文本守恒', async () => {
  const { destination, imageSource, referenceHref, linkProseFiles } = await loadModules()
  const rng = makeRng(0xb5d01)
  // Reject dangerous or malformed destinations.
  for (const bad of [
    '', null, undefined, '//evil.example/a', '\\\\server\\share', 'foo\\bar.ts',
    'javascript:alert(1)', 'data:text/html,<script>', 'vbscript:msgbox(1)', 'ftp://example.org/a',
    'https://user:pass@example.org/', 'file://remote/etc/passwd', 'file:///a?query=1',
    'file:///a%2fb.ts', 'file:///a%5cb.ts', 'src/a\x00b.ts', 'src/a\nb.ts', 'src/a\x7fb.ts',
    'relative.ts', 'file:///%zz',
  ]) assert.equal(destination(bad, bad === 'relative.ts' ? undefined : '/tmp/proj'), null, String(bad))

  // Valid random local paths with %, spaces, and line suffixes round-trip cleanly.
  for (let i = 0; i < 120; i++) {
    const base = `dir${i}/100% file_${randInt(rng, 0, 99)}.ts`
    const line = randInt(rng, 1, 50000)
    const mode = i % 4
    const encodedBase = base.replaceAll('%', '%25')
    const raw = mode === 0 ? `${encodedBase}:${line}`
      : mode === 1 ? `${encodedBase}:${line}:9`
        : mode === 2 ? `${encodedBase}#L${line}`
          : `${encodedBase}#L${line}C4-L${line + 3}`
    const res = destination(raw, '/tmp/work space')
    assert.ok(res && res.path === `/tmp/work space/${base}`, `path mismatch for ${raw}`)
    assert.equal(res.line, line)
    assert.ok(res.href.startsWith('file:///tmp/work%20space/'))
    assert.ok(res.href.includes('100%25'))
    assert.equal(imageSource(res.href, false), res.href.replace(/^file:\/\//, `${DESKTOP.work.imageScheme}://`))
    assert.equal(imageSource(res.href, true), res.href.replace(/^file:\/\//, `${DESKTOP.work.imageScheme}://viewed`))
  }
  // Overflow or zero line number omitted.
  assert.equal(destination('src/a.ts:0', '/tmp').line, undefined)
  assert.equal(destination('src/a.ts:99999999999999999999', '/tmp').line, undefined)
  assert.equal(destination('~/notes/a.md', '/tmp').path, '/~/notes/a.md')
  assert.equal(referenceHref('localhost:5173/api'), 'http://localhost:5173/api')
  assert.equal(referenceHref('v1.2.3'), undefined)

  // linkProseFiles preserves text content and never rewrites protected tags or overlong tokens.
  const longName = 'a'.repeat(DESKTOP.work.maxPathChars) + '.ts'
  const tree = {
    type: 'root',
    children: [
      {
        type: 'element', tagName: 'p', properties: {},
        children: [
          { type: 'text', value: `查看 src/app.ts:12、${longName}、v2.3.4、https://example.org/a.ts 与 localhost:3000。` },
          { type: 'element', tagName: 'code', properties: {}, children: [{ type: 'text', value: 'inside.ts' }] },
          { type: 'element', tagName: 'a', properties: { href: 'https://x.test' }, children: [{ type: 'text', value: 'link.ts' }] },
          { type: 'element', tagName: 'span', properties: { dataMarkdownMath: '' }, children: [{ type: 'text', value: 'math.ts' }] },
        ],
      },
    ],
  }
  const before = plainText(tree)
  linkProseFiles(tree)
  assert.equal(plainText(tree), before)
  const links = tree.children[0].children.filter(n => n.type === 'element' && n.tagName === 'a')
  assert.deepEqual(links.map(a => a.properties.href), ['src/app.ts:12', 'http://localhost:3000', 'https://x.test'])
})

test('tableClipboard 属性：ASCII 快路径与 Segmenter oracle 一致、合并单元格/转义/安全剥离', async () => {
  const { tableClipboard } = await loadModules()
  const rng = makeRng(0xb57ab1e)
  const alphabet = ['a', 'Z', '0', ' ', '-', '#', '*', '|', '"', ',', '`', '中', '鱼', 'é', '\u0301', '😀', '👍\uFE0F', '🇨🇳', '1\uFE0F\u20E3', '\u200d']
  withDomStub(dom => {
    // Empty table edge case.
    assert.deepEqual(tableClipboard(dom.table([['tbody', []]]), 'markdown'), { text: '' })

    // Verify chat column widths match independent Intl.Segmenter oracle across 100 random tables.
    for (let trial = 0; trial < 100; trial++) {
      const cols = randInt(rng, 1, 5)
      const aligns = Array.from({ length: cols }, () => pick(rng, ['left', 'center', 'right', '']))
      const genText = asciiOnly => {
        const len = randInt(rng, 0, 10)
        let s = ''
        for (let k = 0; k < len; k++) {
          s += asciiOnly ? String.fromCharCode(randInt(rng, 0x20, 0x7e)) : pick(rng, alphabet)
        }
        return s
      }
      const asciiOnly = trial % 2 === 0
      const header = aligns.map((align, c) => dom.el('th', [dom.text(genText(asciiOnly) || `H${c}`)], { align }))
      const bodyRows = Array.from({ length: randInt(rng, 1, 6) }, () =>
        Array.from({ length: cols }, () => dom.el('td', [dom.text(genText(asciiOnly))])))
      const tbl = dom.table([['thead', [header]], ['tbody', bodyRows]])
      const chat = tableClipboard(tbl, 'chat')
      const lines = chat.text.split('\n')
      const fence = lines[0]
      assert.match(fence, /^`{3,}$/)
      assert.equal(lines[lines.length - 1], fence)
      const inner = lines.slice(1, -1)
      assert.ok(!inner.join('\n').includes(fence))
      const sepWidths = inner[1].split('  ').map(s => s.length)
      const rawGrid = [header, ...bodyRows].map(r => r.map(cell => cell.childNodes[0].data.replace(/\s+/g, ' ').trim()))
      for (let c = 0; c < cols; c++) {
        const expected = Math.max(1, ...rawGrid.map(row => oracleWidth(row[c])))
        assert.equal(sepWidths[c], expected, `trial ${trial} col ${c}`)
      }
      // CSV quoting invariant.
      const csv = tableClipboard(tbl, 'csv').text.split('\n')
      assert.equal(csv.length, rawGrid.length)
      // Markdown escapes '|' and aligns header rule.
      const md = tableClipboard(tbl, 'markdown').text.split('\n')
      assert.equal(md.length, rawGrid.length + 1)
      const rules = { left: ':---', center: ':---:', right: '---:', '': '---' }
      assert.equal(md[1], '| ' + aligns.map(value => rules[value]).join(' | ') + ' |')
    }

    // Merged cells isolated per rowGroup + hidden/button/svg/aria-hidden stripped + HTML escaped.
    const xss = '<script>alert(1)</script>&"x"'
    const merged = dom.table([
      ['thead', [
        [dom.el('th', [dom.text('A'), dom.el('button', [dom.text('按钮')])], { colSpan: 2, align: 'center' }),
          dom.el('th', [dom.text('B'), dom.el('svg', [dom.text('图标')])], { rowSpan: 0, align: 'right' })],
      ]],
      ['tbody', [
        [dom.el('td', [dom.text(xss), dom.el('span', [dom.text('隐')], { hidden: true }), dom.el('span', [dom.text('aria')], { attrs: { 'aria-hidden': 'true' } })], { rowSpan: 2 }),
          dom.el('td', [dom.el('code', [dom.text('`x``')]), dom.el('img', [], { alt: '图' })]),
          dom.el('td', [dom.el('span', [dom.text('RAW')], { dataset: { markdownCopy: 'COPY' } })])],
        [dom.el('td', [dom.el('a', [dom.text('链接')], { attrs: { href: 'https://example.org' } })]),
          dom.el('td', [dom.text('末')])],
      ]],
    ], 'rtl')
    const tsv = tableClipboard(merged, 'tsv').text.split('\n')
    assert.deepEqual(tsv, [
      'A\t\tB',
      `${xss}\t\`x\`\`图\tCOPY`,
      '\t链接\t末',
    ])
    const md = tableClipboard(merged, 'markdown').text
    assert.ok(md.includes('``` `x`` ```'))
    assert.ok(md.includes('[链接](https://example.org)'))
    assert.ok(md.includes('| :---: | :---: | ---: |'))
    const html = tableClipboard(merged, 'html').text
    assert.ok(html.startsWith('<table dir="rtl"'))
    assert.ok(!html.includes('<script>') && !html.includes('按钮') && !html.includes('图标') && !html.includes('href='))
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;&amp;&quot;x&quot;'))
  })
})

test('readableSyntaxTheme 属性：对比度下限、透明度保留、不修改入参且与参考公式逐位一致', async () => {
  const { readableSyntaxTheme } = await loadModules()
  const rng = makeRng(0xb5c010)
  const hex = () => '#' + Math.floor(rng() * 0x1000000).toString(16).padStart(6, '0')
  const syntax = {
    s1: '#1ca1c7',
    s2: '#636363',
    s3: '#1a85d4',
    upper: '#1CA1C7FF',
    named: 'var(--x)',
    empty: { font_style: 'italic' },
  }
  for (let i = 0; i < 400; i++) {
    const color = hex() + (i % 5 === 0 ? 'AB' : '')
    syntax['k' + i] = i % 2 === 0 ? color : { color, font_weight: 600 }
  }
  const input = { name: 'orig', appearance: 'light', style: { syntax } }
  const snapshot = structuredClone(input)
  const result = readableSyntaxTheme(input)
  assert.deepEqual(input, snapshot)
  assert.equal(result.name, 't3-light')
  for (const [k, v] of Object.entries(syntax)) {
    const actual = result.style.syntax[k]
    if (typeof v === 'string') assert.equal(actual, oracleDarken(v), k)
    else if (v.color) assert.equal(actual.color, oracleDarken(v.color), k)
    else assert.deepEqual(actual, v, k)
  }
  const real = readableSyntaxTheme(pierreLight)
  assert.equal(real.name, 't3-light')
  for (const [scope, v] of Object.entries(pierreLight.style.syntax)) {
    const color = typeof v === 'string' ? v : v.color
    if (!color) continue
    const got = typeof real.style.syntax[scope] === 'string' ? real.style.syntax[scope] : real.style.syntax[scope].color
    assert.equal(got, oracleDarken(color), scope)
  }
})

test('tooltipPlacement 与 visualLayout 属性：视口边距、防溢出与 100vh 防反馈环', async () => {
  const { visualHeight, usesViewportHeight, visualZoom } = await loadModules()
  const rng = makeRng(0xb5f10)
  for (let i = 0; i < 500; i++) {
    const width = randInt(rng, 200, 1800)
    const height = randInt(rng, 100, 1200)
    const toolbar = randInt(rng, 0, 80)
    const linkTop = randInt(rng, -20, height + 20)
    const linkH = randInt(rng, 10, 60)
    const linkLeft = randInt(rng, 0, width)
    const linkW = randInt(rng, 10, 200)
    const popupW = randInt(rng, 40, Math.min(480, width - 10))
    const popupH = randInt(rng, 20, 400)
    const pos = tooltipPlacement(
      { left: linkLeft, top: linkTop, bottom: linkTop + linkH, width: linkW, height: linkH },
      { width: popupW, height: popupH }, width, height, toolbar,
    )
    const above = linkTop - 9 - toolbar
    const below = height - 9 - (linkTop + linkH)
    if (Math.max(above, below) <= 0) {
      assert.equal(pos, null)
    } else {
      assert.ok(pos && pos.maxHeight > 0)
      assert.ok(pos.left >= 5 && pos.left <= width - 5 - popupW)
      if (pos.side === 'top') assert.ok(pos.top + Math.min(pos.maxHeight, popupH) === linkTop - 4)
      else assert.equal(pos.top, linkTop + linkH + 4)
    }
  }
  const layout = DESKTOP.work.visualLayout
  assert.equal(visualHeight(1200, true), DESKTOP.work.visualPreview.viewportHeight)
  assert.equal(visualHeight(1, false), layout.minHeight)
  assert.equal(visualHeight(layout.maxHeight + 500, false), layout.maxHeight)
  assert.equal(visualHeight(123.2, false), 124)
  assert.equal(usesViewportHeight('main { min-height: 100dvh; }'), true)
  assert.equal(usesViewportHeight('body { block-size: 100vb; }'), true)
  assert.equal(usesViewportHeight('body { height: 100px; }'), false)
  for (let s = layout.zoomMin; s <= layout.zoomMax; s += 0.1) {
    const z = visualZoom(s)
    assert.ok(z.smaller >= layout.zoomMin && z.smaller <= s)
    assert.ok(z.larger <= layout.zoomMax && z.larger >= s)
  }
})

test('visualHead 经典脚本与 openVisual 渠道隔离、异步竞态及同步抛错清理', async () => {
  const head = visualHead()
  const script = head.match(/<script data-limits='[^']+'>([\s\S]*)<\/script>/)[1]
  new Script(script)
  assert.doesNotMatch(script, /\b(?:export|import)\s/)
  assert.match(script, /RTCPeerConnection/)
  assert.match(script, /securitypolicyviolation/)

  const { openVisual } = await loadModules()
  const prevWindow = globalThis.window
  const listeners = new Set()
  const posted = []
  let prepareResolve, prepareThrows = false
  const win = {
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn) },
    webkit: {
      messageHandlers: {
        workVisual: {
          postMessage(msg) {
            posted.push(msg)
            if (prepareThrows) throw new Error('boom')
            if (msg.action === 'prepare') return new Promise(resolve => { prepareResolve = resolve })
            return Promise.resolve(true)
          },
        },
      },
    },
  }
  globalThis.window = win
  const emit = event => { for (const fn of listeners) fn(event) }
  const noop = () => {}
  try {
    // 1. Synchronous bridge throw must remove listener and not leak.
    prepareThrows = true
    assert.throws(() => openVisual({ isConnected: true, contentWindow: {}, src: '' }, '<p/>', {
      onHeight: noop, onConsole: noop, onEscape: noop, onError: noop,
    }))
    assert.equal(listeners.size, 0)

    // 2. Dispose before prepare resolves discards exactly once and never sets frame.src.
    prepareThrows = false
    const frameA = { isConnected: true, contentWindow: {}, src: '' }
    const chA = openVisual(frameA, '<p/>', { onHeight: noop, onConsole: noop, onEscape: noop, onError: noop })
    chA.dispose()
    chA.dispose()
    prepareResolve(`${DESKTOP.work.visualScheme}://one-use/a`)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(frameA.src, '')
    assert.equal(posted.filter(m => m.action === 'discard').length, 1)
    assert.equal(listeners.size, 0)

    // 3. Reject invalid scheme, wrong origin, wrong source, and cap console messages.
    const errors = [], heights = [], consoles = []
    let escapes = 0
    const frameB = { isConnected: true, contentWindow: { id: 'ok' }, src: '' }
    const chB = openVisual(frameB, '<p/>', {
      onHeight: v => heights.push(v),
      onConsole: (m, l) => consoles.push([m, l]),
      onEscape: () => escapes++,
      onError: e => errors.push(e),
    })
    prepareResolve('https://evil.example/x')
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(frameB.src, '')
    assert.equal(errors.length, 1)
    chB.dispose()

    const chC = openVisual(frameB, '<p/>', {
      onHeight: v => heights.push(v),
      onConsole: (m, l) => consoles.push([m, l]),
      onEscape: () => escapes++,
      onError: e => errors.push(e),
    })
    prepareResolve(`${DESKTOP.work.visualScheme}://one-use/c`)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(frameB.src, `${DESKTOP.work.visualScheme}://one-use/c`)
    emit({ source: {}, origin: 'null', data: { fishVisual: 'height', value: 200 } })
    emit({ source: frameB.contentWindow, origin: 'https://x.test', data: { fishVisual: 'height', value: 201 } })
    emit({ source: frameB.contentWindow, origin: 'null', data: 'primitive' })
    emit({ source: frameB.contentWindow, origin: 'null', data: null })
    emit({ source: frameB.contentWindow, origin: 'null', data: { fishVisual: 'height', value: 320 } })
    emit({ source: frameB.contentWindow, origin: 'null', data: { fishVisual: 'escape' } })
    const cap = DESKTOP.work.visualPreview.maxConsoleMessages
    for (let i = 0; i < cap + 5; i++) {
      emit({ source: frameB.contentWindow, origin: 'null', data: { fishVisual: 'console', value: 'x'.repeat(DESKTOP.work.visualPreview.maxConsoleChars + 20), level: 'warn' } })
    }
    assert.deepEqual(heights, [320])
    assert.equal(escapes, 1)
    assert.equal(consoles.length, cap)
    assert.equal(consoles[0][0].length, DESKTOP.work.visualPreview.maxConsoleChars)
    chC.dispose()
    chC.dispose()
    assert.equal(listeners.size, 0)
  } finally {
    globalThis.window = prevWindow
  }
})
