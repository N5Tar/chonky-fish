import type { ChangeEvent, ComponentType } from 'react'
import React, { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowUp,
  Check,
  CloudDownload,
  CloudUpload,
  FileCode,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Square,
  X,
} from 'lucide-react'
import { dismissOnBackdrop } from '../../dialog.ts'
import { Dropdown } from '../dropdown.tsx'
import { fileHref } from '../composer-files.ts'
import { patch } from '../elements.ts'
import type { GitOptionKey } from '../algorithms/details.ts'
import type {
  DetailsInfo,
  DetailsJob,
  DetailsModal,
  DetailsRequestFn,
  DetailsRequestInput,
  DetailsRuntime,
  DetailsScript,
  DetailsScriptIcon,
  GitDiffFile,
  GitInfo,
} from './types.ts'

export type ActionIcon = ComponentType<{ readonly size?: number; readonly className?: string }>

export const actions: Record<GitOptionKey, readonly [string, ActionIcon]> = {
  commit: ['提交', GitCommitHorizontal],
  commitPush: ['提交并推送', CloudUpload],
  commitPushPR: ['提交、推送并创建 PR', GitPullRequest],
  push: ['推送', CloudUpload],
  pushPR: ['推送并创建 PR', GitPullRequest],
  pr: ['创建 PR', GitPullRequest],
  pull: ['拉取', CloudDownload],
  init: ['初始化 Git 仓库', GitBranch],
  publish: ['发布仓库', CloudUpload],
  clean: ['已是最新', Check],
  conflict: ['请先解决冲突', GitBranch],
  diverged: ['分支已分叉', GitBranch],
  detached: ['分离的 HEAD', GitBranch],
}

const SCRIPT_ICON_LABELS: readonly (readonly [DetailsScriptIcon, string])[] = [
  ['play', '运行'],
  ['test', '测试'],
  ['lint', '检查'],
  ['configure', '配置'],
  ['build', '构建'],
  ['debug', '调试'],
]
const SCRIPT_ICON_SET: ReadonlySet<string> = new Set(SCRIPT_ICON_LABELS.map(([k]) => k))
const isScriptIcon = (value: string): value is DetailsScriptIcon => SCRIPT_ICON_SET.has(value)

export const errorMessage = (err: unknown): string => {
  if (err instanceof Error) return err.message
  if (err && typeof err === 'object' && 'message' in err) {
    return typeof err.message === 'string' ? err.message : String(err.message)
  }
  return String(err ?? '')
}

export const isStaleError = (err: unknown): boolean =>
  Boolean(err && typeof err === 'object' && 'stale' in err && err.stale)

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object')

function captureMessageHandlers(): Record<string, unknown> | undefined {
  if (typeof window === 'undefined') return undefined
  const webkit: unknown = Reflect.get(window, 'webkit')
  const handlers = isRecord(webkit) ? webkit.messageHandlers : undefined
  return isRecord(handlers) ? handlers : undefined
}

// Retain WebKit's UserMessageHandlersNamespace wrapper at module load so JSC GC
// cannot collect expando handlers installed via WKUserScript during page startup.
const pinnedHandlers = captureMessageHandlers()

export function workMessageHandler(name: string): unknown {
  const handlers = pinnedHandlers ?? captureMessageHandlers()
  return handlers ? handlers[name] : undefined
}

export function workDetailsPort(): { postMessage(body: Record<string, unknown>): Promise<unknown> } | null {
  const port = workMessageHandler('workDetails')
  if (!isRecord(port) || typeof port.postMessage !== 'function') return null
  const send = port.postMessage
  return {
    postMessage(body) {
      const result: unknown = send.call(port, body)
      return result instanceof Promise ? result : Promise.resolve(result)
    },
  }
}

export function openWorkPreview(url: string): void {
  const fn: unknown = Reflect.get(window, 'openWorkPreview')
  if (typeof fn === 'function') fn(url)
}

export function Counts({ item }: { readonly item: Pick<GitDiffFile, 'added' | 'deleted' | 'binary'> }) {
  if (item.binary) return <small>二进制</small>
  return (
    <span className="dt-counts">
      <b>+{item.added.toLocaleString('en-US')}</b>
      <b>−{item.deleted.toLocaleString('en-US')}</b>
    </span>
  )
}

