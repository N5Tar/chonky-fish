import { stripVTControlCharacters } from 'node:util'
import { localImagePath } from './image-path.ts'

export interface StepContentLimits {
  readonly maxPathChars: number
  readonly maxAppIdentifierChars: number
  readonly maxStepSummaryChars: number
  readonly maxStepChars: number
}

export interface StepContentInput {
  readonly kind?: string | null
  readonly title?: string | null
  readonly summary?: string | null
  readonly detail?: string | null
  readonly exitCode?: number | null
  readonly durationMs?: number | null
  readonly viewedImagePath?: unknown
  readonly appId?: unknown
}

export interface StepContentResult {
  readonly appId?: string
  readonly viewedImagePath?: string
  readonly title: string
  readonly summary: string
  readonly detail: string
  readonly exitCode: number | null
  readonly durationMs: number | null
}

const CRLF_RE = /\r\n?/g
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu
const URL_AUTH_RE = /(https?:\/\/)[^\s/@]+@/gi
const AUTH_SCHEME_RE = /(\b(?:bearer|basic)\s+)[\w.+/=-]+/gi
const CREDENTIAL_FIELD_RE = /((?:\b|_)(?:api[_-]?key|(?:access[_-]?|refresh[_-]?|auth[_-]?)?token|password|secret)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s&,;]+)/gi
const TOKEN_RE = /\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{20,})/g
const APP_ID_RE = /^[A-Za-z0-9._-]+$/u
const WHITESPACE_RE = /\s+/g

// Tool output is for display only. Keep terminal controls out of SQLite and
// mask common credential formats before projection, including command lines.
function display(value: string): string {
  if (!value) return ''
  return stripVTControlCharacters(value)
    .replace(CRLF_RE, '\n')
    .replace(CONTROL_RE, '')
    .replace(URL_AUTH_RE, '$1•••@')
    .replace(AUTH_SCHEME_RE, '$1•••')
    .replace(CREDENTIAL_FIELD_RE, '$1•••')
    .replace(TOKEN_RE, '•••')
    .toWellFormed()
}

// Caller guarantees text is already well-formed (from display), so only cut edges can orphan a surrogate.
function fixHead(head: string): string {
  const len = head.length
  return len > 0 && (head.charCodeAt(len - 1) & 0xfc00) === 0xd800 ? head.slice(0, len - 1) + '\uFFFD' : head
}

function fixTail(tail: string): string {
  return tail.length > 0 && (tail.charCodeAt(0) & 0xfc00) === 0xdc00 ? '\uFFFD' + tail.slice(1) : tail
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const omission = '\n… 已省略部分输出 …\n'
  const start = Math.floor((max - omission.length) / 2)
  const tailStart = start + omission.length - max
  if (start < 0 || tailStart >= 0) {
    return (text.slice(0, start) + omission + text.slice(tailStart)).toWellFormed()
  }
  return fixHead(text.slice(0, start)) + omission + fixTail(text.slice(tailStart))
}

// Only a typed CLI path may identify a read outside the checkout. Never
// turn prose, a redacted string, a remote URL or a tool's raw output into one.
export function viewedImagePath(
  value: unknown,
  limits: Pick<StepContentLimits, 'maxPathChars'>,
): string | undefined {
  const path = localImagePath(value)
  if (path && path.length <= limits.maxPathChars && !path.includes('•••') && display(path) === path) return path
}

export function appIdentifier(
  value: unknown,
  limits: Pick<StepContentLimits, 'maxAppIdentifierChars'>,
): string | undefined {
  const id = typeof value === 'string' && value.trim()
  if (id && id.length <= limits.maxAppIdentifierChars && APP_ID_RE.test(id)) return id
}

export function stepContent(event: StepContentInput, limits: StepContentLimits): StepContentResult {
  const image = viewedImagePath(event.viewedImagePath, limits)
  const appId = event.kind === 'computer' ? appIdentifier(event.appId, limits) : undefined
  const line = (text: string | null | undefined): string => display(text || '').replace(WHITESPACE_RE, ' ').trim()
  const title = line(event.title) || '工具步骤'
  const summary = event.kind === 'command' ? display(event.summary || '').trim() : line(event.summary)
  const short = (text: string): string => text.length <= limits.maxStepSummaryChars ? text :
    fixHead(text.slice(0, limits.maxStepSummaryChars - 1)) + '…'
  const durationMs = event.durationMs
  return {
    ...(appId && { appId }),
    ...(image && { viewedImagePath: image }),
    title: short(title),
    summary: short(summary),
    detail: clip(display(event.detail || ''), limits.maxStepChars),
    exitCode: typeof event.exitCode === 'number' && Number.isSafeInteger(event.exitCode) ? event.exitCode : null,
    durationMs: typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0 && durationMs <= Number.MAX_SAFE_INTEGER
      ? Math.round(durationMs)
      : null,
  }
}
