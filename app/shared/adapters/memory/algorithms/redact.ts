const marker = '[REDACTED_SECRET]'
const credentialNames = String.raw`api(?:[_-]|[ \t]+)?key|password|passwd|passcode|otp`
// SMS codes often touch the label or use brackets. Avoid matching short
// counts in ordinary descriptions such as “验证码（6位）” or “密码8位以上”.
const compactValue = String.raw`(?:\s*["'“‘【\[（(「『]\s*)?(?:[0-9０-９]{4}|[a-z._@!#-]+[0-9０-９]{2})`
const credentialValue = new RegExp(
  String.raw`(?:密码|验证码|私钥|助记词|密钥|\b(?:${credentialNames})\b)(?:["']?\s*(?:是|为|[:：=]|\bis\b)\s*\S|\s+["'“‘]?[a-z._@!#-]*[0-9０-９]|${compactValue})`,
  'iu',
)

// Every redaction pattern below requires at least one of these tokens (same /i folding rules).
const redactCandidate = /[:=]|--|PRIVATE KEY|\b(?:bearer|basic|sk-|gh[pousr]_|github_pat_|xox[baprs]-|aiza|akia|asia|eyj)/i

export const safeEpisodeText = (text: unknown): text is string =>
  typeof text === 'string' && !credentialValue.test(text) && text === redactSecrets(text)

