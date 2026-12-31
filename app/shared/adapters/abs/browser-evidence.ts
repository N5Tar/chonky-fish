import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

const LOOPBACK_CDP_URL = /^wss?:\/\/(127\.0\.0\.1|localhost)[:/]/
const HOME_VAR_RE = /^\$HOME(?=\/|$)/

export interface BrowseEvidenceInput {
  readonly command?: unknown
  readonly workdir?: unknown
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12
    || (code >= 128 && /\s/.test(String.fromCharCode(code)))
}

function isOperatorCode(code: number): boolean {
  // \n, \r, ;, &, |, <, >, (, )
  return code === 10 || code === 13 || code === 59 || code === 38 || code === 124
    || code === 60 || code === 62 || code === 40 || code === 41
}

/**
 * Split one shell command into words. Returns null for anything that is not a
 * single plain command: operators, newlines, command substitution, or unclosed quotes.
 */
export function shellWords(command: string): string[] | null {
  const words: string[] = []
  const length = command.length
  let word: string | null = null
  let quote: 39 | 34 | null = null
  let runStart = -1

  const flushRun = (end: number): void => {
    if (runStart >= 0) {
      word = (word ?? '') + command.slice(runStart, end)
      runStart = -1
    }
  }
  const endWord = (end: number): void => {
    flushRun(end)
    if (word !== null) {
      words.push(word)
      word = null
    }
  }

  for (let i = 0; i < length; i++) {
    const code = command.charCodeAt(i)
    if (code === 96 || (code === 36 && command.charCodeAt(i + 1) === 40)) return null
    if (quote === 39) {
      if (code === 39) {
        flushRun(i)
        quote = null
      } else if (runStart < 0) {
        runStart = i
      }
      continue
    }
    if (quote === 34) {
      if (code === 34) {
        flushRun(i)
        quote = null
      } else if (code === 92 && i + 1 < length) {
        flushRun(i)
        word = (word ?? '') + command[++i]
      } else if (runStart < 0) {
        runStart = i
      }
      continue
    }
    if (code === 39 || code === 34) {
      flushRun(i)
      quote = code
      if (word === null) word = ''
      continue
    }
    if (code === 92) {
      if (i + 1 >= length) return null
      flushRun(i)
      word = (word ?? '') + command[++i]
      continue
    }
    if (isOperatorCode(code)) return null
    if (isWhitespaceCode(code)) {
      endWord(i)
      continue
    }
    if (runStart < 0) runStart = i
  }
  if (quote !== null) return null
  endWord(length)
  return words
}

function samePath(raw: string, workdir: unknown, target: string): boolean {
  const expanded = raw === '~' || raw.startsWith('~/')
    ? homedir() + raw.slice(1)
    : raw.replace(HOME_VAR_RE, () => homedir())
  const absolute = isAbsolute(expanded)
    ? resolve(expanded)
    : typeof workdir === 'string' && isAbsolute(workdir)
      ? resolve(workdir, expanded)
      : null
  return absolute === target
}

/**
 * Browsing evidence: exactly `python3 <cdp.py> <loopback ws url> eval "<expr>"` that
 * succeeded with non-empty output. `goto` only prints a title and does not count.
 * The key is independent of a `path` field: bash results carry no meta path.
 */
export function browseEvidenceKey(
  input: BrowseEvidenceInput | null | undefined,
  output: unknown,
  cdpPath: unknown,
): string | null {
  if (typeof cdpPath !== 'string' || !cdpPath) return null
  if (!input || typeof input !== 'object') return null
  const { command, workdir } = input
  if (typeof command !== 'string' || typeof output !== 'string') return null
  const words = shellWords(command)
  if (
    !words
    || words.length !== 5
    || (words[0] !== 'python' && words[0] !== 'python3')
    || words[3] !== 'eval'
    || !words[4].trim()
  ) {
    return null
  }
  if (!samePath(words[1], workdir, cdpPath) || !LOOPBACK_CDP_URL.test(words[2])) return null
  const body = output.trim()
  if (!body || body === 'null' || body === 'undefined' || body.includes('Traceback')) return null
  return createHash('sha256').update('browse' + words[4] + output).digest('hex')
}
