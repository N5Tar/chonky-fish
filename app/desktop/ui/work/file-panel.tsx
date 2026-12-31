import React, { useMemo, useState, useSyncExternalStore } from 'react'
import { ChevronRight, ExternalLink, Folder, FolderOpen, RotateCw, Search } from 'lucide-react'
import { FileIcon } from './markdown/file-icon.tsx'
import { childHref } from './algorithms/preview-content.ts'
import { mountPreviewContent, type DirectoryEntry, type PreviewViewerHandle } from './preview-content.tsx'
import { Tool, InspectorTools, getMessageHandler, isRecord, message, nameOf } from './inspector-tools.tsx'

export interface FileExplorerState {
  readonly cwd: string
  readonly expanded: Set<string>
}

export interface FileTabLike {
  readonly path: string
  readonly href: string
  readonly line?: number
}

type FilesBridgeRequest =
  | { readonly action: 'read' | 'list'; readonly href: string; readonly page: number }
  | { readonly action: 'chooseFile' }

type DirectoryResult =
  | { readonly error: string }
  | { readonly error?: undefined; readonly entries: readonly DirectoryEntry[]; readonly truncated: boolean }

function postFiles(body: FilesBridgeRequest): Promise<unknown> {
  const handler = getMessageHandler('workFiles')
  return handler ? handler.postMessage(body) : Promise.reject(new Error('文件插件未启用'))
}

const loadFile = (href: string, page = 1, action: 'read' | 'list' = 'read'): Promise<unknown> =>
  postFiles({ action, href, page }).catch(error => ({ error: message(error) }))

function toDirectoryEntry(value: unknown): DirectoryEntry | null {
  if (!isRecord(value) || typeof value.name !== 'string') return null
  return { name: value.name, directory: Boolean(value.directory) }
}

function parseDirectoryResult(value: unknown): DirectoryResult {
  if (!isRecord(value)) return { error: '无法读取目录' }
  if (typeof value.error === 'string' && value.error) return { error: value.error }
  if (!Array.isArray(value.entries)) return { error: '无法读取目录' }
  const entries: DirectoryEntry[] = []
  for (const item of value.entries) {
    const entry = toDirectoryEntry(item)
    if (entry) entries.push(entry)
  }
  return { entries, truncated: Boolean(value.truncated) }
}

function createDirectoryResource(path: string) {
  let data: DirectoryResult | null = null
  let request = 0
  const base = childHref(path, '')
  const href = base.endsWith('/') ? base.slice(0, -1) : base
  return {
    subscribe(onChange: () => void): () => void {
      let current = 0
      if (data === null) {
        current = ++request
        void loadFile(href, 1, 'list').then(raw => {
          if (current !== request) return
          data = parseDirectoryResult(raw)
          onChange()
        })
      }
      return () => {
        if (current !== 0 && current === request) request++
      }
    },
    getSnapshot: (): DirectoryResult | null => data,
  }
}

interface FolderListProps {
  readonly path: string
  readonly open: (href: string, line?: number, preview?: boolean) => void
  readonly expanded: Set<string>
  readonly filter?: string
}

function FolderList({ path, open, expanded, filter = '' }: FolderListProps) {
  const resource = useMemo(() => createDirectoryResource(path), [path])
  const dir = useSyncExternalStore(resource.subscribe, resource.getSnapshot, () => null)
  const [, repaint] = useState(0)
  if (!dir || dir.error !== undefined) return <div className="tree-note" role="status">{dir?.error || '读取中…'}</div>
  const rows = filter ? dir.entries.filter(item => item.name.toLowerCase().includes(filter)) : dir.entries
  return <>
    {!rows.length && <div className="tree-note">{filter ? '没有匹配的文件' : '空文件夹'}</div>}
    {rows.map(({ name, directory }) => {
      const child = path + '/' + name
      const unfolded = Boolean(directory && expanded.has(child))
      function click(): void {
        if (!directory) return open(childHref(path, name), undefined, true)
        if (unfolded) expanded.delete(child)
        else expanded.add(child)
        repaint(n => n + 1)
      }
      return <div key={name} className="file-tree-row">
        <button type="button" title={child} aria-expanded={directory ? unfolded : undefined} onClick={click}>
          {directory ? <><ChevronRight className="tree-arrow" />{unfolded ? <FolderOpen /> : <Folder />}</> :
            <FileIcon path={child} />}
          <span className="truncate">{name}</span>
        </button>
        {unfolded && <div className="tree-children"><FolderList path={child} expanded={expanded} open={open} /></div>}
      </div>
    })}
    {dir.truncated && <div className="tree-note">此目录仅显示部分条目</div>}
  </>
}

export interface FileExplorerProps {
  readonly state: FileExplorerState
  readonly open: (href: string, line?: number, preview?: boolean) => void
}

export function FileExplorer({ state, open }: FileExplorerProps) {
  const [filter, setFilter] = useState('')
  const [revision, refresh] = useState(0)
  const path = state.cwd
  return <>
    <InspectorTools>
      <Folder />
      <strong className="truncate" title={path}>{nameOf(path)}</strong>
      <Tool label="打开本机文件或文件夹" icon={FolderOpen} onClick={async () => {
        const href = await postFiles({ action: 'chooseFile' }).catch(() => '')
        if (typeof href === 'string' && href) open(href)
      }} />
      <Tool label="刷新目录" icon={RotateCw} onClick={() => refresh(n => n + 1)} />
    </InspectorTools>
    <label className="inspector-input tree-filter">
      <Search /><input type="search" placeholder="筛选顶层文件和文件夹" aria-label="筛选顶层文件和文件夹"
        value={filter} onChange={e => setFilter(e.target.value)} />
    </label>
    <div className="file-tree" role="region" aria-label="项目文件列表">
      <FolderList key={revision} path={path} open={open} expanded={state.expanded} filter={filter.trim().toLowerCase()} />
    </div>
  </>
}

export function mountFile(
  node: HTMLElement,
  tab: FileTabLike,
  open: (href: string, line?: number, preview?: boolean) => void,
): PreviewViewerHandle {
  return mountPreviewContent(node, {
    path: tab.path,
    line: tab.line,
    open,
    reveal: tab.href,
    read: page => loadFile(tab.href, page),
  })
}

export interface FileToolsProps {
  readonly active: FileTabLike
  readonly state: { readonly cwd?: string }
  readonly viewer?: PreviewViewerHandle
}

export function FileTools({ active, state, viewer }: FileToolsProps) {
  const relative = state.cwd && active.path.startsWith(state.cwd + '/') ? active.path.slice(state.cwd.length + 1) : active.path
  return <div className="inspector-tools file-tools">
    <FileIcon path={active.path} />
    <strong className="truncate" title={relative}>{nameOf(active.path)}</strong>
    <Tool label="刷新文件" icon={RotateCw} onClick={() => viewer?.refresh()} />
    <Tool label="在访达中显示" icon={ExternalLink} data-external-href={active.href} />
  </div>
}
