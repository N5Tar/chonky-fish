export interface SourceLocation {
  readonly selected: number | null
  readonly page: number
}

export interface SourcePageRead {
  readonly first: number
  readonly lines: string[]
}

export interface SourcePages {
  readonly count: number
  readonly pages: number
  locate(line: number | null | undefined): SourceLocation
  read(page: number): SourcePageRead
}

export interface DelimitedTableLimits {
  readonly tableCells: number
  readonly tableRows: number
}

export interface DelimitedTable {
  readonly rows: string[][]
  readonly truncated: boolean
}

// Limit DOM size even for files consisting mostly of newline characters.
export function sourcePages(text: string, rows: number): SourcePages {
  const starts = [0]
  let count = 1
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    if (i + 1 === text.length) break
    if (count++ % rows === 0) starts.push(i + 1)
  }
  return {
    count,
    pages: starts.length,
    locate(line) {
      const selected = Number.isSafeInteger(line) && line !== null && line !== undefined && line > 0
        ? Math.min(line, count)
        : null
      return { selected, page: selected ? Math.ceil(selected / rows) : 1 }
    },
    read(page) {
      const part = text.slice(starts[page - 1], starts[page])
      const trimmed = part.endsWith('\n') ? part.slice(0, -1) : part
      return { first: (page - 1) * rows + 1, lines: trimmed.split('\n') }
    },
  }
}

// Parse delimited values as text only. Preserve escaped quotes, embedded
// newlines and empty cells. Malformed input can still be viewed as source.
export function delimitedRows(
  text: string,
  delimiter: string,
  { tableCells, tableRows }: DelimitedTableLimits,
): DelimitedTable | null {
  const rows: string[][] = []
  const length = text.length
  const hasDelim = delimiter.length === 1
  let line: string[] = []
  let value = ''
  let quoted = false
  let closed = false
  let cells = 0
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  let nextDelim = hasDelim ? text.indexOf(delimiter, i) : -1
  let nextNl = text.indexOf('\n', i)
  while (i <= length) {
    if (quoted) {
      const q = text.indexOf('"', i)
      if (q === -1) return null
      if (q > i) value += text.slice(i, q)
      if (text.charCodeAt(q + 1) === 34) {
        value += '"'
        i = q + 2
      } else {
        quoted = false
        closed = true
        i = q + 1
      }
      if (hasDelim && nextDelim !== -1 && nextDelim < i) nextDelim = text.indexOf(delimiter, i)
      if (nextNl !== -1 && nextNl < i) nextNl = text.indexOf('\n', i)
      continue
    }
    if (i < length) {
      const stop = nextDelim === -1 ? (nextNl === -1 ? length : nextNl)
        : (nextNl === -1 || nextDelim < nextNl ? nextDelim : nextNl)
      if (stop > i) {
        if (closed) return null
        if (!value && text.charCodeAt(i) === 34) {
          quoted = true
          i++
          continue
        }
        value += text.slice(i, stop)
        i = stop
      }
    }
    const atEnd = i === length
    if (atEnd && !line.length && !value && !closed) break
    if (++cells > tableCells || rows.length === tableRows) {
      return rows.length ? { rows, truncated: true } : null
    }
    line.push(value)
    if (!atEnd && i === nextDelim) {
      nextDelim = text.indexOf(delimiter, i + 1)
      if (nextNl === i) nextNl = text.indexOf('\n', i + 1)
    } else {
      rows.push(line)
      line = []
      if (!atEnd) nextNl = text.indexOf('\n', i + 1)
    }
    value = ''
    closed = false
    i++
  }
  return rows.length ? { rows, truncated: false } : null
}

export function childHref(path: string, name: string): string {
  const url = new URL('file:///')
  const base = path.endsWith('/') ? path.slice(0, -1) : path
  url.pathname = base.replaceAll('%', '%25') + '/' + encodeURIComponent(name)
  return url.href
}
