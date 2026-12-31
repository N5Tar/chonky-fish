// SidebarThreadRow / ThreadRenameInput, T3 Code (MIT, see T3-LICENSE.txt).
import { t } from '../i18n.ts'
import { threadContextMenuSpec } from './algorithms/worktree-session.ts'
import type { WorkspaceController } from './workspace.ts'

interface RenameEditState {
  readonly field: HTMLInputElement
  readonly threadId: string
  readonly original: string
}

export interface ThreadRenameController {
  position(): void
  readonly threadId: string | undefined
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'

function threadMenuBridge(): { postMessage(body: Record<string, unknown>): Promise<unknown> } | null {
  const webkit: unknown = Reflect.get(window, 'webkit')
  const handlers = isRecord(webkit) ? webkit.messageHandlers : undefined
  const bridge = isRecord(handlers) ? handlers.workThreadMenu : undefined
  if (!isRecord(bridge) || typeof bridge.postMessage !== 'function') return null
  const post = bridge.postMessage
  return {
    postMessage: body => Promise.resolve(post.call(bridge, body)),
  }
}

export function threadRename(
  list: HTMLElement,
  workspace: WorkspaceController,
  newSession?: (target: string | { readonly fromThreadId: string; readonly expectedWorktreePath: string }) => void,
): ThreadRenameController {
  let editing: RenameEditState | null = null
  let lastClick: string | undefined

  const buttonFor = (id: string): HTMLButtonElement | undefined => {
    for (const el of list.querySelectorAll('.thread')) {
      if (el instanceof HTMLButtonElement && el.dataset.threadId === id) return el
    }
    return undefined
  }

  function finish(commit: boolean): void {
    if (!editing) return
    const { field, threadId, original } = editing
    editing = null // Removing a focused field can synchronously fire blur.
    const title = field.value.trim()
    field.remove()
    const button = buttonFor(threadId)
    button?.classList.remove('renaming')
    // An automatic title may have arrived during editing. Only explicit edits win.
    if (commit && title !== original) workspace.action('renameThread', { threadId, title })
  }

  // Keep the field outside the rows replaced by streaming snapshots so that
  // the current selection, IME composition and undo stack survive a refresh.
  function position(): void {
    if (!editing) return
    const { threadId, field } = editing
    const button = buttonFor(threadId)
    if (!button || !workspace.view().ready) {
      finish(false)
      return
    }
    const titleNode = button.querySelector('.thread-title')
    if (!titleNode) {
      finish(false)
      return
    }
    button.classList.add('renaming')
    const label = titleNode.getBoundingClientRect()
    const bounds = list.getBoundingClientRect()
    field.style.left = label.left - bounds.left - 4 + 'px'
    field.style.top = label.top - bounds.top + list.scrollTop - 2 + 'px'
    field.style.width = label.width + 8 + 'px'
    field.style.height = label.height + 4 + 'px'
  }
  new ResizeObserver(position).observe(list)

  function start(threadId: string | undefined): void {
    if (!threadId) return
    const view = workspace.view()
    const thread = view.state.threads.find(row => row.id === threadId)
    const button = buttonFor(threadId)
    if (!view.ready || !thread || thread.isDraft || !button || editing?.threadId === threadId) return
    finish(true)
    const field = document.createElement('input')
    field.className = 'thread-rename'
    field.setAttribute('aria-label', '会话标题')
    field.dir = 'auto'
    field.spellcheck = false
    const original = thread.title ?? ''
    field.value = original
    field.onfocus = () => field.select()
    field.onblur = () => finish(true)
    field.onkeydown = event => {
      event.stopPropagation()
      if (event.isComposing || event.keyCode === 229 || (event.key !== 'Escape' && event.key !== 'Enter')) return
      event.preventDefault()
      finish(event.key === 'Enter')
      buttonFor(threadId)?.focus({ preventScroll: true })
    }
    editing = { field, threadId, original }
    button.scrollIntoView({ block: 'nearest' })
    list.append(field)
    position()
    field.focus({ preventScroll: true })
  }

  async function menu(button: HTMLButtonElement, x: number, y: number): Promise<void> {
    const threadId = button.dataset.threadId
    if (!threadId) return
    const bridge = threadMenuBridge()
    if (!bridge) {
      start(threadId)
      return
    }
    const { items, disabled, target } = threadContextMenuSpec(workspace.view(), threadId)
    try {
      const choice = await bridge.postMessage({
        action: 'show',
        x,
        y,
        items,
        disabled,
        labels: {
          rename: t('sidebar.rename'),
          newWorktreeSession: t('sidebar.newThreadInWorktree'),
        },
      })
      if (choice === 'rename') start(threadId)
      else if (choice === 'newWorktreeSession' && newSession && target.ok && !disabled.includes('newWorktreeSession')) {
        finish(true)
        newSession({ fromThreadId: threadId, expectedWorktreePath: target.worktreePath })
      }
    } catch { /* window closed while the native menu was tracking */ }
  }

  const threadButtonFrom = (target: EventTarget | null): HTMLButtonElement | null => {
    if (!(target instanceof Element)) return null
    const button = target.closest('.thread')
    return button instanceof HTMLButtonElement ? button : null
  }

  list.addEventListener('contextmenu', event => {
    const button = threadButtonFrom(event.target)
    if (!button) return
    event.preventDefault()
    void menu(button, event.clientX, event.clientY)
  })
  list.addEventListener('keydown', event => {
    const button = threadButtonFrom(event.target)
    if (!button || event.isComposing || event.keyCode === 229) return
    if (event.key === 'F2') {
      event.preventDefault()
      start(button.dataset.threadId)
    } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      const rect = button.getBoundingClientRect()
      void menu(button, rect.left + rect.width / 2, rect.top + rect.height / 2)
    }
  })
  function doubleClick(event: MouseEvent): void {
    const button = threadButtonFrom(event.target)
    if (!button || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return
    event.preventDefault()
    event.stopPropagation()
    start(button.dataset.threadId)
  }
  list.addEventListener('dblclick', doubleClick)
  // The first click can replace the selected row, suppressing WebKit's dblclick.
  // macOS also increments the click count across different rows.
  list.addEventListener('click', event => {
    const id = threadButtonFrom(event.target)?.dataset.threadId
    if (id && event.detail === 2 && lastClick === id) doubleClick(event)
    lastClick = id
  }, true)
  return { position, get threadId() { return editing?.threadId } }
}