interface DialogExecuteFn {
  (input: DetailsRequestInput, keep?: boolean): void | Promise<void>
}

export interface DetailsDialogProps {
  readonly modal: DetailsModal
  readonly info: DetailsInfo | null
  readonly execute: DialogExecuteFn
  readonly busy: boolean
  readonly dismiss: () => void
  readonly error: string
  readonly runtime: DetailsRuntime
  readonly request: DetailsRequestFn
}

function Commit({ modal, info, execute, busy, request: read }: {
  readonly modal: Extract<DetailsModal, { readonly type: 'git' }>
  readonly info: DetailsInfo | null
  readonly execute: DialogExecuteFn
  readonly busy: boolean
  readonly request: DetailsRequestFn
}) {
  const { op, git } = modal
  const cwd = info?.cwd ?? ''
  const [writing, write] = useState(false)
  const [generationError, fail] = useState('')
  const latest = useRef('')
  const alive = useRef(true)
  const lifeRef = useCallback((el: HTMLElement | null) => {
    if (!el) return
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const [selected, set] = useState<Set<string>>(() => new Set(git.entries.map(f => f.path)))
  const [message, setMessage] = useState('')
  const [name, rename] = useState(() => cwd.split('/').pop() ?? '')
  const [isPublic, share] = useState(false)
  const [service, choose] = useState('gh')
  const [protocol, connect] = useState('https')
  const [create, toggle] = useState(op === 'commitPushPR' && !!git.primary)
  const [branch, change] = useState('')

  async function suggest() {
    const current = latest.current
    write(true)
    fail('')
    try {
      const { text } = await read({ action: 'suggestCommit', version: git.version, files: [...selected] })
      if (alive.current && latest.current === current && typeof text === 'string') setMessage(text)
    } catch (e) {
      if (alive.current) fail(errorMessage(e))
    } finally {
      if (alive.current) write(false)
    }
  }

  const commit = op.startsWith('commit')
  const push = /push/i.test(op)
  const needsBranch = op === 'commitPushPR' && !!git.primary
  const payload: DetailsRequestInput = {
    action: 'git',
    op,
    version: git.version,
    files: [...selected],
    message,
    service,
    protocol,
    branch: create ? branch.trim() : '',
    name,
    public: isPublic,
  }
  latest.current = JSON.stringify([git.version, message, [...selected]])
  const sending = push && !!git.primary && !create
  return <>
    {git.repo && <p className="dt-caption">{cwd} · {git.branch || 'HEAD'}{git.upstream && ' → ' + git.upstream}</p>}
    {commit && <>
      <label className="dt-check">
        <input type="checkbox" checked={selected.size === git.entries.length}
          onChange={e => set(new Set(e.target.checked ? git.entries.map(f => f.path) : []))} />
        选择全部 · {selected.size} 个文件
      </label>
      <div className="dt-list">
        {git.entries.map(f => (
          <label className="dt-check" key={f.path}>
            <input type="checkbox" checked={selected.has(f.path)} onChange={e => {
              const next = new Set(selected)
              if (e.target.checked) next.add(f.path)
              else next.delete(f.path)
              set(next)
            }} />
            <code>{f.status}</code>
            <span className="truncate" title={f.path}>{f.path}</span>
          </label>
        ))}
      </div>
      {git.entries.length < git.dirty && <small>仅列出前 {git.entries.length} 个文件</small>}
      <button disabled={busy || writing || !selected.size} onClick={suggest}>{writing ? '正在生成…' : '生成提交信息'}</button>
      {generationError && <small role="alert">{generationError}</small>}
      <textarea placeholder="提交信息（可选）" value={message} maxLength={__DETAILS__.maxCommandChars}
        onChange={e => setMessage(e.target.value)} rows={3} />
      <label className="dt-check">
        <input type="checkbox" checked={create} disabled={needsBranch} onChange={e => toggle(e.target.checked)} />
        创建新分支
      </label>
      {create && <input value={branch} onChange={e => change(e.target.value)} placeholder="新分支名称" />}
    </>}
    {op === 'publish' && <>
      <div className="dt-line">
        <Dropdown aria-label="服务商" value={service} onChange={(e: ChangeEvent<HTMLSelectElement>) => choose(e.target.value)}>
          <option value="gh">GitHub</option>
          <option value="glab">GitLab</option>
        </Dropdown>
        <Dropdown aria-label="协议" value={protocol} onChange={(e: ChangeEvent<HTMLSelectElement>) => connect(e.target.value)}>
          <option value="https">HTTPS</option>
          <option value="ssh">SSH</option>
        </Dropdown>
      </div>
      <label>仓库名<input value={name} onChange={e => rename(e.target.value)} /></label>
      <label className="dt-check"><input type="checkbox" checked={isPublic} onChange={e => share(e.target.checked)} />公开仓库</label>
      <small>通过已登录的 {service} 创建远程仓库并推送当前分支。</small>
    </>}
    {op === 'init' && <p>在 {cwd} 初始化 Git 仓库</p>}
    {op === 'pull' && <p>仅允许快进，从 {git.upstream} 拉取 {git.behind} 个提交。</p>}
    {sending && <p className="dt-warn">将直接推送到 {git.remote}/{git.branch}，请确认目标分支。</p>}
    {op.endsWith('PR') || op === 'pr' ? <p>使用本机 {git.forge} 创建合并请求。</p> : null}
    <footer ref={lifeRef}>
      <button className="dt-primary" disabled={busy || writing || (commit && !selected.size) || (create && !branch.trim())}
        onClick={() => execute(payload)}>
        {busy ? '正在执行…' : sending ? '确认' + actions[op][0] : actions[op][0]}
      </button>
    </footer>
  </>
}

function Changes({ modal, info, request, dismiss }: {
  readonly modal: Extract<DetailsModal, { readonly type: 'changes' }>
  readonly info: DetailsInfo | null
  readonly request: DetailsRequestFn
  readonly dismiss: () => void
}) {
  const cwd = info?.cwd ?? ''
  const [git, update] = useState<GitInfo>(modal.git)
  const [file, select] = useState<GitDiffFile | undefined>(modal.git.files[0])
  const [error, fail] = useState('')
  const [loading, wait] = useState(false)
  const patchNode = useRef<HTMLDivElement | null>(null)
  const loadedPatch = useRef<{ readonly git: GitInfo; readonly file: GitDiffFile } | null>(null)
  const compareSeq = useRef(0)
  const patchSeq = useRef(0)
  const alive = useRef(true)
  const latestRef = useRef({ git, file, request, cwd })
  latestRef.current = { git, file, request, cwd }

  const lifeRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return
    alive.current = true
    return () => {
      alive.current = false
      compareSeq.current++
    }
  }, [])

  function loadPatch(el: HTMLDivElement, targetGit: GitInfo, targetFile: GitDiffFile) {
    if (loadedPatch.current?.git === targetGit && loadedPatch.current.file === targetFile) return
    loadedPatch.current = { git: targetGit, file: targetFile }
    const id = ++patchSeq.current
    const { request: read, cwd: currentCwd } = latestRef.current
    el.textContent = '正在读取…'
    read({
      action: 'patch',
      ref: targetGit.compare,
      version: targetGit.version,
      base: targetGit.base,
      path: targetFile.path,
    }).then(result => {
      if (patchNode.current !== el || patchSeq.current !== id) return
      el.replaceChildren(patch(result.text ?? '', currentCwd))
      if (result.truncated) el.append('仅显示部分改动')
    }, err => {
      if (patchNode.current === el && patchSeq.current === id) el.textContent = errorMessage(err)
    })
  }

  const patchHostRef = useCallback((el: HTMLDivElement | null) => {
    if (!el) return
    patchNode.current = el
    const { git: targetGit, file: targetFile } = latestRef.current
    if (targetFile) loadPatch(el, targetGit, targetFile)
    return () => {
      if (patchNode.current === el) {
        patchNode.current = null
        loadedPatch.current = null
      }
      patchSeq.current++
    }
  }, [])

  async function compare(ref: string) {
    const id = ++compareSeq.current
    wait(true)
    try {
      const data = await latestRef.current.request({ action: 'info', ref })
      if (!alive.current || compareSeq.current !== id || !data.git) return
      const nextGit = data.git
      const nextFile = nextGit.files[0]
      latestRef.current = { ...latestRef.current, git: nextGit, file: nextFile }
      update(nextGit)
      select(nextFile)
      fail('')
      if (nextFile && patchNode.current) loadPatch(patchNode.current, nextGit, nextFile)
    } catch (e) {
      if (alive.current && compareSeq.current === id) fail(errorMessage(e))
    } finally {
      if (alive.current && compareSeq.current === id) wait(false)
    }
  }

  function selectFile(next: GitDiffFile) {
    if (next === file) return
    latestRef.current = { ...latestRef.current, file: next }
    select(next)
    if (patchNode.current) loadPatch(patchNode.current, git, next)
  }

  return <>
    <div ref={lifeRef} className="dt-line">
      <Dropdown aria-label="对比基准" value={git.compare} disabled={loading} onChange={(e: ChangeEvent<HTMLSelectElement>) => compare(e.target.value)}>
        <option value="HEAD">工作区 · 对比 HEAD</option>
        {git.refs.map(ref => <option key={ref} value={ref}>对比 {ref}</option>)}
      </Dropdown>
      <span className="truncate">{git.count} 个文件{git.partial ? '（部分统计）' : ''}</span>
      <Counts item={git} />
    </div>
    {error && <div role="alert">{error}</div>}
    <div className="dt-diff">
      <div>
        {git.files.map(f => (
          <button key={f.path} title={f.path} aria-pressed={file === f} onClick={() => selectFile(f)}>
            <span className="truncate">{f.path}</span>
            <Counts item={f} />
          </button>
        ))}
      </div>
      <div>
        {file ? <>
          <button className="dt-line" title="在侧栏中打开文件" disabled={!workMessageHandler('workFiles')}
            onClick={() => { dismiss(); openWorkPreview(fileHref(cwd + '/' + file.path)) }}>
            <FileCode />
            <span className="truncate">{file.path}</span>
            <FolderOpen />
          </button>
          <div ref={patchHostRef} className="dt-patch" onClick={e => {
            if (e.target instanceof Element && e.target.closest('a')) dismiss()
          }} />
        </> : <p>没有改动</p>}
      </div>
    </div>
  </>
}

