import { createRequire } from 'node:module'
import type { renderToHtml as RenderToHtml } from '@pierre/words'
import type { decodeHTML as DecodeHtml } from 'entities'

export interface IssueSelection {
  readonly text: string
  readonly start: number
  readonly end: number
  readonly prefix: string
  readonly suffix: string
}

const require = createRequire(import.meta.url)
const decoder = new TextDecoder()
const WHITESPACE_RE = /\s+/g
const BLOCK_TAG_RE = /<\/?(?:br|p|li|tr|td|th|div|blockquote|pre|h[1-6])\b[^>]*>/gi
const TAG_RE = /<[^>]*>/g
const RENDER_OPTIONS = { cjk: true, autolinkBoundaries: true, singleTilde: true, windowsPaths: true }

let deps: { readonly renderToHtml: typeof RenderToHtml; readonly decodeHTML: typeof DecodeHtml } | null = null

const normalize = (value: string): string => value.replace(WHITESPACE_RE, ' ')

// Markdown markers and link destinations are not part of the DOM selection.
// Use the workbench Markdown engine only when a selection needs verification.
// We never substitute a substring of the raw Markdown for the selected text.
export function matchesIssueSelection(source: string, selection: IssueSelection): boolean {
  if (!deps) {
    const { renderToHtml } = require('@pierre/words') as { renderToHtml: typeof RenderToHtml }
    const { decodeHTML } = require('entities') as { decodeHTML: typeof DecodeHtml }
    deps = { renderToHtml, decodeHTML }
  }
  const html = decoder.decode(deps.renderToHtml(source, RENDER_OPTIONS))
  const plain = normalize(deps.decodeHTML(html.replace(BLOCK_TAG_RE, ' ').replace(TAG_RE, ''))).trim()
  // Lists, code blocks and formulas can change the offsets. Require an
  // unambiguous match instead of guessing between repeated passages.
  const needle = normalize(selection.text).trim()
  const first = plain.indexOf(needle)
  if (first < 0) return false
  if (plain.indexOf(needle, first + 1) < 0) return true
  const context = normalize(selection.prefix + selection.text + selection.suffix).trim()
  if (!context) return !plain
  const at = plain.indexOf(context)
  return at >= 0 && plain.indexOf(context, at + 1) < 0
}
