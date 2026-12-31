import type { BrowserSettleOptions } from './browser.ts'
import type { AccessibilityNode, PageHeading } from './jev-policy.ts'

export interface BrowserPageLimits {
  readonly snapshotChars: number
  readonly maxBytes: number
  readonly maxControls: number
  readonly jev?: {
    readonly settleQuietMs?: number
    readonly goalSettleMs?: number
    readonly settlePollMs?: number
  }
}

export interface BrowserPageCommand {
  readonly operation?: string
  readonly action?: string
  readonly localControls?: boolean
  readonly settle?: Partial<BrowserSettleOptions> | boolean
  readonly locator?: string
  readonly selector?: string
  readonly source?: string
  readonly target?: string
  readonly x?: number
  readonly y?: number
  readonly text?: string
  readonly urlIncludes?: string
  readonly deltaX?: number
  readonly deltaY?: number
  readonly clear?: boolean
  readonly paths?: readonly string[]
  readonly clickCount?: number
  readonly button?: string
  readonly values?: readonly string[]
  readonly key?: string
  readonly modifiers?: readonly string[]
}

export interface BrowserPageResult {
  readonly text?: string
  readonly accessibilityTree?: string
  readonly truncated?: boolean
  readonly nodes?: AccessibilityNode[]
  readonly hasModal?: boolean
  readonly headings?: PageHeading[]
  readonly busy?: boolean
  readonly readyState?: string
  readonly pageUrl?: string
  readonly pending?: boolean
  readonly done?: boolean
}

interface PageStyle {
  readonly visibility?: string
  readonly overflowX?: string
  readonly overflowY?: string
  readonly pointerEvents?: string
}

interface PageOption {
  readonly disabled?: boolean
  readonly label?: string
  readonly value?: string
  selected?: boolean
}

interface PageRootNode extends Node {
  readonly host?: PageElement | null
  getElementById?(id: string): { readonly textContent?: string | null } | null
}

interface PageElement extends Element {
  readonly innerText?: string
  readonly labels?: ArrayLike<{ readonly innerText?: string }> | null
  readonly alt?: string
  readonly title?: string
  readonly name?: string
  readonly type?: string
  readonly autocomplete?: string
  readonly disabled?: boolean
  readonly checked?: boolean
  readonly readOnly?: boolean
  readonly multiple?: boolean
  readonly isContentEditable?: boolean
  readonly protocol?: string
  readonly username?: string
  readonly password?: string
  readonly href?: string
  value?: string
  readonly options?: ArrayLike<PageOption>
  readonly form?: { requestSubmit(): void } | null
  readonly tabIndex?: number
  readonly selectionStart?: number | null
  readonly selectionEnd?: number | null
  readonly contentDocument?: Document | null
  readonly style?: PageStyle
  readonly offsetWidth?: number
  readonly offsetHeight?: number
  focus?(): void
  click?(): void
  setSelectionRange?(start: number, end: number): void
}

interface IsolatedGlobal {
  readonly document: Document
  fishReferences?: { refs: Map<string, PageElement>; generation: number }
}

interface IsolatedWindow extends Window {
  readonly webkit?: {
    readonly messageHandlers?: {
      readonly agentPointer?: {
        postMessage(payload: { phase: string; x: number; y: number }): Promise<unknown>
      }
    }
  }
}

interface NodeMeta {
  h?: boolean
  r?: number
  l?: PageElement | null
}

