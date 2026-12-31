import { destination } from './markdown/algorithms/destination.ts'

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'

function hasWorkFilesHandler(): boolean {
  if (typeof window === 'undefined') return false
  const webkit: unknown = Reflect.get(window, 'webkit')
  const handlers = isRecord(webkit) ? webkit.messageHandlers : undefined
  return isRecord(handlers) && Boolean(handlers.workFiles)
}

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text = '',
  className = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  node.textContent = text
  return node
}

export function workFileLink(path: string, cwd?: string): HTMLAnchorElement | Text {
  if (!hasWorkFilesHandler()) return document.createTextNode(path)
  const rawTarget: unknown = cwd
    ? destination(path.replaceAll('%', '%25').replaceAll('#', '%23').replaceAll('?', '%3F'), cwd)
    : null
  if (!isRecord(rawTarget) || typeof rawTarget.path !== 'string' || !rawTarget.path ||
      typeof rawTarget.href !== 'string' || path === '/dev/null') {
    return document.createTextNode(path)
  }
  const link = element('a', path, 'step-file')
  link.href = rawTarget.href
  link.title = '' // Suppress the enclosing step's native title on the link.
  link.dataset.linkTooltip = rawTarget.path
  if (typeof rawTarget.line === 'number' || typeof rawTarget.line === 'string') {
    if (rawTarget.line) link.dataset.line = String(rawTarget.line)
  }
  return link
}

export function patch(text: string, cwd?: string): HTMLPreElement {
  const pre = element('pre', '', 'patch')
  pre.tabIndex = 0
  // 合并相邻同色行，长文件不为每一行创建节点。
  let kind: 'header' | 'added' | 'removed' | 'context' | undefined
  let lines: string[] = []
  const append = (): void => {
    if (lines.length && kind) {
      const span = element('span', '', kind)
      if (kind !== 'header' || !cwd) span.textContent = lines.join('\n')
      else lines.forEach((line, i) => {
        if (i) span.append('\n')
        const match = /^((?:--- |\+\+\+ )(?:[ab]\/)?)([^\t]+)(.*)$/.exec(line)
        if (match && match[1] !== undefined && match[2] !== undefined && match[3] !== undefined) {
          span.append(match[1], workFileLink(match[2], cwd), match[3])
        } else {
          span.append(line)
        }
      })
      pre.append(span)
    }
    lines = []
  }
  for (const line of text.split('\n')) {
    const next: 'header' | 'added' | 'removed' | 'context' =
      /^(diff --git |index |--- |\+\+\+ |@@)/.test(line) ? 'header'
        : line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : 'context'
    if (kind !== next) append()
    kind = next
    lines.push(line)
  }
  append()
  return pre
}
