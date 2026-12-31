// Adapted from T3 Code's markdown-clipboard.ts (MIT, see ../../T3-LICENSE.txt).
export type TableClipboardFormat = 'markdown' | 'csv' | 'tsv' | 'html' | 'chat'

export interface TableClipboardResult {
  readonly text: string
  readonly html?: string
}

const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const wide = /\p{Emoji_Presentation}|\ufe0f|\p{Regional_Indicator}|\u20e3|[\u1100-\u115f\u2e80-\u3029\u302e-\u3098\u309b-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{16fe3}\u{16ff0}-\u{191d2}\u{1aff0}-\u{1b2fb}\u{20000}-\u{2fffd}\u{30000}-\u{3fffd}]/u
const htmlText = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const spaces = (text: string) => text.replace(/\s+/g, ' ').trim()
const alignment = (cell: HTMLTableCellElement | undefined) => cell?.style.textAlign || cell?.align || ''
const markers = new Map([['left', ':---'], ['right', '---:'], ['center', ':---:']])
const emphasis = new Map([['EM', '*'], ['I', '*'], ['STRONG', '**'], ['B', '**'], ['DEL', '~~'], ['S', '~~']])
const BLOCK_TAGS = /^(P|DIV|LI|PRE|TR)$/

function ticks(text: string, min: number): string {
  let count = min, run = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 96) {
      if (++run >= count) count = run + 1
    } else run = 0
  }
  return '`'.repeat(count)
}

function content(node: Node, markdown = false): string {
  if (node.nodeType === Node.TEXT_NODE) return (node as Text).data
  if (node.nodeType !== Node.ELEMENT_NODE) return ''
  const el = node as Element
  if (el instanceof HTMLElement && el.hidden) return ''
  if (el.hasAttribute('data-markdown-copy')) return el instanceof HTMLElement ? (el.dataset.markdownCopy ?? '') : (el.getAttribute('data-markdown-copy') ?? '')
  const tag = el.tagName
  if (tag === 'BR') return '\n'
  if (tag === 'IMG') return el instanceof HTMLImageElement ? el.alt : ''
  if (el.matches('button,svg,[aria-hidden="true"]')) return ''
  let text = ''
  for (const child of el.childNodes) text += content(child, markdown)
  const mark = markdown ? emphasis.get(tag) : undefined
  if (mark) return mark + text + mark
  if (markdown && tag === 'CODE') {
    const fence = ticks(text, 1)
    return fence + (/^`|`$/.test(text) ? ' ' + text + ' ' : text) + fence
  }
  if (markdown && tag === 'A' && el.hasAttribute('href')) return '[' + text + '](' + el.getAttribute('href') + ')'
  return BLOCK_TAGS.test(tag) ? '\n' + text + '\n' : text
}

// Expand merged cells only within their row group. Covered slots stay empty.
function tableGrid(table: HTMLTableElement, markdown: boolean): string[][] {
  let group: Node | null = null
  let carried: number[] = []
  const rows: string[][] = []
  for (const tr of table.rows) {
    if (tr.parentNode !== group) { group = tr.parentNode; carried = [] }
    const row: string[] = []
    let x = 0
    for (const cell of tr.cells) {
      while (carried[x] > tr.rowIndex) row[x++] = ''
      const text = spaces(content(cell, markdown))
      for (let i = 0; i < cell.colSpan; i++) {
        carried[x] = cell.rowSpan ? tr.rowIndex + cell.rowSpan : Infinity
        row[x++] = i ? '' : text
      }
    }
    while (carried[x] > tr.rowIndex) row[x++] = ''
    if (tr.cells.length) rows.push(row)
  }
  return rows
}

function richTable(table: HTMLTableElement): string {
  // Rebuild from text and physical alignment; never export app handlers, icons or live URLs.
  const html = ['<table dir="' + getComputedStyle(table).direction + '" style="border-collapse:collapse">']
  for (const child of table.children) {
    if (!(child instanceof HTMLTableSectionElement) || !child.matches('thead,tbody,tfoot')) continue
    html.push('<' + child.localName + '>')
    for (const tr of child.rows) {
      const cells = Array.from(tr.cells, cell => {
        const tag = cell.localName
        const align = alignment(cell)
        const span = (cell.colSpan > 1 ? ' colspan="' + cell.colSpan + '"' : '') +
          (cell.rowSpan !== 1 ? ' rowspan="' + cell.rowSpan + '"' : '')
        let style = 'border:1px solid #d0d7de;padding:6px 12px;vertical-align:top;text-align:' +
          (markers.has(align) ? align : 'start')
        if (tag === 'th') style += ';background-color:#f6f8fa;color:#1f2328;font-weight:600'
        return '<' + tag + span + ' style="' + style + '">' + htmlText(content(cell).trim()).replaceAll('\n', '<br>') + '</' + tag + '>'
      })
      html.push('  <tr>' + cells.join('') + '</tr>')
    }
    html.push('</' + child.localName + '>')
  }
  html.push('</table>')
  return html.join('\n')
}

function displayWidth(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code > 0x7e) {
      let n = 0
      for (const { segment } of segments.segment(text)) n += wide.test(segment) ? 2 : 1
      return n
    }
  }
  return text.length
}

function chatTable(rows: string[][], align: string[]): TableClipboardResult {
  const cellWidths = rows.map(row => align.map((_, i) => displayWidth(row[i] || '')))
  const widths = align.map((_, i) => {
    let max = 1
    for (const row of cellWidths) if (row[i] > max) max = row[i]
    return max
  })
  const lines = rows.map((row, r) => widths.map((size, i) => {
    const text = row[i] || ''
    const gap = size - cellWidths[r][i]
    const left = align[i] === 'right' ? gap : align[i] === 'center' ? Math.floor(gap / 2) : 0
    return ' '.repeat(left) + text + ' '.repeat(gap - left)
  }).join('  ').trimEnd())
  lines.splice(1, 0, widths.map(n => '-'.repeat(n)).join('  '))
  const body = lines.join('\n'), fence = ticks(body, 3)
  return { text: [fence, body, fence].join('\n'), html: '<meta charset="utf-8"><pre>' + htmlText(body) + '</pre>' }
}

export function tableClipboard(table: HTMLTableElement, format: TableClipboardFormat): TableClipboardResult {
  if (format === 'html') {
    const text = richTable(table)
    return { text, html: '<meta charset="utf-8">' + text }
  }
  const rows = tableGrid(table, format === 'markdown')
  if (!rows.length) return { text: '' }
  if (format === 'tsv') return { text: rows.map(row => row.join('\t')).join('\n') }
  if (format === 'csv') return { text: rows.map(row => row.map(value =>
    /[",]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value).join(',')).join('\n') }
  const columns = rows.reduce((max, row) => Math.max(max, row.length), 0)
  const align = Array.from(table.rows[0].cells).flatMap(cell => Array<string>(cell.colSpan).fill(alignment(cell)))
  align.length = columns
  const header = Array.from(align, value => value || '')
  if (format === 'chat') return chatTable(rows, header)
  rows.splice(1, 0, header.map(value => markers.get(value) || '---'))
  return { text: rows.map(row => '| ' + header.map((_, i) => (row[i] || '').replaceAll('|', '\\|')).join(' | ') + ' |').join('\n') }
}
