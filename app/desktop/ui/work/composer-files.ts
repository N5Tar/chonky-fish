import { fileName, drivePath } from '../../work/algorithms/composer.ts'
import type { DraftFile } from '../../work/composer-types.ts'
import { pastedTextFile } from './algorithms/composer-paste.ts'
import { shortcutLabel } from './algorithms/shortcut.ts'
import { element } from './elements.ts'

declare const __IMAGE_SCHEME__: string
declare const __WORK_COMPOSER__: {
  readonly maxFiles: number
  readonly maxImportBytes: number
  readonly pasteThresholdBytes: number
  readonly pastedTextFile: string
}

export interface AttachmentsPort {
  postMessage(message: { readonly action: 'pick' } | { readonly action: 'import'; readonly name: string; readonly data: string; readonly dropped: boolean }): Promise<DraftFile[]>
}

interface WorkFilesHandler {
  thumbnail?(href: string): Promise<string>
}

interface ComposerFilesWindow {
  readonly webkit?: {
    readonly messageHandlers?: {
      readonly workFiles?: WorkFilesHandler
    }
  }
  readonly openWorkPreview?: (href: string) => void
  readonly devicePixelRatio?: number
}

export interface IntakeDraftEditor {
  selection(): { readonly start: number; readonly end: number }
}

export interface IntakeOptions {
  readonly box: HTMLElement
  readonly pick: HTMLButtonElement
  readonly notice: (text: string, error?: boolean) => void
  readonly refresh: () => void
  readonly add: (files: readonly DraftFile[]) => boolean | undefined
  readonly current: () => readonly DraftFile[]
  readonly draftEditor: () => IntakeDraftEditor
}

export interface IntakeController {
  reset?(): void
  readonly busy?: boolean
}

interface QueuedFile {
  readonly file: File
  readonly dropped: boolean
}

interface IntakeJob {
  readonly queue: QueuedFile[] | undefined
  readonly errors: string[]
}

const filesWindow = (): ComposerFilesWindow => window

function errorMessage(error: unknown, fallback: string): string {
  if (error !== null && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message) {
    return error.message
  }
  return fallback
}

export function fileHref(path: string): string {
  if (drivePath(path)) return 'file:///' + path.slice(0, 2) + '/' +
    path.slice(3).split(/[\\/]/).map(encodeURIComponent).join('/')
  return 'file://' + path.split('/').map(encodeURIComponent).join('/')
}

export function attachmentStrip(
  strip: HTMLElement,
  files: readonly DraftFile[],
  remove: (file: DraftFile) => void,
): void {
  strip.hidden = !files.length
  strip.replaceChildren(...files.map(file => {
    const name = fileName(file) ?? ''
    const item: HTMLDivElement = element('div', '', 'attached ' + file.kind)
    const link: HTMLButtonElement = element('button', '', 'attachment-link')
    link.title = file.path
    link.setAttribute('aria-label', '查看 ' + name)
    const href = fileHref(file.path)
    const workFiles = filesWindow().webkit?.messageHandlers?.workFiles
    link.disabled = !workFiles
    link.onclick = () => filesWindow().openWorkPreview?.(href)
    const label: HTMLSpanElement = element('span', (file.kind === 'skill' ? '$' : '') + name, 'truncate')
    if (file.kind === 'image' && workFiles) {
      const image: HTMLImageElement = element('img')
      image.alt = name
      const fallback = (): void => { item.classList.remove('image'); image.replaceWith(label) }
      image.onerror = fallback
      const thumbnail = workFiles.thumbnail
      if (thumbnail) thumbnail(href).then(url => { image.src = url }, fallback)
      else image.src = href.replace(/^file:/, __IMAGE_SCHEME__ + ':')
      link.append(image)
    } else {
      item.classList.remove('image')
      const ext = name.includes('.') ? name.split('.').at(-1)?.toUpperCase() : ''
      const type = file.kind === 'folder' ? '目录' : file.kind === 'skill' ? '技能' : ext || '文件'
      link.append(element('small', type, 'truncate'), label)
    }
    const close: HTMLButtonElement = element('button', '×', 'tool-icon')
    close.title = '移除 ' + name
    close.setAttribute('aria-label', close.title)
    close.onclick = () => remove(file)
    item.append(link, close)
    return item
  }))
}