const explicitSecretCore = String.raw`${credentialNames}|access[_-]?key|private[_-]?key|secret[_-]?key|client[_-]?secret|(?:access|refresh|auth|bearer|id|session|csrf)[_-]?token|secret|authorization|(?:set[_-])?cookie`
const explicitSecretName = new RegExp(String.raw`(?:^|[_-])(?:${explicitSecretCore})$`, 'i')
const secretName = String.raw`(?:[\w.-]*[_-])?(?:${explicitSecretCore}|token)`
const privateKey = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g
const controlHeader = /\b(set-cookie|cookie|authorization)["']?[ \t]*:[ \t]*/gi
const standaloneAuthorization = /\b((?:Bearer|Basic)[ \t]+)([a-z0-9._~+\/=-]{8,})/gi
const cookiePair = String.raw`[A-Za-z0-9_][A-Za-z0-9_.-]*[ \t]*=[ \t]*(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^;,\s]+)`
const inlineCookiePairs = new RegExp(
  String.raw`(\b(?:set-cookie|cookie)["']?[ \t]*:[ \t]*)${cookiePair}(?:[ \t]*;[ \t]*${cookiePair})*`,
  'gi',
)
const assignment = new RegExp(
  String.raw`\b(${secretName})(["']?[ \t]*[:=][ \t]*)(?:(")((?:\\[\s\S]|[^"\\])*)"|(')((?:\\[\s\S]|[^'\\])*)'|"((?:\\.|[^"\\\r\n])*)|'((?:\\.|[^'\\\r\n])*)|(\[REDACTED_SECRET\]|[^\s,;}\]"']+))`,
  'gi',
)
const cliOption = new RegExp(
  String.raw`(--${secretName})([ \t]*=[ \t]*|[ \t]+)`,
  'gi',
)
const knownToken = /\b(?:sk-(?:ant-|proj-)?[a-z0-9_-]{16,}|(?:gh[pousr]_|github_pat_)[a-z0-9_]{16,}|xox[baprs]-[a-z0-9-]{12,}|AIza[a-z0-9_-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+)\b/gi
const urlAuth = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi

function quoteStateBefore(text: string, start: number, end: number): string {
  let quote = ''
  for (let index = start; index < end; index++) {
    const character = text[index]
    if (character === '\\') { index++; continue }
    if (quote) { if (character === quote) quote = '' }
    else if (character === '"' || character === "'") quote = character
  }
  return quote
}

function closingQuote(text: string, start: number, quote: string, limit: number): number {
  for (let index = start; index < limit; index++) {
    if (text[index] === '\\') { index++; continue }
    if (text[index] === quote) return index
  }
  return -1
}

function controlHeaderContext(text: string, lineStart: number, headerStart: number): boolean {
  const prefix = text.slice(lineStart, headerStart)
  if (!prefix.trim() || prefix === '+' || prefix === '-') return true
  const structuredPrefix = prefix.trim()
  if (structuredPrefix.startsWith('{') && /[{,][ \t]*["']?$/.test(structuredPrefix)) return true
  return /(?:^|\s)(?:-H|--header|-b|--cookie)(?:[ \t]*=[ \t]*|[ \t]*)["']?$/i.test(prefix)
}

function shellArgumentEnd(text: string, start: number): number {
  let quote = '', escaped = false
  const lf = text.indexOf('\n', start)
  const cr = text.indexOf('\r', start)
  const lineEnd = Math.min(lf < 0 ? text.length : lf, cr < 0 ? text.length : cr)
  for (let index = start; index < lineEnd; index++) {
    const character = text[index]
    if (quote === "'") { if (character === "'") quote = ''; continue }
    if (escaped) { escaped = false; continue }
    if (character === '\\') { escaped = true; continue }
    if (quote) { if (character === quote) quote = ''; continue }
    if (character === '"' || character === "'") { quote = character; continue }
    if (/\s/.test(character)) return index
  }
  return lineEnd
}

function redactCliArguments(text: string): string {
  let output = '', copiedThrough = 0
  cliOption.lastIndex = 0
  for (let match = cliOption.exec(text); match; match = cliOption.exec(text)) {
    const valueStart = cliOption.lastIndex
    if (valueStart >= text.length || text[valueStart] === '\n' ||
        (!match[2].includes('=') && text.startsWith('--', valueStart))) continue
    const first = text[valueStart]
    let valueEnd: number | undefined, replacement = marker
    if (first === '"' || first === "'") {
      const closing = closingQuote(text, valueStart + 1, first, text.length)
      if (closing >= 0 && (closing + 1 === text.length || /\s/.test(text[closing + 1]))) {
        valueEnd = closing + 1
        replacement = first + marker + first
      }
    }
    if (valueEnd === undefined) {
      valueEnd = shellArgumentEnd(text, valueStart)
      if (valueEnd <= valueStart) continue
    }
    output += text.slice(copiedThrough, valueStart) + replacement
    copiedThrough = valueEnd
    cliOption.lastIndex = valueEnd
  }
  return copiedThrough ? output + text.slice(copiedThrough) : text
}

function redactControlHeaders(text: string): string {
  let output = '', copiedThrough = 0
  controlHeader.lastIndex = 0
  for (let match = controlHeader.exec(text); match; match = controlHeader.exec(text)) {
    const valueStart = controlHeader.lastIndex
    const lineStart = text.lastIndexOf('\n', match.index - 1) + 1
    const lineEndIndex = text.indexOf('\n', valueStart)
    const lineEnd = lineEndIndex < 0 ? text.length : lineEndIndex
    if (!controlHeaderContext(text, lineStart, match.index)) continue
    const state = quoteStateBefore(text, lineStart, match.index)
    const keyText = text.slice(match.index, match.index + match[0].indexOf(':')).trimEnd()
    const outerQuote = state && keyText.at(-1) === state ? '' : state
    const openingValueQuote = !outerQuote && (text[valueStart] === '"' || text[valueStart] === "'") ? text[valueStart] : ''

    let replaceStart = valueStart, end = lineEnd, hasClosingQuote = false
    if (outerQuote) {
      const closing = closingQuote(text, valueStart, outerQuote, lineEnd)
      if (closing >= 0) { end = closing; hasClosingQuote = true }
    } else if (openingValueQuote) {
      replaceStart++
      const closing = closingQuote(text, replaceStart, openingValueQuote, lineEnd)
      if (closing >= 0) { end = closing; hasClosingQuote = true }
    }
    output += text.slice(copiedThrough, outerQuote ? valueStart : replaceStart) + marker
    copiedThrough = end
    controlHeader.lastIndex = hasClosingQuote ? end + 1 : end
  }
  return copiedThrough ? output + text.slice(copiedThrough) : text
}

export function redactSecrets(text: string): string {
  if (!redactCandidate.test(text)) return text
  let clean = text.replace(privateKey, marker)
  clean = redactControlHeaders(clean)
  clean = clean.replace(inlineCookiePairs, (_, label: string) => label + marker)
  clean = redactCliArguments(clean)
  clean = clean.replace(standaloneAuthorization, (_, label: string) => label + marker)
  clean = clean.replace(assignment, (whole: string, key: string, sep: string, dq: string | undefined, dqVal: string | undefined, sq: string | undefined, sqVal: string | undefined, openDq: string | undefined, openSq: string | undefined, bareVal: string | undefined) => {
    const value = dqVal ?? sqVal ?? openDq ?? openSq ?? bareVal
    if (value === marker) return whole
    // Avoid redacting numeric counts like `token: 4096` or `prompt_token: 128`.
    if (!explicitSecretName.test(key) && value !== undefined && /^\d+$/.test(value)) return whole
    if (dq) return key + sep + '"' + marker + '"'
    if (sq) return key + sep + "'" + marker + "'"
    if (openDq !== undefined) return key + sep + '"' + marker
    if (openSq !== undefined) return key + sep + "'" + marker
    return key + sep + marker
  })
  return clean
    .replace(knownToken, marker)
    .replace(urlAuth, (_, scheme: string) => scheme + marker + '@')
}
