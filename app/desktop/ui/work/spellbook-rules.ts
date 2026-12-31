import { isWellFormedString } from '../../work/algorithms/unicode.ts'
import { bloodlustPrompt, guardSpellBody, potetoPrompt } from '../../work/algorithms/composer.ts'
import {
  SPELL_CATEGORIES,
  countSpellChars,
  expandSpell,
  isReservedSpellCommand,
  isSpellCategory,
  parseSpellCommand,
  validateSpell,
  type SpellCategory,
} from '../../work/algorithms/spells.ts'
import { currentLocale, t } from '../i18n.ts'
import type { SpellDraft, SpellLimits } from './algorithms/spell-forge-inline.ts'

export {
  SPELL_CATEGORIES,
  countSpellChars,
  expandSpell,
  guardSpellBody,
  isReservedSpellCommand,
  parseSpellCommand,
  validateSpell,
}

export type SpellFieldKey = 'cmd' | 'hint' | 'body' | 'category'
export type SpellSigilName = 'poteto' | 'bloodlust' | SpellCategory
export type SpellIconName =
  | 'sparkBtn' | 'search' | 'close' | 'lock' | 'copy'
  | 'edit' | 'trash' | 'play' | 'check' | 'refresh'

export interface BuiltinSpellSpec {
  readonly id: 'poteto' | 'bloodlust'
  readonly cmd: 'poteto' | 'bloodlust'
  readonly hint: string
  readonly body: string
  readonly category: 'builtin'
  readonly sigil: 'poteto' | 'bloodlust'
  readonly builtin: true
  readonly expand: (request?: string) => string
}

export interface PreviewSpellLike {
  readonly builtin?: boolean
  readonly body?: unknown
  readonly expand?: (request?: string) => string
}

export interface ExistingSpellRef {
  readonly id: string
  readonly cmd: string
}

export type SpellDraftValidation =
  | { readonly ok: true; readonly spell: SpellDraft; readonly bodyLen: number }
  | { readonly ok: false; readonly field: SpellFieldKey; readonly message: string }

declare const __WORK_COMPOSER__: { readonly spells: SpellLimits }

const SVG_NS = 'http://www.w3.org/2000/svg'
const CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/
const BODY_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\uFFFC]/
const SLUG_RE = /^[a-z][a-z0-9-]+$/

export const getSpellLimits = (): SpellLimits => __WORK_COMPOSER__.spells
export const normalizeCategory = (value: unknown): SpellCategory => (isSpellCategory(value) ? value : 'spark')
export const normalizeCmdInput = (value: unknown): string => String(value ?? '').trim().replace(/^\/+/, '')