function base64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = reader.onabort = () => reject(new Error('无法读取附件。'))
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      resolve(result.slice(result.indexOf(',') + 1))
    }
    reader.readAsDataURL(file)
  })
}

export function createIntake(
  port: AttachmentsPort | undefined,
  { box, pick, notice, refresh, add, current, draftEditor }: IntakeOptions,
): IntakeController {
  let job: IntakeJob | null = null
  pick.hidden = !port
  if (!port) return {}
  const activePort = port
  async function intake(files?: readonly File[], folded?: string, dropped = false): Promise<void> {
    const { maxFiles, maxImportBytes } = __WORK_COMPOSER__
    if (job) {
      if (!files || !job.queue || folded) return
      if (current().length + job.queue.length + files.length > maxFiles) {
        job.errors.push('每条消息最多添加 ' + maxFiles + ' 个附件。')
        return
      }
      job.queue.push(...files.map(file => ({ file, dropped })))
      return
    }
    if (pick.disabled) return
    const token: IntakeJob = { queue: files?.map(file => ({ file, dropped })), errors: [] }
    job = token
    refresh()
    notice('正在添加附件…')
    try {
      let selected: DraftFile[] = []
      if (!files) selected = await activePort.postMessage({ action: 'pick' })
      else {
        if (files.length + current().length > maxFiles) throw new Error('每条消息最多添加 ' + maxFiles + ' 个附件。')
        // More drops can arrive while the native bridge saves the current file.
        for (const { file, dropped: isDropped } of token.queue ?? []) {
          if (job !== token) return
          try {
            if (file.size > maxImportBytes) throw new Error('文件太大，请使用回形针选择本机文件。')
            const data = await base64(file)
            if (job !== token) return
            const imported = await activePort.postMessage({ action: 'import', name: file.name, data, dropped: isDropped })
            selected.push(...(Array.isArray(imported) ? imported : [imported]))
          } catch (error) {
            token.errors.push(file.name + '：' + errorMessage(error, '无法读取附件。'))
          }
        }
      }
      if (job !== token) return
      notice('')
      if (selected.length && !add(selected)) return
      if (token.errors.length) notice(token.errors.join('；'), true)
      else if (selected.length && folded) notice('长文本已附为 ' + folded + '。按 ' + shortcutLabel('⌘⇧V') + ' 可粘贴为正文。')
    } catch (error) {
      if (job === token) notice(errorMessage(error, '无法读取附件。'), true)
    } finally {
      if (job === token) { job = null; refresh() }
    }
  }
  pick.onclick = () => { void intake() }
  const editor = box.querySelector('textarea')
  if (!editor) throw new Error('composer textarea missing')
  let inline = false
  editor.addEventListener('keydown', event => {
    inline = event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey &&
      (event.code === 'KeyV' || event.key.toLowerCase() === 'v')
  })
  editor.addEventListener('keyup', () => { inline = false })
  editor.addEventListener('blur', () => { inline = false })
  box.addEventListener('paste', event => {
    const data = event.clipboardData
    if (!data || inline) return
    if (pick.disabled && !(job?.queue && data.files?.length)) {
      if (data.files?.length) event.preventDefault()
      return
    }
    if (data.files?.length) {
      event.preventDefault()
      void intake([...data.files])
      return
    }
    const text = data.getData('text/plain')
    const { start, end } = draftEditor().selection()
    const available = editor.maxLength - editor.value.length + end - start
    const names = current().map(file => fileName(file) ?? '')
    const name = pastedTextFile(text, names, available, __WORK_COMPOSER__)
    if (!name) return
    event.preventDefault()
    void intake([new File([text], name, { type: 'text/plain' })], name)
  }, true)
  for (const name of ['dragenter', 'dragover', 'dragleave', 'drop'] as const) {
    box.addEventListener(name, event => {
      const dragEvent = event as DragEvent
      const data = dragEvent.dataTransfer
      if (!data?.types.includes('Files')) return
      event.preventDefault()
      if (name === 'dragleave' && dragEvent.relatedTarget instanceof Node && box.contains(dragEvent.relatedTarget)) return
      box.classList.toggle('dragging', name === 'dragover' || name === 'dragenter')
      if (name === 'drop') {
        if ([...data.items].some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
          return notice('请使用回形针选择文件夹。', true)
        }
        void intake([...data.files], undefined, event.isTrusted)
      }
    })
  }
  return { reset() { job = null; box.classList.remove('dragging') }, get busy() { return !!job } }
}