function Script({ modal, execute, busy }: {
  readonly modal: Extract<DetailsModal, { readonly type: 'script' }>
  readonly execute: DialogExecuteFn
  readonly busy: boolean
}) {
  const [script, update] = useState<DetailsScript>(() => modal.script || { name: '', command: '', icon: 'play', async: true })
  const textProp = (key: 'name' | 'command' | 'shortcut' | 'previewUrl') => ({
    value: script[key] || '',
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      update({ ...script, [key]: e.target.value }),
  })
  const check = (key: 'autoOpenPreview' | 'runOnWorktreeCreate' | 'async' | 'stopOnSettle' | 'runOnSettle', label: string) => (
    <label className="dt-check">
      <input type="checkbox" checked={!!script[key]} onChange={e => update({ ...script, [key]: e.target.checked })} />
      {label}
    </label>
  )
  return <>
    {modal.imports && (
      <label>
        选择要导入的脚本
        <Dropdown aria-label="选择要导入的脚本" value={script.name} onChange={(e: ChangeEvent<HTMLSelectElement>) => {
          const found = modal.imports?.find(s => s.name === e.target.value)
          if (found) update(found)
        }}>
          {modal.imports.map(s => <option key={s.name}>{s.name}</option>)}
        </Dropdown>
      </label>
    )}
    <div className="dt-line">
      <Dropdown aria-label="脚本图标" value={script.icon || 'play'} onChange={(e: ChangeEvent<HTMLSelectElement>) => {
        if (isScriptIcon(e.target.value)) update({ ...script, icon: e.target.value })
      }}>
        {SCRIPT_ICON_LABELS.map(([k, v]) => <option value={k} key={k}>{v}</option>)}
      </Dropdown>
      <input placeholder="脚本名称" maxLength={__DETAILS__.maxLabelChars} {...textProp('name')} />
    </div>
    <label>命令<textarea rows={3} maxLength={__DETAILS__.maxCommandChars} placeholder="输入要执行的命令" {...textProp('command')} /></label>
    <label>快捷键<input placeholder="cmd+shift+r" {...textProp('shortcut')} /></label>
    <label>预览地址<input placeholder="http://localhost:3000" {...textProp('previewUrl')} /></label>
    {script.previewUrl && check('autoOpenPreview', '运行后自动打开预览')}
    {check('runOnWorktreeCreate', '创建工作树时运行')}
    {script.runOnWorktreeCreate && check('async', '在后台运行，无需等待完成')}
    {check('stopOnSettle', '会话收尾时停止')}
    {check('runOnSettle', '工作树会话收尾时运行')}
    <small>命令在当前工作目录中使用本机账号运行。保存前请检查命令和自动执行条件。</small>
    <footer>
      <button className="dt-primary" disabled={busy || !script.name.trim() || !script.command.trim()}
        onClick={() => execute({ action: 'saveScript', script })}>
        保存脚本
      </button>
    </footer>
  </>
}