// Real prompts from app/desktop/work/algorithms/composer.ts; preserve menu summaries, no fake uses.
export function getBuiltinSpells(): BuiltinSpellSpec[] {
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

export function expandSpellForPreview(spell: PreviewSpellLike | null | undefined, appendix = ''): string {
  const extra = typeof appendix === 'string' ? appendix : ''
  return spell?.builtin && typeof spell.expand === 'function'
    ? spell.expand(extra)
    : guardSpellBody(expandSpell(spell, extra))
}

interface NormalizedCandidate {
  readonly cmd: string
  readonly hint: string
  readonly body: string
  readonly category: unknown
}

function classifyError(
  s: NormalizedCandidate,
  limits: SpellLimits,
): readonly [SpellFieldKey, string | null, Record<string, string | number>?] {
  if (!s.cmd) return ['cmd', 'cmdRequired']
  if (s.cmd.includes('/') || s.cmd.length > limits.maxNameChars || !SLUG_RE.test(s.cmd)) {
    return ['cmd', 'cmdFormat', { max: limits.maxNameChars }]
  }
  if (isReservedSpellCommand(s.cmd)) return ['cmd', 'cmdReserved', { cmd: s.cmd }]
  if (!isWellFormedString(s.hint) || CTRL_RE.test(s.hint)) return ['hint', 'hintInvalid']
  if (!s.hint) return ['hint', 'hintRequired']
  const hintLen = countSpellChars(s.hint)
  if (hintLen > limits.maxHintChars) return ['hint', 'hintTooLong', { max: limits.maxHintChars, count: hintLen }]
  if (!isWellFormedString(s.body) || BODY_CTRL_RE.test(s.body)) return ['body', 'bodyInvalid']
  if (!s.body) return ['body', 'bodyRequired']
  const bodyLen = countSpellChars(s.body)
  if (bodyLen > limits.maxChars) {
    return ['body', 'bodyTooLong', { count: bodyLen, max: limits.maxChars, over: bodyLen - limits.maxChars }]
  }
  if (!isSpellCategory(s.category)) return ['category', 'categoryInvalid']
  return ['body', null]
}

export function validateSpellDraft(
  spell: { readonly cmd?: unknown; readonly hint?: unknown; readonly body?: unknown; readonly category?: unknown } | null | undefined,
  limits: SpellLimits = getSpellLimits(),
  existing: readonly ExistingSpellRef[] = [],
  ignoreId: string | null = null,
): SpellDraftValidation {
  const cmd = normalizeCmdInput(spell?.cmd)
  const hint = String(spell?.hint ?? '').trim()
  const body = String(spell?.body ?? '').trim()
  const category = spell?.category
  const normalized: NormalizedCandidate = { cmd, hint, body, category }
  const reason = validateSpell(normalized, limits)
  if (reason) {
    const [field, key, vars] = classifyError(normalized, limits)
    const message = currentLocale() === 'zh-CN' || !key ? reason : t('spellbook.validate.' + key, vars)
    return { ok: false, field, message }
  }
  if (!isSpellCategory(category)) {
    const message = currentLocale() === 'zh-CN' ? '请选择有效的敕令分类。' : t('spellbook.validate.categoryInvalid')
    return { ok: false, field: 'category', message }
  }
  if (existing.some(item => item.cmd === cmd && item.id !== ignoreId)) {
    return { ok: false, field: 'cmd', message: t('spellbook.validate.cmdDuplicate', { cmd }) }
  }
  return { ok: true, spell: { cmd, hint, body, category }, bodyLen: countSpellChars(body) }
}

type SvgAttrs = Readonly<Record<string, string | number>>
type SvgNodeSpec = readonly [string, SvgAttrs]
type IconSpec = readonly [number, string, readonly SvgNodeSpec[]]

// Compact SVG specs with template caching: each icon/sigil is built once and cloned.
const S = (d: string, extra?: SvgAttrs): SvgNodeSpec => [
  'path',
  { d, stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', ...extra },
]
const C = (cx: number, cy: number, r: number, extra?: SvgAttrs): SvgNodeSpec => ['circle', { cx, cy, r, ...extra }]
const ST: SvgAttrs = { stroke: 'currentColor', 'stroke-width': '1.6' }

const SIGILS: Readonly<Record<SpellSigilName, readonly SvgNodeSpec[]>> = {
  poteto: [S('M10 2l2.1 4.9 5.3.5-4 3.5 1.2 5.2L10 13.3 5.4 16.1l1.2-5.2-4-3.5 5.3-.5L10 2z', { fill: 'currentColor', 'fill-opacity': '0.16' }), C(10, 10, 1.4, { fill: 'currentColor' })],
  bloodlust: [S('M11.6 2L4.8 10.6h4.5L8.4 18l6.8-8.6h-4.5L11.6 2z', { fill: 'currentColor', 'fill-opacity': '0.18' })],
  debug: [C(9.2, 9.2, 4.8, ST), S('M13 13l3.8 3.8M9.2 6.8v4.8M6.8 9.2h4.8')],
  refactor: [S('M3.5 14.5L13 5M10.5 3.8l5.7 5.7M4 6.2h4.2M6.1 4.1v4.2'), C(5.2, 14.8, 2, { fill: 'currentColor', 'fill-opacity': '0.22', stroke: 'currentColor', 'stroke-width': '1.4' })],
  guard: [S('M10 2.5l6.2 2.4v4.9c0 3.7-2.6 6.7-6.2 7.7-3.6-1-6.2-4-6.2-7.7V4.9L10 2.5z', { fill: 'currentColor', 'fill-opacity': '0.12' }), S('M7.3 10.1l1.9 1.9 3.6-3.8')],
  ship: [S('M3.2 10.4L16.5 4l-4.2 12.8-2.9-4.5-6.2-1.9z', { fill: 'currentColor', 'fill-opacity': '0.14' }), S('M9.4 12.3L16.5 4', { 'stroke-width': '1.5' })],
  spark: [S('M10 2.4l1.7 5.1 5.1 1.7-5.1 1.7L10 16l-1.7-5.1-5.1-1.7 5.1-1.7L10 2.4z', { fill: 'currentColor', 'fill-opacity': '0.15' }), C(15.5, 15.2, 1.3, { fill: 'currentColor' })],
}

const ICONS: Readonly<Record<SpellIconName, IconSpec>> = {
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

const svgCache = new Map<string, SVGSVGElement>()

function createSvg(w: number, h: number, vb: string, nodes: readonly SvgNodeSpec[], className?: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('width', String(w))
  svg.setAttribute('height', String(h))
  svg.setAttribute('viewBox', vb)
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.setAttribute('class', className)
  for (const [tag, attrs] of nodes) {
    const node = document.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
    svg.append(node)
  }
  return svg
}

function cachedSvg(key: string, build: () => SVGSVGElement): SVGSVGElement {
  if (typeof SVGSVGElement === 'undefined') return build()
  let tpl = svgCache.get(key)
  if (!tpl) {
    tpl = build()
    svgCache.set(key, tpl)
  }
  const clone = tpl.cloneNode(true)
  return clone instanceof SVGSVGElement ? clone : build()
}

const resolveSigilKey = (name: string): SpellSigilName =>
  Object.hasOwn(SIGILS, name) ? (name as SpellSigilName) : 'spark'

export const makeSigil = (name: string): SVGSVGElement => {
  const key = resolveSigilKey(name)
  return cachedSvg('s:' + key, () => createSvg(18, 18, '0 0 20 20', SIGILS[key]))
}

export const makeIcon = (name: string, cls?: string): SVGSVGElement | null => {
  if (!Object.hasOwn(ICONS, name)) return null
  const spec = ICONS[name as SpellIconName]
  return cachedSvg('i:' + name + ':' + (cls || ''), () => createSvg(spec[0], spec[0], spec[1], spec[2], cls))
}
