export type SegmentPrefix = '' | ' '

const CLOSING_QUOTES = new Set(['”', '’', '」', '』', '"', "'"])

function isInlineSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\u3000' || ch === '\u00a0'
}

export function segmentPrefix(
  original: string,
  start: number,
  hasSegment: boolean,
  text: string,
): SegmentPrefix {
  if (!hasSegment) return ''
  const before = original[start - 1]
  if (before && /^[\x21-\x7e]$/.test(before) && /^[A-Za-z0-9]/.test(text)) return ' '
  return ''
}

export function stripSegmentPrefix(text: string | undefined, prefix: SegmentPrefix | undefined): string | undefined {
  return text && prefix && text.startsWith(prefix) ? text.slice(prefix.length) : text
}

// Break only after Chinese full stops (grouped with contiguous stops and closing quotes)
// when body text follows on the same line. Leave existing line breaks and non-period endings untouched.
export function breakSentences(text: string): string {
  if (!text.includes('。')) return text
  let out = ''
  let last = 0
  let i = 0
  while (i < text.length) {
    if (text[i] !== '。') {
      i++
      continue
    }
    while (i < text.length && text[i] === '。') i++
    while (i < text.length && CLOSING_QUOTES.has(text[i]!)) i++
    const afterMark = i
    while (i < text.length && isInlineSpace(text[i]!)) i++
    if (i < text.length && !/\s/.test(text[i]!)) {
      out += text.slice(last, afterMark) + '\n'
      last = i
    }
  }
  return last === 0 ? text : out + text.slice(last)
}