function Terminal({ job, execute, busy }: {
  readonly job: DetailsJob | undefined
  readonly execute: DialogExecuteFn
  readonly busy: boolean
}) {
  const [line, set] = useState('')
  const log = job?.log
  const scrollRef = useCallback((el: HTMLPreElement | null) => {
    if (el) el.scrollTop = el.scrollHeight
  }, [log])
  if (!job) return <p>正在获取输出…</p>
  const sendLine = () => {
    execute({ action: 'stdin', id: job.id, text: line }, true)
    set('')
  }
  return <>
    <pre className="dt-terminal" ref={scrollRef}>{job.log}</pre>
    {job.finished ? <small>退出码 {job.code}</small> : (
      <div className="dt-line">
        <input value={line} placeholder="发送到脚本的标准输入" onChange={e => set(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) sendLine() }} />
        <button disabled={busy} title="发送" onClick={sendLine}><ArrowUp /></button>
        <button disabled={busy} onClick={() => execute({ action: 'stopJob', id: job.id }, true)}><Square />停止</button>
      </div>
    )}
  </>
}

export function DetailsDialog(props: DetailsDialogProps) {
  const { modal, dismiss, execute, busy, error, runtime } = props
  const ref = useRef<HTMLDialogElement | null>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    dialog.showModal()
    return () => dialog.close()
  }, [])
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    return dismissOnBackdrop(dialog, () => { if (!busy) dismiss() })
  }, [busy, dismiss])
  const title =
    modal.type === 'git' ? actions[modal.op]?.[0]
      : modal.type === 'changes' ? '改动'
        : modal.type === 'script' ? (modal.script?.id ? '编辑项目脚本' : '添加项目脚本')
          : modal.type === 'delete' ? '删除项目脚本'
            : modal.name
  return createPortal(
    <dialog ref={ref} className={'dt-dialog dt-' + modal.type} aria-label={title}
      onCancel={e => { e.preventDefault(); if (!busy) dismiss() }}>
      <header>
        <strong className="truncate">{title}</strong>
        <button disabled={busy} aria-label="关闭" onClick={dismiss}><X /></button>
      </header>
      {modal.type === 'git' && <Commit modal={modal} info={props.info} execute={execute} busy={busy} request={props.request} />}
      {modal.type === 'changes' && <Changes modal={modal} info={props.info} request={props.request} dismiss={dismiss} />}
      {modal.type === 'script' && <Script modal={modal} execute={execute} busy={busy} />}
      {modal.type === 'delete' && <>
        <p>从项目中删除「{modal.script.name}」？</p>
        <footer>
          <button disabled={busy} onClick={() => execute({ action: 'deleteScript', id: modal.script.id })}>删除</button>
        </footer>
      </>}
      {modal.type === 'terminal' && <Terminal job={runtime.jobs.find(j => j.id === modal.id)} execute={execute} busy={busy} />}
      {error && <div role="alert">{error}</div>}
    </dialog>,
    document.body,
  )
}
