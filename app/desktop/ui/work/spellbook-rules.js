import { bloodlustPrompt, guardSpellBody, potetoPrompt } from '../../work/algorithms/composer.js'
import {
  SPELL_CATEGORIES,
  countSpellChars,
  expandSpell,
  isReservedSpellCommand,
  parseSpellCommand,
  validateSpell,
} from '../../work/algorithms/spells.js'
import { currentLocale, t } from '../i18n.js'

export {
  SPELL_CATEGORIES,
  countSpellChars,
  expandSpell,
  guardSpellBody,
  isReservedSpellCommand,
  parseSpellCommand,
  validateSpell,
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/

export const getSpellLimits = () => __WORK_COMPOSER__.spells
export const normalizeCategory = value => (SPELL_CATEGORIES.includes(value) ? value : 'spark')
export const normalizeCmdInput = value => String(value ?? '').trim().replace(/^\/+/, '')

// Real prompts from app/desktop/work/algorithms/composer.js; preserve menu summaries, no fake uses.
export function getBuiltinSpells() {
  return [
    {
      id: 'poteto', cmd: 'poteto', hint: '急急如律令，恭请土豆姐降临！',
      body: potetoPrompt(''), category: 'builtin', sigil: 'poteto', builtin: true, expand: potetoPrompt,
    },
    {
      id: 'bloodlust', cmd: 'bloodlust', hint: '开嗜血！爆发全交，今晚就过！',
      body: bloodlustPrompt(''), category: 'builtin', sigil: 'bloodlust', builtin: true, expand: bloodlustPrompt,
    },
  ]
}

export function expandSpellForPreview(spell, appendix = '') {
  const extra = typeof appendix === 'string' ? appendix : ''
  return spell?.builtin && typeof spell.expand === 'function'
    ? spell.expand(extra)
    : guardSpellBody(expandSpell(spell, extra))
}

function classifyError(s, limits) {
  const nameRe = new RegExp(`^[a-z][a-z0-9-]{1,${Math.max(1, limits.maxNameChars - 1)}}$`)
  if (!s.cmd) return ['cmd', 'cmdRequired']
  if (s.cmd.includes('/') || !nameRe.test(s.cmd)) return ['cmd', 'cmdFormat', { max: limits.maxNameChars }]
  if (isReservedSpellCommand(s.cmd)) return ['cmd', 'cmdReserved', { cmd: s.cmd }]
  if (!s.hint.isWellFormed() || CTRL_RE.test(s.hint)) return ['hint', 'hintInvalid']
  if (!s.hint) return ['hint', 'hintRequired']
  const hintLen = countSpellChars(s.hint)
  if (hintLen > limits.maxHintChars) return ['hint', 'hintTooLong', { max: limits.maxHintChars, count: hintLen }]
  if (!s.body.isWellFormed() || s.body.includes('\0')) return ['body', 'bodyInvalid']
  if (!s.body) return ['body', 'bodyRequired']
  const bodyLen = countSpellChars(s.body)
  if (bodyLen > limits.maxChars) {
    return ['body', 'bodyTooLong', { count: bodyLen, max: limits.maxChars, over: bodyLen - limits.maxChars }]
  }
  if (!SPELL_CATEGORIES.includes(s.category)) return ['category', 'categoryInvalid']
  return ['body', null]
}

export function validateSpellDraft(spell, limits = getSpellLimits(), existing = [], ignoreId = null) {
  const cmd = normalizeCmdInput(spell?.cmd)
  const hint = String(spell?.hint ?? '').trim()
  const body = String(spell?.body ?? '').trim()
  const normalized = { cmd, hint, body, category: spell?.category }
  const reason = validateSpell(normalized, limits)
  if (reason) {
    const [field, key, vars] = classifyError(normalized, limits)
    const message = currentLocale() === 'zh-CN' || !key ? reason : t('spellbook.validate.' + key, vars)
    return { ok: false, field, message }
  }
  if (existing.some(item => item.cmd === cmd && item.id !== ignoreId)) {
    return { ok: false, field: 'cmd', message: t('spellbook.validate.cmdDuplicate', { cmd }) }
  }
  return { ok: true, spell: normalized, bodyLen: countSpellChars(body) }
}

// Compact SVG specs with template caching: each icon/sigil is built once and cloned.
const S = (d, extra) => ['path', { d, stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', ...extra }]
const C = (cx, cy, r, extra) => ['circle', { cx, cy, r, ...extra }]
const ST = { stroke: 'currentColor', 'stroke-width': '1.6' }
const SIGILS = {
  poteto: [S('M10 2l2.1 4.9 5.3.5-4 3.5 1.2 5.2L10 13.3 5.4 16.1l1.2-5.2-4-3.5 5.3-.5L10 2z', { fill: 'currentColor', 'fill-opacity': '0.16' }), C(10, 10, 1.4, { fill: 'currentColor' })],
  bloodlust: [S('M11.6 2L4.8 10.6h4.5L8.4 18l6.8-8.6h-4.5L11.6 2z', { fill: 'currentColor', 'fill-opacity': '0.18' })],
  debug: [C(9.2, 9.2, 4.8, ST), S('M13 13l3.8 3.8M9.2 6.8v4.8M6.8 9.2h4.8')],
  refactor: [S('M3.5 14.5L13 5M10.5 3.8l5.7 5.7M4 6.2h4.2M6.1 4.1v4.2'), C(5.2, 14.8, 2, { fill: 'currentColor', 'fill-opacity': '0.22', stroke: 'currentColor', 'stroke-width': '1.4' })],
  guard: [S('M10 2.5l6.2 2.4v4.9c0 3.7-2.6 6.7-6.2 7.7-3.6-1-6.2-4-6.2-7.7V4.9L10 2.5z', { fill: 'currentColor', 'fill-opacity': '0.12' }), S('M7.3 10.1l1.9 1.9 3.6-3.8')],
  ship: [S('M3.2 10.4L16.5 4l-4.2 12.8-2.9-4.5-6.2-1.9z', { fill: 'currentColor', 'fill-opacity': '0.14' }), S('M9.4 12.3L16.5 4', { 'stroke-width': '1.5' })],
  spark: [S('M10 2.4l1.7 5.1 5.1 1.7-5.1 1.7L10 16l-1.7-5.1-5.1-1.7 5.1-1.7L10 2.4z', { fill: 'currentColor', 'fill-opacity': '0.15' }), C(15.5, 15.2, 1.3, { fill: 'currentColor' })],
}
const ICONS = {
  sparkBtn: [14, '0 0 16 16', [['path', { d: 'M8 1.5l1.6 4.1L14 7.2l-4.4 1.6L8 13l-1.6-4.2L2 7.2l4.4-1.6L8 1.5z', fill: 'currentColor' }], C(13, 12.5, 1.1, { fill: 'currentColor' })]],
  search: [14, '0 0 16 16', [C(7, 7, 4.5, ST), S('M10.5 10.5L14 14')]],
  close: [13, '0 0 14 14', [S('M3 3l8 8M11 3l-8 8', { 'stroke-width': '1.7' })]],
  lock: [10, '0 0 12 12', [['rect', { x: 2.2, y: 5.4, width: 7.6, height: 5.2, rx: 1.3, stroke: 'currentColor', 'stroke-width': '1.35' }], S('M4 5.4V3.9a2 2 0 114 0v1.5', { 'stroke-width': '1.35' })]],
  copy: [12, '0 0 14 14', [['rect', { x: 4.5, y: 4.5, width: 7, height: 7, rx: 1.5, stroke: 'currentColor', 'stroke-width': '1.4' }], S('M9.2 4.5V3.5a1.5 1.5 0 00-1.5-1.5H3.5A1.5 1.5 0 002 3.5v4.2a1.5 1.5 0 001.5 1.5h1', { 'stroke-width': '1.4' })]],
  edit: [12, '0 0 14 14', [S('M8.8 2.6l2.6 2.6L5 11.6H2.4V9l6.4-6.4z', { 'stroke-width': '1.4' })]],
  trash: [12, '0 0 14 14', [S('M2.5 4h9M5.2 4V2.8a.8.8 0 01.8-.8h2a.8.8 0 01.8.8V4M4 4l.5 7.4a1 1 0 001 .9h3a1 1 0 001-.9L10 4', { 'stroke-width': '1.35' })]],
  play: [11, '0 0 12 12', [['path', { d: 'M3 2.2l6.8 3.8L3 9.8V2.2z', fill: 'currentColor' }]]],
  check: [13, '0 0 14 14', [S('M2.5 7.3L5.6 10.4L11.5 3.6', { 'stroke-width': '2' })]],
  refresh: [13, '0 0 14 14', [S('M11.6 7a4.6 4.6 0 11-1.3-3.2M11.6 2.3v2.5H9.1', { 'stroke-width': '1.5' })]],
}

const svgCache = new Map()
function createSvg(w, h, vb, nodes, className) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(w))
  svg.setAttribute('height', String(h))
  svg.setAttribute('viewBox', vb)
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.setAttribute('class', className)
  for (const [tag, attrs] of nodes) {
    const node = document.createElementNS(SVG_NS, tag)
    for (const k in attrs) node.setAttribute(k, String(attrs[k]))
    svg.append(node)
  }
  return svg
}
function cachedSvg(key, build) {
  let tpl = svgCache.get(key)
  if (!tpl) {
    tpl = build()
    svgCache.set(key, tpl)
  }
  return tpl.cloneNode(true)
}

export const makeSigil = name => {
  const key = SIGILS[name] ? name : 'spark'
  return cachedSvg('s:' + key, () => createSvg(18, 18, '0 0 20 20', SIGILS[key]))
}
export const makeIcon = (name, cls) => {
  const spec = ICONS[name]
  if (!spec) return null
  return cachedSvg('i:' + name + ':' + (cls || ''), () => createSvg(spec[0], spec[0], spec[1], spec[2], cls))
}
export function makeHeroArt() {
  return cachedSvg('hero', () => {
    const defs = document.createElementNS(SVG_NS, 'defs')
    const grad = document.createElementNS(SVG_NS, 'linearGradient')
    for (const [k, v] of [['id', 'sbHeroArcGrad'], ['x1', '20'], ['y1', '14'], ['x2', '200'], ['y2', '156'], ['gradientUnits', 'userSpaceOnUse']]) grad.setAttribute(k, v)
    for (const [offset, color, opacity] of [['0%', '#52E5A9', '0.72'], ['52%', '#38BDF8', '0.45'], ['100%', '#0A66D6', '0.06']]) {
      const stop = document.createElementNS(SVG_NS, 'stop')
      stop.setAttribute('offset', offset)
      stop.setAttribute('stop-color', color)
      stop.setAttribute('stop-opacity', opacity)
      grad.append(stop)
    }
    defs.append(grad)
    const svg = createSvg(220, 176, '0 0 220 176', [
      C(136, 78, 64, { stroke: 'url(#sbHeroArcGrad)', 'stroke-width': 1, 'stroke-dasharray': '4 6' }),
      C(136, 78, 44, { stroke: 'rgba(125,211,252,0.28)', 'stroke-width': 1.2 }),
      S('M90 112 C110 62, 152 36, 194 46 C172 64, 158 84, 154 114 C132 104, 112 104, 90 112Z', { stroke: 'url(#sbHeroArcGrad)', fill: 'rgba(56,189,248,0.08)' }),
      S('M104 94 L176 58', { stroke: 'rgba(82,229,169,0.52)', 'stroke-width': 1.2 }),
      ['path', { d: 'M136 18 L139 27 L148 30 L139 33 L136 42 L133 33 L124 30 L133 27Z', fill: '#52E5A9', opacity: 0.9 }],
      C(182, 108, 3, { fill: '#79B8FF' }),
      C(94, 48, 2.2, { fill: '#FDE68A' }),
      S('M72 78 H84 M188 78 H200', { stroke: 'rgba(255,255,255,0.26)', 'stroke-width': 1.2 }),
    ], 'sb-hero-art')
    svg.prepend(defs)
    return svg
  })
}