// Executed by WebKit / WebView2 in an isolated content world as a single self-contained expression.
// Element identities live only in that world's fishReferences Map, never in page attributes.
export const browserPage = async (
  command: BrowserPageCommand,
  limits: BrowserPageLimits,
  generation: number,
): Promise<BrowserPageResult> => {
  const { operation, action } = command
  const local = Boolean(command.localControls)
  const doc = document
  const host: IsolatedGlobal = globalThis
  const win: IsolatedWindow = window
  const wsCheck = /[\t\n\r\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]| {2,}|^ | $/
  const wsRun = /\s+/g
  const sensitiveAuto = /(?:^|\s)(?:one-time-code|current-password|new-password)(?:\s|$)/i
  const datePattern = /^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?$/i
  const scrollOverflow = /(auto|scroll|overlay)/
  const regionClassHint = /slideover|drawer|sidebar|sider/i
  const hiddenSel = '[aria-hidden=true],[inert],[aria-disabled=true],[hidden]'
  const headingSel = 'h1,h2,h3,h4,h5,h6,[role=heading]'
  const headingStatusSel = headingSel + ',[role=status],[role=alert],[aria-live]'
  const modalSel = 'dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]'
  const drawerSel = '[data-drawer],[data-slideover],[class*="slideover" i],[class*="drawer" i]:not([class*="sidebar" i]):not([class*="navigation-drawer" i])'
  const sidebarSel = 'aside,[role=complementary],[class*="sidebar" i],[class*="sider" i],[class*="navigation-drawer" i],[data-sidebar]'
  const navSel = 'nav,[role=navigation],header,[role=banner]'
  const footerSel = 'footer,[role=contentinfo]'
  const listSel = 'ul,ol,tbody,[role=list],[role=listbox],[role=menu],[role=tree],[role=table],[role=grid]'
  const busySel = '[aria-busy=true],[role=progressbar]:not([aria-valuenow]),[data-loading=true]'
  const regionSels = [modalSel, drawerSel, sidebarSel, navSel, footerSel]
  const regionNames = ['', 'modal', 'drawer', 'sidebar', 'nav', 'footer', 'main']
  const tagRoles: Record<string, string> = { a: 'link', button: 'button', summary: 'button', textarea: 'textbox', select: 'combobox' }
  const inputRoles: Record<string, string> = {
    submit: 'button', button: 'button', checkbox: 'checkbox', radio: 'radio',
    range: 'slider', search: 'searchbox', password: 'password',
  }
  const interactiveTags = new Set(['a', 'button', 'input', 'textarea', 'select', 'summary', 'time', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
  const headingTags = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
  const listTags = new Set(['ul', 'ol', 'tbody'])
  const listRoles = new Set(['list', 'listbox', 'menu', 'tree', 'table', 'grid'])
  const checkableRoles = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'])
  const clickableRoles = new Set(['button', 'tab', 'link', 'menuitem', 'option', 'combobox', 'treeitem'])
  const nonEditableInputs = new Set(['hidden', 'file', 'checkbox', 'radio', 'submit', 'button', 'reset', 'image'])
  const regionTags = new Set(['dialog', 'aside', 'nav', 'header', 'footer'])

  const clean = (value: unknown): string => {
    if (!value) return ''
    const text = typeof value === 'string' ? value : String(value)
    return wsCheck.test(text) ? text.replace(wsRun, ' ').trim() : text
  }
  const utf8Bytes = (text: string): number => {
    let bytes = 0
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i)
      if (c < 0x80) bytes++
      else if (c < 0x800) bytes += 2
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length &&
               text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) {
        bytes += 4
        i++
      } else bytes += 3
    }
    return bytes
  }
  const visible = (el: PageElement | null | undefined): boolean => {
    const view = el?.ownerDocument?.defaultView
    return Boolean(el && el.isConnected && el.getClientRects().length && view && view.getComputedStyle(el).visibility !== 'hidden')
  }
  const label = (el: PageElement, sensitive: boolean): string => {
    const aria = el.getAttribute('aria-label')
    const labelledBy = aria ? '' : el.getAttribute('aria-labelledby')
    let linked = ''
    if (labelledBy) {
      const rootNode: PageRootNode = el.getRootNode()
      linked = labelledBy.split(/\s+/).map(id => rootNode.getElementById?.(id)?.textContent).join(' ')
    }
    const fallback = el.localName === 'input' && (el.type === 'submit' || el.type === 'button')
      ? (sensitive ? '' : el.value)
      : el.innerText
    return clean(aria || linked || el.labels?.[0]?.innerText || el.getAttribute('placeholder') ||
      el.alt || el.title || fallback || el.name).slice(0, 180)
  }
  const roleOf = (el: PageElement, roleAttr: string | null): string => {
    if (roleAttr) return roleAttr
    if (el.localName === 'input') return el.type && Object.hasOwn(inputRoles, el.type) ? inputRoles[el.type] : 'textbox'
    return Object.hasOwn(tagRoles, el.localName) ? tagRoles[el.localName] : el.localName
  }
  const calendarValue = (el: PageElement, knownActive: boolean): string => {
    const tag = el.localName
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return ''
    if ((tag !== 'time' && !el.hasAttribute('datetime')) || (!knownActive && el.closest(hiddenSel))) return ''
    const value = clean(el.getAttribute('datetime') ?? (tag === 'time' ? el.innerText : ''))
    if (!value || value.length > 64 || !datePattern.test(value) || !Number.isFinite(Date.parse(value))) return ''
    const day = value.slice(0, 10)
    return new Date(day).toISOString().startsWith(day) ? value : ''
  }
  const isOverlayPointerNode = (node: Node | null | undefined): boolean => {
    if (!node || node.nodeType !== 1) return false
    const el: { readonly nodeType: number; getAttribute?: (k: string) => string | null; style?: PageStyle } = node
    return el.getAttribute?.('aria-hidden') === 'true' && el.style?.pointerEvents === 'none'
  }
  const collectRoots = (): (Document | ShadowRoot)[] => {
    const roots: (Document | ShadowRoot)[] = [doc]
    for (let r = 0; r < roots.length; r++) {
      const list: ArrayLike<PageElement> = roots[r].querySelectorAll('*')
      for (let i = 0; i < list.length; i++) {
        const el = list[i]
        const child = el.shadowRoot || (el.localName === 'iframe' ? el.contentDocument : null)
        if (child && (!local || (visible(el) && !el.closest(hiddenSel)))) roots.push(child)
      }
    }
    return roots
  }
  let cachedRoots: (Document | ShadowRoot)[] | null = null
  const getRoots = (): (Document | ShadowRoot)[] => (cachedRoots ??= collectRoots())
  const query = (selector: string): PageElement[] => {
    const out: PageElement[] = []
    for (const root of getRoots()) {
      const list: ArrayLike<PageElement> = root.querySelectorAll(selector)
      for (let i = 0; i < list.length; i++) {
        if (visible(list[i]) || (action === 'upload' && list[i].matches('input[type=file]'))) out.push(list[i])
      }
    }
    return out
  }
  const hasActiveBusy = (): boolean => {
    for (const root of collectRoots()) {
      const list: ArrayLike<PageElement> = root.querySelectorAll(busySel)
      for (let i = 0; i < list.length; i++) {
        if (visible(list[i]) && !list[i].closest(hiddenSel)) return true
      }
    }
    return false
  }
  const pageText = (roots: readonly (Document | ShadowRoot)[]): string => {
    let out = ''
    for (let i = 0; i < roots.length; i++) {
      if (i > 0) out += '\n'
      const root: { readonly body?: { readonly innerText?: string } | null; readonly host?: PageElement | null } = roots[i]
      out += root.body?.innerText || root.host?.innerText || ''
    }
    return out
  }
  const waitForSettle = async (settle: Partial<BrowserSettleOptions> | boolean): Promise<void> => {
    const jev = limits?.jev
    const opts = typeof settle === 'object' && settle ? settle : undefined
    const quietMs = Math.max(80, Math.min(1000, Number(opts?.quietMs) || jev?.settleQuietMs || 300))
    const maxMs = Math.max(quietMs, Math.min(5000, Number(opts?.maxMs) || jev?.goalSettleMs || 3000))
    const pollStep = Math.max(30, Math.min(200, Number(jev?.settlePollMs) || 60))
    const start = performance.now()
    let lastMutation = start
    const observeRoot = document.documentElement || document.body
    let observer: MutationObserver | undefined
    if (observeRoot && typeof MutationObserver === 'function') {
      observer = new MutationObserver(records => {
        for (const record of records) {
          if (isOverlayPointerNode(record.target)) continue
          if (record.type === 'childList') {
            const added = record.addedNodes
            const removed = record.removedNodes
            let skip = added.length + removed.length > 0
            for (let i = 0; skip && i < added.length; i++) {
              if (!isOverlayPointerNode(added[i])) skip = false
            }
            for (let i = 0; skip && i < removed.length; i++) {
              if (!isOverlayPointerNode(removed[i])) skip = false
            }
            if (skip) continue
          }
          lastMutation = performance.now()
          break
        }
      })
      observer.observe(observeRoot, { childList: true, subtree: true, attributes: true, characterData: true })
    }
    const resourceCount = (): number => {
      try { return performance.getEntriesByType('resource').length } catch { return 0 }
    }
    let lastResources = resourceCount()
    try {
      while (performance.now() - start < maxMs) {
        await new Promise(resolve => setTimeout(resolve, pollStep))
        const now = performance.now()
        const currentResources = resourceCount()
        if (currentResources !== lastResources) {
          lastResources = currentResources
          lastMutation = now
        }
        if (now - lastMutation >= quietMs && doc.readyState === 'complete' && !hasActiveBusy()) break
      }
    } finally {
      observer?.disconnect()
    }
  }

  // Single unified snapshot extractor shared by the main Agent and local JEV.
  if (operation === 'snapshot') {
    if (command.settle) await waitForSettle(command.settle)
    const refs = new Map<string, PageElement>()
    host.fishReferences = { refs, generation }
    const prefix = crypto.getRandomValues(new Uint32Array(1))[0].toString(36)
    const lines: string[] = []
    const nodes: AccessibilityNode[] = []
    const pageHeadings: PageHeading[] = []
    const listIds = new WeakMap<PageElement, string>()
    const metaCache = new Map<PageElement, NodeMeta>()
    const maxNodeBytes = Math.floor(limits.maxBytes * 0.75)
    let nextListId = 0
    let length = 0
    let nodeBytes = 0
    let controlsTruncated = false
    let controlsDone = false
    let hasModal = false
    let busy = false

    const metaFor = (el: PageElement): NodeMeta => {
      let m = metaCache.get(el)
      if (!m) {
        m = {}
        metaCache.set(el, m)
      }
      return m
    }
    const isHidden = (el: PageElement, stdClosest: unknown): boolean => {
      if (!stdClosest || el.closest !== stdClosest) return Boolean(el.closest(hiddenSel))
      const chain: PageElement[] = []
      let cur: PageElement | null = el
      let result = false
      while (cur) {
        if (cur.closest !== stdClosest) {
          result = Boolean(cur.closest(hiddenSel))
          break
        }
        const m = metaCache.get(cur)
        if (m?.h !== undefined) {
          result = m.h
          break
        }
        const hasAttrs = cur.hasAttributes ? cur.hasAttributes() : true
        if (hasAttrs && (cur.hasAttribute('aria-hidden') || cur.hasAttribute('inert') ||
            cur.hasAttribute('aria-disabled') || cur.hasAttribute('hidden')) && cur.matches(hiddenSel)) {
          result = true
          metaFor(cur).h = true
          break
        }
        chain.push(cur)
        cur = cur.parentElement
      }
      for (let i = 0; i < chain.length; i++) metaFor(chain[i]).h = result
      return result
    }
    const regionRank = (el: PageElement, roleAttr: string | null | undefined, stdClosest: unknown): number => {
      if (!stdClosest || el.closest !== stdClosest) {
        for (let i = 0; i < regionSels.length; i++) if (el.closest(regionSels[i])) return i + 1
        return 6
      }
      const chain: PageElement[] = []
      const selfRanks: number[] = []
      let cur: PageElement | null = el
      let curRole = roleAttr
      let rank = 6
      while (cur) {
        if (cur.closest !== stdClosest) {
          for (let i = 0; i < regionSels.length; i++) {
            if (cur.closest(regionSels[i])) {
              rank = i + 1
              break
            }
          }
          break
        }
        const m = metaCache.get(cur)
        if (m?.r !== undefined) {
          rank = m.r
          break
        }
        const hasAttrs = cur.hasAttributes ? cur.hasAttributes() : true
        const rAttr = curRole === undefined ? (hasAttrs ? cur.getAttribute('role') : null) : curRole
        const cls = hasAttrs ? cur.getAttribute('class') : null
        const hinted = regionTags.has(cur.localName) || rAttr !== null || (hasAttrs && (
          cur.hasAttribute('aria-modal') || cur.hasAttribute('data-drawer') ||
          cur.hasAttribute('data-slideover') || cur.hasAttribute('data-sidebar') ||
          Boolean(cls && regionClassHint.test(cls))
        ))
        let self = 6
        if (hinted) {
          for (let i = 0; i < regionSels.length; i++) {
            if (cur.matches(regionSels[i])) {
              self = i + 1
              break
            }
          }
        }
        chain.push(cur)
        selfRanks.push(self)
        if (self === 1) {
          rank = 1
          break
        }
        cur = cur.parentElement
        curRole = undefined
      }
      for (let i = chain.length - 1; i >= 0; i--) {
        if (selfRanks[i] < rank) rank = selfRanks[i]
        metaFor(chain[i]).r = rank
      }
      return rank
    }
    const resolveList = (el: PageElement, roleAttr: string | null | undefined, stdClosest: unknown): PageElement | null => {
      if (!stdClosest || el.closest !== stdClosest) return el.closest(listSel)
      const chain: PageElement[] = []
      let cur: PageElement | null = el
      let curRole = roleAttr
      let container: PageElement | null = null
      while (cur) {
        if (cur.closest !== stdClosest) {
          container = cur.closest(listSel)
          break
        }
        const m = metaCache.get(cur)
        if (m?.l !== undefined) {
          container = m.l
          break
        }
        const rAttr = curRole === undefined ? ((!cur.hasAttributes || cur.hasAttributes()) ? cur.getAttribute('role') : null) : curRole
        if (listTags.has(cur.localName) || (rAttr !== null && listRoles.has(rAttr))) {
          container = cur
          metaFor(cur).l = cur
          break
        }
        chain.push(cur)
        cur = cur.parentElement
        curRole = undefined
      }
      for (let i = 0; i < chain.length; i++) metaFor(chain[i]).l = container
      return container
    }
    const listKeyOf = (el: PageElement, roleAttr: string | null | undefined, stdClosest: unknown): string => {
      const container = resolveList(el, roleAttr, stdClosest)
      if (!container) return ''
      let key = listIds.get(container)
      if (!key) {
        key = 'L' + nextListId++
        listIds.set(container, key)
      }
      return key
    }

    const roots: (Document | ShadowRoot)[] = [doc]
    for (let r = 0; r < roots.length; r++) {
      const root = roots[r]
      const stdClosest = (root.ownerDocument || doc).defaultView?.Element?.prototype?.closest
      const elements: ArrayLike<PageElement> = root.querySelectorAll('*')
      for (let i = 0; i < elements.length; i++) {
        const el = elements[i]
        const tag = el.localName
        const child = el.shadowRoot || (tag === 'iframe' ? el.contentDocument : null)
        const needModal = local && !hasModal
        const needBusy = local && !busy
        const needHeading = local && pageHeadings.length < 12
        const needControl = !controlsDone
        if (!child && !needModal && !needBusy && !needHeading && !needControl) continue
        let vis: boolean | undefined
        let hid: boolean | undefined
        const isVis = (): boolean => (vis ??= visible(el))
        const isHid = (): boolean => (hid ??= isHidden(el, stdClosest))
        if (child && (!local || (isVis() && !isHid()))) roots.push(child)
        if (!needModal && !needBusy && !needHeading && !needControl) continue

        const hasAttrs = el.hasAttributes ? el.hasAttributes() : true
        const rAttr = hasAttrs ? el.getAttribute('role') : null
        const mightModal = needModal && (tag === 'dialog' || rAttr !== null || (hasAttrs && el.hasAttribute('aria-modal')))
        const mightBusy = needBusy && (rAttr !== null || (hasAttrs && (el.hasAttribute('aria-busy') || el.hasAttribute('data-loading'))))
        const mightHeading = needHeading && (headingTags.has(tag) || rAttr !== null || (hasAttrs && el.hasAttribute('aria-live')))
        const mightControl = needControl && (interactiveTags.has(tag) || rAttr !== null || (hasAttrs && (
          el.hasAttribute('contenteditable') || el.hasAttribute('tabindex') ||
          el.hasAttribute('onclick') || el.hasAttribute('datetime')
        )))
        if ((!mightModal && !mightBusy && !mightHeading && !mightControl) || !isVis()) continue

        if (mightModal && el.matches(modalSel) && !isHid()) hasModal = true
        if (mightBusy && el.matches(busySel) && !isHid()) busy = true
        if (mightHeading && el.matches(headingStatusSel) && !isHid()) {
          const text = clean(el.innerText || el.textContent).slice(0, 120)
          if (text) pageHeadings.push({ region: regionNames[regionRank(el, rAttr, stdClosest)], text })
        }
        if (!mightControl || (local && (el.disabled || el.matches(':disabled') || isHid()))) continue

        const isLink = tag === 'a' && el.matches('a[href]')
        const nonLinkMatch = rAttr !== null || (hasAttrs && (
          el.getAttribute('contenteditable') === 'true' || el.hasAttribute('tabindex') ||
          el.hasAttribute('onclick') || el.hasAttribute('datetime')
        ))
        if (tag === 'a' ? (!isLink && !nonLinkMatch) : (!interactiveTags.has(tag) && !nonLinkMatch)) continue

        const type = el.type || ''
        const isCheckable = (tag === 'input' && (type === 'checkbox' || type === 'radio')) ||
          (rAttr !== null && checkableRoles.has(rAttr))
        const isClickable = isLink || isCheckable || tag === 'button' || tag === 'summary' ||
          (tag === 'input' && (type === 'submit' || type === 'button')) ||
          (rAttr !== null && clickableRoles.has(rAttr))
        const isEditable = !el.readOnly && (Boolean(el.isContentEditable) || tag === 'textarea' ||
          (hasAttrs && el.getAttribute('contenteditable') === 'true') ||
          (tag === 'input' && !nonEditableInputs.has(type)))
        const isSelectable = tag === 'select'
        if (local) {
          if (isLink && (el.hasAttribute('download') || (el.protocol !== 'http:' && el.protocol !== 'https:') ||
              el.username || el.password || (el.href?.length ?? 0) > 2048)) continue
          if (!isClickable && !isEditable && !isSelectable) continue
        }
        if (refs.size >= limits.maxControls) {
          controlsTruncated = true
          controlsDone = true
          continue
        }

        const ref = prefix + '-' + refs.size
        const elRole = roleOf(el, rAttr)
        const sensitiveInput = type === 'password' || type === 'file' ||
          Boolean(el.autocomplete && sensitiveAuto.test(el.autocomplete))
        const name = label(el, sensitiveInput)
        const value = sensitiveInput ? '' : clean(el.value).slice(0, 160)
        const datetime = calendarValue(el, local)
        let line = elRole + ' ' + JSON.stringify(name)
        if (value) line += ' value=' + JSON.stringify(value)
        if (datetime) line += ' datetime=' + JSON.stringify(datetime)
        if (el.disabled) line += ' disabled'
        if (el.checked) line += ' checked'
        if (el.matches(':focus')) line += ' focused'
        if (el.readOnly) line += ' readonly'
        line += ' [ref=' + ref + ']'

        if (!local) {
          if (length + line.length > limits.snapshotChars) {
            controlsTruncated = true
            controlsDone = true
            continue
          }
          length += line.length
          refs.set(ref, el)
          lines.push(line)
          continue
        }
        const item: AccessibilityNode = { ref, role: elRole, name }
        const region = regionNames[regionRank(el, rAttr, stdClosest)]
        if (region !== 'main') item.region = region
        const listKey = listKeyOf(el, rAttr, stdClosest)
        if (listKey) item.listKey = listKey
        if (isLink && el.href) item.href = el.href
        if (isClickable) item.clickable = true
        if (isEditable) item.editable = true
        if (sensitiveInput) item.sensitive = true
        if (isSelectable) {
          item.selectable = true
          if (el.options) {
            const opts: string[] = []
            for (let k = 0; k < el.options.length && opts.length < 20; k++) {
              const opt = el.options[k]
              if (opt.disabled) continue
              const text = clean(opt.label || opt.value)
              if (text) opts.push(text)
            }
            if (opts.length) item.options = opts
          }
        }
        if (isCheckable) {
          item.checkable = true
          item.checked = Boolean(el.checked || el.getAttribute('aria-checked') === 'true')
        }
        if (value && (isEditable || isSelectable)) item.value = value
        const cost = utf8Bytes(JSON.stringify(item)) + 1
        if (nodeBytes + cost > maxNodeBytes) {
          controlsTruncated = true
          continue
        }
        nodeBytes += cost
        refs.set(ref, el)
        nodes.push(item)
        if (length + line.length <= limits.snapshotChars) {
          length += line.length
          lines.push(line)
        } else controlsTruncated = true
      }
    }
    const text = pageText(roots)
    const base: BrowserPageResult = {
      text: text.slice(0, limits.snapshotChars),
      accessibilityTree: lines.join('\n'),
      truncated: text.length > limits.snapshotChars || controlsTruncated,
    }
    return local
      ? { ...base, nodes, hasModal, headings: pageHeadings, busy, readyState: doc.readyState, pageUrl: location.href }
      : base
  }

  const state = host.fishReferences
  const find = (locator: string | undefined): PageElement | null | undefined => {
    if (typeof locator !== 'string' || !locator) return null
    if (locator.startsWith('aria-ref=')) {
      const node = state?.refs.get(locator.slice(9))
      if (generation !== state?.generation || !node || !visible(node)) throw Error('Stale reference. Take a fresh snapshot.')
      return node
    }
    const matches = query(locator.replace(/^css=/, ''))
    if (matches.length > 1 && operation !== 'wait_for') throw Error('Multiple matches. Use an aria-ref from snapshot.')
    return matches[0]
  }
  const locator = command.locator || command.selector
  const pointX = command.x
  const pointY = command.y
  const point = typeof pointX === 'number' && typeof pointY === 'number' && Number.isFinite(pointX) && Number.isFinite(pointY)
  const target = point ? doc.elementFromPoint?.(pointX, pointY) ?? null : find(locator)
  if (operation === 'wait_for') {
    return {
      pending: Boolean((locator && !target) ||
        (command.text && !pageText(getRoots()).includes(command.text)) ||
        (command.urlIncludes && !location.href.includes(command.urlIncludes))),
    }
  }
  if (operation !== 'act') throw Error('Unknown operation')

  // Walk each enclosing iframe's own ownerDocument to avoid looping on nested frames.
  const position = (node: PageElement): { x: number; y: number } => {
    if (point) return { x: pointX, y: pointY }
    const b = node.getBoundingClientRect()
    const view = node.ownerDocument.defaultView
    return {
      x: (Math.max(0, b.left) + Math.min(view ? view.innerWidth : b.right, b.right)) / 2,
      y: (Math.max(0, b.top) + Math.min(view ? view.innerHeight : b.bottom, b.bottom)) / 2,
    }
  }
  const pointer = async (node: PageElement, phase = 'move', at = position(node)): Promise<void> => {
    let { x, y } = at
    for (let frame: PageElement | null | undefined = node.ownerDocument.defaultView?.frameElement; frame; frame = frame.ownerDocument.defaultView?.frameElement) {
      const b = frame.getBoundingClientRect()
      x = b.x + ((frame.clientLeft ?? 0) + x) * b.width / (frame.offsetWidth ?? 0)
      y = b.y + ((frame.clientTop ?? 0) + y) * b.height / (frame.offsetHeight ?? 0)
    }
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw Error('Invalid target position')
    const bridge = win.webkit?.messageHandlers?.agentPointer
    if (!bridge) throw Error('Pointer bridge unavailable')
    await bridge.postMessage({ phase, x, y })
    if (!node.isConnected ||
        (action !== 'scroll' && (node.disabled || node.getAttribute('aria-disabled') === 'true')) ||
        (point && doc.elementFromPoint?.(pointX, pointY) !== node)) {
      throw Error('Target changed. Take a fresh snapshot.')
    }
  }
  if (action === 'scroll') {
    const dx = Number(command.deltaX || 0)
    const dy = Number(command.deltaY || 0)
    const findScrollable = (el: PageElement): PageElement | Window => {
      for (let cur: PageElement | null | undefined = el; cur && cur.nodeType === 1;) {
        const cs = cur.ownerDocument?.defaultView?.getComputedStyle?.(cur)
        const canY = cur.scrollHeight > cur.clientHeight + 1 && scrollOverflow.test(cs?.overflowY || '')
        const canX = cur.scrollWidth > cur.clientWidth + 1 && scrollOverflow.test(cs?.overflowX || '')
        if ((dy !== 0 && canY) || (dx !== 0 && canX) || (dx === 0 && dy === 0 && (canY || canX))) return cur
        const rootNode: PageRootNode | undefined = cur.getRootNode?.()
        cur = cur.parentElement || rootNode?.host
      }
      return el?.ownerDocument?.defaultView || win
    }
    const root = (locator || point) ? (target ? findScrollable(target) : null) : win
    if (!root) return { pending: true }
    if (target) await pointer(target)
    else {
      const vp = doc.defaultView
      await pointer(doc.documentElement, 'move', {
        x: (vp ? vp.innerWidth : innerWidth) / 2,
        y: (vp ? vp.innerHeight : innerHeight) / 2,
      })
    }
    root.scrollBy?.({ left: dx, top: dy, behavior: 'instant' })
    return { done: true }
  }

  const el: PageElement | null | undefined = action === 'drag'
    ? find(command.source)
    : target || (!locator && !point && (action === 'type' || action === 'press') ? doc.activeElement : null)
  if (!el) {
    if (locator || point || command.source) return { pending: true }
    throw Error('A locator, selector or coordinates are required')
  }
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') throw Error('Element is disabled')
  if (!point) el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  const view = el.ownerDocument.defaultView
  if (!view) throw Error('Document view unavailable')
  const emit = (name: string, init: EventInit = {}): boolean => el.dispatchEvent(new view.Event(name, { bubbles: true, ...init }))
  const at = position(el)
  const mouse = (name: string, options: MouseEventInit = {}): boolean => {
    const init: MouseEventInit = { view, bubbles: true, composed: true, cancelable: true, clientX: at.x, clientY: at.y, ...options }
    return el.dispatchEvent(name.startsWith('pointer') ? new view.PointerEvent(name, init) : new view.MouseEvent(name, init))
  }
  const edit = (text: string | undefined, clear?: boolean): void => {
    if (el.readOnly || typeof text !== 'string' || el.type === 'file') throw Error('Expected an editable field and text')
    const proto = el.localName === 'textarea'
      ? view.HTMLTextAreaElement?.prototype
      : el.localName === 'input'
        ? view.HTMLInputElement?.prototype
        : null
    if (!el.isContentEditable && !proto) throw Error('Target is not editable')
    el.focus?.()
    const detail: InputEventInit = { bubbles: true, composed: true, data: text, inputType: 'insertText' }
    if (!el.dispatchEvent(new view.InputEvent('beforeinput', { ...detail, cancelable: true }))) throw Error('Input prevented')
    if (el.isContentEditable) el.textContent = (clear ? '' : el.textContent ?? '') + text
    else if (proto) {
      const desc = Object.getOwnPropertyDescriptor(proto, 'value')
      const setter: ((this: PageElement, value: string) => void) | undefined = desc?.set
      if (typeof setter !== 'function') throw Error('Target is not editable')
      const current = el.value ?? ''
      const start = clear ? 0 : el.selectionStart ?? current.length
      const end = clear ? current.length : el.selectionEnd ?? start
      setter.call(el, current.slice(0, start) + text + current.slice(end))
      if (el.selectionStart != null) el.setSelectionRange?.(start + text.length, start + text.length)
    }
    el.dispatchEvent(new view.InputEvent('input', detail))
    emit('change')
  }

  if (action === 'upload') {
    const paths = command.paths
    if (!el.matches('input[type=file]') || !Array.isArray(paths) || (!el.multiple && paths.length > 1)) {
      throw Error('Expected a compatible file input')
    }
    if (paths.length) {
      if (visible(el)) pointer(el, 'click', at).catch(() => {})
      el.click?.()
    } else {
      el.value = ''
      emit('input')
      emit('change')
    }
  } else if (action === 'click' || action === 'hover') {
    await pointer(el, action === 'click' ? 'click' : 'move', at)
    for (const ev of ['pointerover', 'mouseover', 'pointerenter', 'mouseenter', 'pointermove', 'mousemove']) mouse(ev)
    if (action === 'click') {
      const count = Math.min(3, Math.max(1, Number(command.clickCount) || 1))
      const button = command.button === 'middle' ? 1 : command.button === 'right' ? 2 : 0
      for (let n = 1; n <= count; n++) {
        const info = { detail: n, button }
        mouse('pointerdown', info)
        if (mouse('mousedown', info)) el.focus?.()
        mouse('pointerup', info)
        mouse('mouseup', info)
        mouse(button === 2 ? 'contextmenu' : button === 1 ? 'auxclick' : 'click', info)
        if (n === 2) mouse('dblclick', info)
      }
    }
  } else if (action === 'type') {
    await pointer(el)
    edit(command.text, command.clear)
  } else if (action === 'select') {
    const values: readonly unknown[] | null = Array.isArray(command.values) ? command.values : null
    if (el.localName !== 'select' || !values) throw Error('Expected a select and values')
    const opts = el.options ? Array.from(el.options) : []
    const chosen = values.map(name => opts.find(opt => typeof name === 'string' && (opt.value === name || opt.label === name)))
    if (chosen.some(opt => !opt || opt.disabled) || (!el.multiple && chosen.length !== 1)) throw Error('Option unavailable')
    await pointer(el)
    for (const opt of opts) opt.selected = chosen.includes(opt)
    emit('input')
    emit('change')
  } else if (action === 'press') {
    const { key, modifiers = [] } = command
    if (!key) throw Error('Key required')
    if (locator || point) await pointer(el)
    el.focus?.()
    const keyboard = (name: string): boolean => el.dispatchEvent(new view.KeyboardEvent(name, {
      key, code: key, bubbles: true, cancelable: true, composed: true, altKey: modifiers.includes('Alt'),
      ctrlKey: modifiers.includes('Control'), metaKey: modifiers.includes('Meta'), shiftKey: modifiers.includes('Shift'),
    }))
    if (keyboard('keydown')) {
      if (key === 'Enter' && el.localName === 'input') el.form?.requestSubmit()
      else if (key === 'Enter' && (el.localName === 'textarea' || el.isContentEditable)) edit('\n')
      else if ((key === 'Enter' || key === ' ') && el.matches('button,a,input[type=checkbox]')) el.click?.()
      else if (key === 'Tab') {
        const items = query('a[href],button,input,select,textarea,[tabindex]').filter(item => (item.tabIndex ?? -1) >= 0 && !item.disabled)
        if (items.length) items[(items.indexOf(el) + (modifiers.includes('Shift') ? -1 : 1) + items.length) % items.length]?.focus?.()
      } else if (key.length === 1 && !modifiers.length) edit(key)
    }
    keyboard('keyup')
  } else if (action === 'drag') {
    const dest = find(command.target)
    if (!dest) return { pending: true }
    const dataTransfer = new view.DataTransfer()
    const drag = (node: PageElement, type: string): boolean => node.dispatchEvent(new view.DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }))
    await pointer(el, 'move', at)
    drag(el, 'dragstart')
    try {
      dest.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
      await pointer(dest)
      drag(dest, 'dragenter')
      drag(dest, 'dragover')
      drag(dest, 'drop')
    } finally {
      drag(el, 'dragend')
    }
  } else throw Error('Unknown browser action')
  return { done: true }
}
