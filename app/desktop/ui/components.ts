/**
 * ChonkyFish Desktop · Custom Apple-style Interactive Components
 *
 * 实现 Apple *Designing Fluid Interfaces* 的 Web 核心机制：
 *   - spring(): 物理弹簧求解器（临界阻尼默认 1.0，手势抛掷可用 0.8），支持中途重定向并继承当前速度；
 *   - project(): 指数衰减动量落点投影；
 *   - rubberband(): 渐进边界阻尼；
 *   - attachSheet(): 1:1 Pointer Events + setPointerCapture 物理抽屉；
 *   - attachSegmented() / attachPopover() / dialog() / toast() / enhanceSelect()。
 */
interface ChonkyFishSpringOptions {
  dampingRatio?: number
  response?: number
  velocity?: number
  onUpdate?: (value: number, velocity: number) => void
  onComplete?: () => void
}

interface ChonkyFishSpringHandle {
  stop(): void
  value(): number
  velocity(): number
}

interface ChonkyFishDialogOptions {
  title?: string
  message?: string
  cancelLabel?: string
  okLabel?: string
  destructive?: boolean
}

interface ChonkyFishDestroyable {
  destroy(): void
}

interface ChonkyFishSegmentedHandle {
  sync(): void
  destroy(): void
}

interface ChonkyFishSheetHandle {
  open(): void
  close(velocity?: number): void
  destroy(): void
}

interface ChonkyFishDropdownHandle {
  open(): void
  close(): void
  sync(): void
  destroy(): void
}

interface ChonkyFishUIApi {
  spring(from: number, to: number, opts?: ChonkyFishSpringOptions): ChonkyFishSpringHandle
  project(velocityPxPerSec: number, decelerationRate?: number): number
  rubberband(overshoot: number, dimension: number, constant?: number): number
  toast(text: unknown, tone?: string): void
  dialog(opts?: ChonkyFishDialogOptions): Promise<boolean>
  attachPopover(detailsEl: HTMLDetailsElement | null): ChonkyFishDestroyable
  attachSegmented(container: HTMLElement | null, onChange?: (value: string | null, button: HTMLElement) => void): ChonkyFishSegmentedHandle
  attachSheet(backdropEl: HTMLElement | null): ChonkyFishSheetHandle | null
  enhanceSelect(selectEl: HTMLSelectElement | null): ChonkyFishDropdownHandle | null
  enhanceAllSelects(root?: ParentNode | null): void
}

interface ChonkyFishHostGlobal {
  ChonkyFishUI?: ChonkyFishUIApi
  matchMedia?: (query: string) => MediaQueryList
  webkit?: { messageHandlers?: { openWork?: { postMessage(message: Record<string, string>): void } } }
  chrome?: { webview?: { postMessage(message: { type: 'work.open' } | { type: 'work.open'; view: string; target: 'sessions' | 'monitor' }): void } }
}

interface Window {
  ChonkyFishUI?: ChonkyFishUIApi
}

(function (global: ChonkyFishHostGlobal) {
  'use strict'

  const noop = (): void => {}
  const popoverBound = new WeakSet<HTMLDetailsElement>()
  const dropdownHandles = new WeakMap<HTMLSelectElement, ChonkyFishDropdownHandle>()
  const NAV_KEYS = new Set(['Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '])
  const INTERACTIVE_SELECTOR = 'button, input, select, textarea, a'
  const CHEVRON_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 6.2 8 3.2 11 6.2M5 9.8 8 12.8 11 9.8"/></svg>'
  const CHECK_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4 6.5 11.7 12.8 4.8"/></svg>'

  function asNode(target: EventTarget | null): Node | null {
    if (target === null || typeof target !== 'object') return null
    if (typeof Node === 'function' && target instanceof Node) return target
    return 'nodeType' in target && typeof target.nodeType === 'number' ? (target as Node) : null
  }

  function isElementNode(node: Node | null): node is HTMLElement {
    return node !== null && node.nodeType === 1 && 'tagName' in node
  }

  function isSelectElement(node: Node | null): node is HTMLSelectElement {
    return isElementNode(node) && node.tagName === 'SELECT'
  }

  function isOptionElement(node: Element): node is HTMLOptionElement {
    return node.tagName === 'OPTION'
  }

  function isOptGroupElement(node: Element): node is HTMLOptGroupElement {
    return node.tagName === 'OPTGROUP'
  }

  function prefersReducedMotion(): boolean {
    return typeof global.matchMedia === 'function' && global.matchMedia('(prefers-reduced-motion: reduce)').matches
  }

  function project(velocityPxPerSec: number, decelerationRate?: number): number {
    const d = decelerationRate || 0.998
    return (velocityPxPerSec / 1000) * d / (1 - d)
  }

  function rubberband(overshoot: number, dimension: number, constant?: number): number {
    const c = constant == null ? 0.55 : constant
    if (!dimension) return 0
    return (overshoot * dimension * c) / (dimension + c * Math.abs(overshoot))
  }

  /** Apple 风格两参数弹簧（dampingRatio, responseSeconds），随时可打断并交接位置与速度。 */
  function spring(from: number, to: number, opts?: ChonkyFishSpringOptions): ChonkyFishSpringHandle {
    const onUpdate = opts?.onUpdate || noop
    const onComplete = opts?.onComplete || noop
    if (prefersReducedMotion()) {
      onUpdate(to, 0)
      onComplete()
      return { stop: noop, value: () => to, velocity: () => 0 }
    }
    const dampingRatio = opts?.dampingRatio == null ? 1.0 : opts.dampingRatio
    const response = Math.max(0.08, opts?.response == null ? 0.35 : opts.response)
    const omega = (2 * Math.PI) / response
    const stiffness = omega * omega
    const damping = 2 * dampingRatio * omega

    let x = from
    let v = opts?.velocity || 0
    let stopped = false
    let rafId = 0
    let last = performance.now()

    function step(now: number): void {
      if (stopped) return
      const dt = Math.min(0.032, Math.max(0.001, (now - last) / 1000))
      last = now
      v += (-stiffness * (x - to) - damping * v) * dt
      x += v * dt
      onUpdate(x, v)
      if (Math.abs(to - x) < 0.35 && Math.abs(v) < 6) {
        x = to
        v = 0
        onUpdate(to, 0)
        stopped = true
        onComplete()
        return
      }
      rafId = requestAnimationFrame(step)
    }
    rafId = requestAnimationFrame(step)
    return {
      stop: () => { stopped = true; cancelAnimationFrame(rafId) },
      value: () => x,
      velocity: () => v,
    }
  }

  let toastEl: HTMLElement | null = null
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  function ensureToast(): HTMLElement {
    if (toastEl && document.body.contains(toastEl)) return toastEl
    const existing = document.getElementById('cf-toast-global')
    if (existing) {
      toastEl = existing
      return existing
    }
    const el = document.createElement('div')
    el.id = 'cf-toast-global'
    el.className = 'cf-toast'
    el.setAttribute('role', 'status')
    el.setAttribute('aria-live', 'polite')
    document.body.appendChild(el)
    toastEl = el
    return el
  }

  function toast(text: unknown, tone?: string): void {
    if (!text) return
    const el = ensureToast()
    el.textContent = String(text)
    if (tone) el.setAttribute('data-tone', tone)
    else el.removeAttribute('data-tone')
    el.classList.add('is-visible')
    if (toastTimer !== null) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      el.classList.remove('is-visible')
    }, 2400)
  }

  function attachPopover(detailsEl: HTMLDetailsElement | null): ChonkyFishDestroyable {
    if (!detailsEl || popoverBound.has(detailsEl)) return { destroy: noop }
    popoverBound.add(detailsEl)
    const onClick = (event: MouseEvent): void => {
      if (detailsEl.open && !detailsEl.contains(asNode(event.target))) detailsEl.open = false
    }
    const onKeydown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && detailsEl.open) detailsEl.open = false
    }
    document.addEventListener('click', onClick)
    document.addEventListener('keydown', onKeydown)
    return {
      destroy: () => {
        document.removeEventListener('click', onClick)
        document.removeEventListener('keydown', onKeydown)
        popoverBound.delete(detailsEl)
      },
    }
  }

  function attachSegmented(
    container: HTMLElement | null,
    onChange?: (value: string | null, button: HTMLElement) => void,
  ): ChonkyFishSegmentedHandle {
    if (!container) return { sync: noop, destroy: noop }
    let thumb = container.querySelector<HTMLElement>('.cf-seg-thumb')
    if (!thumb) {
      thumb = document.createElement('span')
      thumb.className = 'cf-seg-thumb'
      thumb.setAttribute('aria-hidden', 'true')
      container.insertBefore(thumb, container.firstChild)
    }
    const buttons = Array.from(container.querySelectorAll<HTMLElement>('.cf-seg-btn'))
    const moveThumb = (): void => {
      const active = container.querySelector<HTMLElement>('.cf-seg-btn.is-active') || buttons[0]
      if (!active || !thumb) return
      thumb.style.width = active.offsetWidth + 'px'
      thumb.style.transform = 'translateX(' + (active.offsetLeft - 3) + 'px)'
    }
    const bindings: [HTMLElement, () => void][] = buttons.map(btn => {
      const handler = (): void => {
        for (const b of buttons) {
          const isMe = b === btn
          b.classList.toggle('is-active', isMe)
          b.setAttribute('aria-selected', isMe ? 'true' : 'false')
        }
        moveThumb()
        if (typeof onChange === 'function') onChange(btn.getAttribute('data-seg-value') || btn.textContent, btn)
      }
      btn.addEventListener('click', handler)
      return [btn, handler]
    })
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(moveThumb) : null
    ro?.observe(container)
    requestAnimationFrame(moveThumb)
    return {
      sync: moveThumb,
      destroy: () => {
        for (const [btn, handler] of bindings) btn.removeEventListener('click', handler)
        ro?.disconnect()
      },
    }
  }

  /** 1:1 指针拖拽物理抽屉 Sheet（支持中途抓起打断、速度投影与边界橡皮筋）。 */
  function attachSheet(backdropEl: HTMLElement | null): ChonkyFishSheetHandle | null {
    if (!backdropEl) return null
    const sheetEl = backdropEl.querySelector<HTMLElement>('.cf-sheet')
    if (!sheetEl) return null
    let y = 600
    let activeSpring: ChonkyFishSpringHandle | null = null
    let dragging = false
    let grabOffset = 0
    let history: { y: number; t: number }[] = []

    const setY = (nextY: number): void => {
      y = nextY
      sheetEl.style.transform = 'translateY(' + nextY.toFixed(2) + 'px)'
    }

    const animateTo = (target: number, velocity: number, underDamped: boolean, onDone?: () => void): void => {
      activeSpring?.stop()
      activeSpring = spring(y, target, {
        velocity,
        dampingRatio: underDamped ? 0.82 : 1.0,
        response: 0.34,
        onUpdate: val => setY(val),
        onComplete: () => { activeSpring = null; onDone?.() },
      })
    }

    const open = (): void => {
      backdropEl.hidden = false
      backdropEl.classList.add('is-open')
      if (y > 400) setY(Math.max(360, sheetEl.offsetHeight || 420))
      animateTo(0, 0, false)
    }

    const close = (velocity?: number): void => {
      backdropEl.classList.remove('is-open')
      const target = Math.max(360, (sheetEl.offsetHeight || 420) + 40)
      animateTo(target, velocity || 0, false, () => { backdropEl.hidden = true })
    }

    const onPointerDown = (event: PointerEvent): void => {
      const target = asNode(event.target)
      if (isElementNode(target) && target.closest?.(INTERACTIVE_SELECTOR)) return
      if (activeSpring) { activeSpring.stop(); activeSpring = null }
      dragging = true
      grabOffset = event.clientY - y
      history = [{ y, t: performance.now() }]
      try { sheetEl.setPointerCapture(event.pointerId) } catch {}
    }

    const onPointerMove = (event: PointerEvent): void => {
      if (!dragging) return
      const rawY = event.clientY - grabOffset
      const dim = sheetEl.offsetHeight || 360
      const nextY = rawY < 0 ? -rubberband(-rawY, dim, 0.35) : rawY
      setY(nextY)
      const now = performance.now()
      history.push({ y: nextY, t: now })
      while (history.length > 6 || (history.length > 2 && now - history[0].t > 120)) history.shift()
    }

    const finishDrag = (): void => {
      if (!dragging) return
      dragging = false
      let velocity = 0
      if (history.length >= 2) {
        const first = history[0]
        const last = history[history.length - 1]
        velocity = ((last.y - first.y) / Math.max(8, last.t - first.t)) * 1000
      }
      const dismissY = Math.max(180, (sheetEl.offsetHeight || 360) * 0.55)
      if (y + project(velocity, 0.996) > dismissY || y > dismissY) close(velocity)
      else animateTo(0, velocity, Math.abs(velocity) > 220)
    }

    const onBackdropClick = (event: MouseEvent): void => { if (event.target === backdropEl) close(0) }
    const onKeydown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && backdropEl.classList.contains('is-open')) close(0)
    }

    sheetEl.addEventListener('pointerdown', onPointerDown)
    sheetEl.addEventListener('pointermove', onPointerMove)
    sheetEl.addEventListener('pointerup', finishDrag)
    sheetEl.addEventListener('pointercancel', finishDrag)
    backdropEl.addEventListener('click', onBackdropClick)
    document.addEventListener('keydown', onKeydown)

    return {
      open,
      close,
      destroy: () => {
        if (activeSpring) { activeSpring.stop(); activeSpring = null }
        sheetEl.removeEventListener('pointerdown', onPointerDown)
        sheetEl.removeEventListener('pointermove', onPointerMove)
        sheetEl.removeEventListener('pointerup', finishDrag)
        sheetEl.removeEventListener('pointercancel', finishDrag)
        backdropEl.removeEventListener('click', onBackdropClick)
        document.removeEventListener('keydown', onKeydown)
      },
    }
  }

  function dialog(opts?: ChonkyFishDialogOptions): Promise<boolean> {
    return new Promise(resolve => {
      const backdrop = document.createElement('div')
      backdrop.className = 'cf-dialog-backdrop'
      backdrop.innerHTML =
        '<div class="cf-dialog-card" role="dialog" aria-modal="true">' +
          '<h3 class="cf-dialog-title"></h3>' +
          '<p class="cf-dialog-body"></p>' +
          '<div class="cf-dialog-actions">' +
            '<button type="button" class="cf-btn is-ghost is-sm" data-cf-cancel></button>' +
            '<button type="button" class="cf-btn is-sm" data-cf-ok></button>' +
          '</div>' +
        '</div>'
      const titleEl = backdrop.querySelector('.cf-dialog-title')
      const bodyEl = backdrop.querySelector('.cf-dialog-body')
      const cancelBtn = backdrop.querySelector<HTMLButtonElement>('[data-cf-cancel]')
      const okBtn = backdrop.querySelector<HTMLButtonElement>('[data-cf-ok]')
      if (titleEl) titleEl.textContent = opts?.title || '确认操作'
      if (bodyEl) bodyEl.textContent = opts?.message || ''
      if (cancelBtn) cancelBtn.textContent = opts?.cancelLabel || '取消'
      if (okBtn) {
        okBtn.textContent = opts?.okLabel || '确定'
        okBtn.classList.add(opts?.destructive ? 'is-danger' : 'is-primary')
      }
      document.body.appendChild(backdrop)
      requestAnimationFrame(() => { backdrop.classList.add('is-open'); okBtn?.focus() })

      const finish = (val: boolean): void => {
        document.removeEventListener('keydown', onKey)
        backdrop.classList.remove('is-open')
        setTimeout(() => { backdrop.remove() }, prefersReducedMotion() ? 0 : 180)
        resolve(val)
      }
      const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') finish(false) }
      cancelBtn?.addEventListener('click', () => finish(false))
      okBtn?.addEventListener('click', () => finish(true))
      backdrop.addEventListener('click', event => { if (event.target === backdrop) finish(false) })
      document.addEventListener('keydown', onKey)
    })
  }

  function patchSelectProperty(selectEl: HTMLSelectElement, prop: 'value' | 'selectedIndex', onSet: () => void): boolean {
    const desc = typeof HTMLSelectElement !== 'undefined'
      ? Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, prop)
      : undefined
    const getter = desc?.get
    const setter = desc?.set
    if (!desc || !getter || !setter || !desc.configurable) return false
    try {
      Object.defineProperty(selectEl, prop, {
        configurable: true,
        get(this: HTMLSelectElement) { return getter.call(this) },
        set(this: HTMLSelectElement, value: string | number) {
          setter.call(this, value)
          onSet()
        },
      })
      return true
    } catch {
      return false
    }
  }

  let activeDropdownClose: ((restoreFocus: boolean) => void) | null = null
  let dropdownIdSeq = 0

  /**
   * Apple macOS Pop-Up Button 渐进增强：保留底层 <select>（表单提交、.value 读写、change 事件完全兼容），
   * 将菜单挂在当前对话框或 body，支持键盘操作。
   */
  function enhanceSelect(selectEl: HTMLSelectElement | null): ChonkyFishDropdownHandle | null {
    if (!selectEl || selectEl.tagName !== 'SELECT') return null
    if (selectEl.hasAttribute('data-cf-native')) return null
    const existing = dropdownHandles.get(selectEl)
    if (existing) return existing
    const parent = selectEl.parentNode
    if (!parent) return null

    const wrap = document.createElement('div')
    wrap.className = 'cf-dropdown'
    if (selectEl.classList.contains('desktop-model-select') || selectEl.getAttribute('data-cf-size') === 'sm') {
      wrap.classList.add('is-compact')
    }
    if (selectEl.style?.maxWidth) wrap.style.maxWidth = selectEl.style.maxWidth
    if (selectEl.style?.width) wrap.style.width = selectEl.style.width

    const trigger = document.createElement('button')
    trigger.type = 'button'
    trigger.className = 'cf-dropdown-trigger'
    trigger.setAttribute('role', 'combobox')
    trigger.setAttribute('aria-haspopup', 'listbox')
    trigger.setAttribute('aria-expanded', 'false')
    const menuId = 'cf-dropdown-menu-' + (++dropdownIdSeq)
    trigger.setAttribute('aria-controls', menuId)
    const ariaLabel = selectEl.getAttribute('aria-label')
    if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel)

    const labelEl = document.createElement('span')
    labelEl.className = 'cf-dropdown-label'
    const chevronEl = document.createElement('span')
    chevronEl.className = 'cf-dropdown-chevron'
    chevronEl.setAttribute('aria-hidden', 'true')
    chevronEl.innerHTML = CHEVRON_SVG
    trigger.appendChild(labelEl)
    trigger.appendChild(chevronEl)

    parent.insertBefore(wrap, selectEl)
    wrap.appendChild(selectEl)
    wrap.appendChild(trigger)
    selectEl.classList.add('cf-select-native')
    selectEl.tabIndex = -1
    selectEl.setAttribute('aria-hidden', 'true')

    let menu: HTMLDivElement | null = null
    let isOpen = false
    let activeIdx = -1
    let menuHost: HTMLElement | null = null
    let optionButtons: HTMLButtonElement[] = []
    let closeTimer: ReturnType<typeof setTimeout> | null = null
    let typeahead = ''
    let typeaheadTimer: ReturnType<typeof setTimeout> | null = null

    const currentOption = (): HTMLOptionElement | null => {
      const opts = selectEl.options
      if (!opts) return null
      const idx = selectEl.selectedIndex
      return (idx >= 0 && opts[idx]) || opts[0] || null
    }

    const syncTrigger = (): void => {
      const opt = currentOption()
      const label = opt ? (opt.textContent || opt.label || '') : ''
      if (labelEl.textContent !== label) labelEl.textContent = label
      trigger.disabled = Boolean(selectEl.disabled)
      wrap.hidden = Boolean(selectEl.hidden)
      if (isOpen && (trigger.disabled || wrap.hidden)) close(false)
    }

    const setActive = (nextIdx: number): void => {
      const prevBtn = optionButtons[activeIdx]
      activeIdx = optionButtons[nextIdx] ? nextIdx : -1
      const nextBtn = optionButtons[activeIdx]
      if (prevBtn && prevBtn !== nextBtn) prevBtn.classList.remove('is-active')
      if (nextBtn) {
        trigger.setAttribute('aria-activedescendant', nextBtn.id)
        nextBtn.classList.add('is-active')
        nextBtn.scrollIntoView?.({ block: 'nearest' })
      } else {
        trigger.removeAttribute('aria-activedescendant')
      }
    }

    const findNextEnabled = (startIdx: number, step: number): number => {
      const len = optionButtons.length
      if (!len) return -1
      let i = startIdx
      for (let n = 0; n < len; n += 1) {
        i = (i + step + len) % len
        if (!optionButtons[i].disabled) return i
      }
      return -1
    }

    const initialIndex = (): number => {
      const index = selectEl.selectedIndex
      return optionButtons[index] && !optionButtons[index].disabled ? index : findNextEnabled(-1, 1)
    }

    const commitOption = (optIndex: number): void => {
      const opt = selectEl.options?.[optIndex]
      if (optIndex < 0 || !opt || opt.disabled) return
      const prev = selectEl.value
      const nextVal = opt.value
      selectEl.selectedIndex = optIndex
      syncTrigger()
      close(true)
      if (prev !== nextVal || String(nextVal).startsWith('__')) {
        selectEl.dispatchEvent(new Event('change', { bubbles: true }))
      }
    }

    const appendSeparator = (target: HTMLDivElement): void => {
      const sep = document.createElement('div')
      sep.className = 'cf-dropdown-sep'
      sep.setAttribute('role', 'separator')
      target.appendChild(sep)
    }

    const buildMenuItems = (): void => {
      if (!menu) return
      const target = menu
      target.innerHTML = ''
      optionButtons = []
      const children = Array.from(selectEl.children || [])
      let flatIndex = 0

      const appendOpt = (optEl: HTMLOptionElement, isFirstInSection: boolean, groupDisabled: boolean): void => {
        const myFlatIndex = flatIndex++
        if (myFlatIndex > 0 && !isFirstInSection && (String(optEl.value).startsWith('__') || optEl.hasAttribute('data-cf-divider'))) {
          appendSeparator(target)
        }
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'cf-dropdown-option'
        btn.id = menuId + '-' + myFlatIndex
        btn.tabIndex = -1
        btn.setAttribute('role', 'option')
        btn.disabled = Boolean(optEl.disabled || groupDisabled)
        const selected = myFlatIndex === selectEl.selectedIndex
        btn.setAttribute('aria-selected', selected ? 'true' : 'false')
        if (selected) btn.classList.add('is-selected')

        const check = document.createElement('span')
        check.className = 'cf-dropdown-check'
        check.setAttribute('aria-hidden', 'true')
        check.innerHTML = CHECK_SVG
        const txt = document.createElement('span')
        txt.className = 'cf-dropdown-option-text'
        txt.textContent = optEl.textContent || optEl.label || ''
        btn.appendChild(check)
        btn.appendChild(txt)

        const btnIdx = optionButtons.length
        btn.addEventListener('mouseenter', () => { if (!btn.disabled) setActive(btnIdx) })
        btn.addEventListener('click', event => {
          event.preventDefault()
          event.stopPropagation()
          commitOption(myFlatIndex)
        })
        optionButtons.push(btn)
        target.appendChild(btn)
      }

      children.forEach((child, idx) => {
        if (isOptGroupElement(child)) {
          if (idx > 0) appendSeparator(target)
          if (child.label) {
            const grp = document.createElement('div')
            grp.className = 'cf-dropdown-group'
            grp.textContent = child.label
            target.appendChild(grp)
          }
          Array.from(child.children || []).forEach((o, i) => {
            if (isOptionElement(o)) appendOpt(o, i === 0, Boolean(child.disabled))
          })
        } else if (isOptionElement(child)) {
          appendOpt(child, false, false)
        }
      })
    }

    const positionMenu = (): void => {
      if (!menu) return
      const rect = trigger.getBoundingClientRect()
      const vw = window.innerWidth || document.documentElement.clientWidth || 1024
      const vh = window.innerHeight || document.documentElement.clientHeight || 768
      const minW = Math.min(Math.max(Math.round(rect.width), 168), vw - 16)
      menu.style.minWidth = minW + 'px'
      const menuW = menu.offsetWidth || minW
      menu.style.left = Math.round(Math.min(Math.max(8, rect.left), Math.max(8, vw - menuW - 8))) + 'px'

      const spaceBelow = vh - rect.bottom - 12
      const spaceAbove = rect.top - 12
      const naturalH = menu.scrollHeight || 180
      const flip = spaceBelow < Math.min(naturalH, 220) && spaceAbove > spaceBelow
      menu.classList.toggle('is-flipped', flip)
      if (flip) {
        const maxHUp = Math.max(120, Math.min(300, spaceAbove))
        menu.style.maxHeight = Math.round(maxHUp) + 'px'
        menu.style.top = Math.round(Math.max(8, rect.top - Math.min(naturalH, maxHUp) - 6)) + 'px'
      } else {
        menu.style.maxHeight = Math.round(Math.max(120, Math.min(300, spaceBelow))) + 'px'
        menu.style.top = Math.round(rect.bottom + 6) + 'px'
      }
    }

    const onDocPointerDown = (event: PointerEvent): void => {
      if (!isOpen) return
      const target = asNode(event.target)
      if (wrap.contains(target) || menu?.contains(target)) return
      close(false)
    }
    const onDocScroll = (event: Event): void => {
      if (!isOpen || menu?.contains(asNode(event.target))) return
      close(false)
    }
    const onWindowResize = (): void => { if (isOpen) close(false) }
    const onHostClose = (): void => { close(false) }

    const onDocKeydown = (event: KeyboardEvent): void => {
      if (!isOpen || event.isComposing) return
      const printable = event.key?.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey
      // Consume menu navigation before the containing dialog or sidebar handles it.
      if (NAV_KEYS.has(event.key) || printable) event.stopPropagation()
      if (event.key === 'Escape') {
        event.preventDefault()
        close(true)
      } else if (event.key === 'Tab') {
        close(false)
      } else if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActive(findNextEnabled(activeIdx < 0 ? -1 : activeIdx, 1))
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActive(findNextEnabled(activeIdx < 0 ? 0 : activeIdx, -1))
      } else if (event.key === 'Home') {
        event.preventDefault()
        setActive(findNextEnabled(-1, 1))
      } else if (event.key === 'End') {
        event.preventDefault()
        setActive(findNextEnabled(0, -1))
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        if (activeIdx >= 0) commitOption(activeIdx)
      } else if (printable) {
        typeahead += event.key.toLowerCase()
        if (typeaheadTimer !== null) clearTimeout(typeaheadTimer)
        typeaheadTimer = setTimeout(() => { typeahead = '' }, 650)
        for (let i = 0; i < optionButtons.length; i += 1) {
          const btn = optionButtons[i]
          if (!btn.disabled && (btn.textContent || '').trim().toLowerCase().startsWith(typeahead)) {
            setActive(i)
            break
          }
        }
      }
    }

    const open = (): void => {
      if (isOpen || selectEl.disabled || selectEl.hidden) return
      if (selectEl.id === 'desktop-model-select') selectEl.dispatchEvent(new Event('cf-dropdown-open'))
      if (activeDropdownClose && activeDropdownClose !== close) activeDropdownClose(false)
      if (closeTimer !== null) clearTimeout(closeTimer)
      if (!menu) {
        menu = document.createElement('div')
        menu.id = menuId
        menu.className = 'cf-dropdown-menu'
        menu.setAttribute('role', 'listbox')
        if (ariaLabel) menu.setAttribute('aria-label', ariaLabel)
      }
      buildMenuItems()
      // A modal makes body siblings inert. Keep the list inside the dialog
      // and promote it above its scroll/blur layers when WebKit supports it.
      menuHost = trigger.closest?.<HTMLElement>('dialog[open]') || document.body
      if (menu.parentNode !== menuHost) menuHost.appendChild(menu)
      menu.inert = false
      if (menuHost !== document.body) {
        menuHost.addEventListener('close', onHostClose)
        if (typeof menu.showPopover === 'function') {
          menu.setAttribute('popover', 'manual')
          if (!menu.matches(':popover-open')) menu.showPopover()
        }
      }
      isOpen = true
      activeDropdownClose = close
      wrap.classList.add('is-open')
      trigger.setAttribute('aria-expanded', 'true')
      positionMenu()
      setActive(initialIndex())
      requestAnimationFrame(() => { if (menu && isOpen) menu.classList.add('is-open') })
      document.addEventListener('pointerdown', onDocPointerDown, true)
      document.addEventListener('scroll', onDocScroll, true)
      window.addEventListener('keydown', onDocKeydown, true)
      window.addEventListener('resize', onWindowResize)
    }

    const close = (restoreFocus: boolean): void => {
      if (!isOpen) return
      isOpen = false
      if (menuHost && menuHost !== document.body) menuHost.removeEventListener('close', onHostClose)
      menuHost = null
      if (activeDropdownClose === close) activeDropdownClose = null
      wrap.classList.remove('is-open')
      trigger.setAttribute('aria-expanded', 'false')
      document.removeEventListener('pointerdown', onDocPointerDown, true)
      document.removeEventListener('scroll', onDocScroll, true)
      window.removeEventListener('keydown', onDocKeydown, true)
      trigger.removeAttribute('aria-activedescendant')
      window.removeEventListener('resize', onWindowResize)
      if (menu) {
        const closingMenu = menu
        closingMenu.inert = true
        closingMenu.classList.remove('is-open')
        if (closeTimer !== null) clearTimeout(closeTimer)
        closeTimer = setTimeout(() => {
          if (!isOpen && closingMenu.parentNode) closingMenu.parentNode.removeChild(closingMenu)
          closingMenu.removeAttribute('popover')
        }, prefersReducedMotion() ? 0 : 170)
      }
      if (restoreFocus && typeof trigger.focus === 'function') trigger.focus()
    }

    const onTriggerClick = (event: MouseEvent): void => {
      event.preventDefault()
      if (isOpen) close(false)
      else open()
    }
    const onTriggerKeydown = (event: KeyboardEvent): void => {
      if (!isOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault()
        open()
      }
    }
    // Labels can still activate their original control by forwarding clicks.
    const onNativeClick = (event: MouseEvent): void => { event.preventDefault(); trigger.click() }
    const onNativeFocus = (): void => { if (typeof trigger.focus === 'function') trigger.focus() }
    const onNativeChange = (): void => { syncTrigger() }

    trigger.addEventListener('click', onTriggerClick)
    trigger.addEventListener('keydown', onTriggerKeydown)
    selectEl.addEventListener('click', onNativeClick)
    selectEl.addEventListener('focus', onNativeFocus)
    selectEl.addEventListener('change', onNativeChange)

    const patchedValue = patchSelectProperty(selectEl, 'value', syncTrigger)
    const patchedSelectedIndex = patchSelectProperty(selectEl, 'selectedIndex', syncTrigger)

    const mo = typeof MutationObserver === 'function'
      ? new MutationObserver(records => {
        syncTrigger()
        // Work snapshots repeatedly set disabled. Only option edits need a
        // rebuild, otherwise keyboard navigation would reset mid-selection.
        if (isOpen && records.some(r => r.target !== selectEl || r.type !== 'attributes')) {
          buildMenuItems()
          positionMenu()
          setActive(initialIndex())
        }
      })
      : null
    mo?.observe(selectEl, { childList: true, subtree: true, attributes: true, characterData: true })

    syncTrigger()

    const handle: ChonkyFishDropdownHandle = {
      open,
      close: () => close(false),
      sync: syncTrigger,
      destroy: () => {
        close(false)
        if (closeTimer !== null) clearTimeout(closeTimer)
        if (typeaheadTimer !== null) clearTimeout(typeaheadTimer)
        mo?.disconnect()
        trigger.removeEventListener('click', onTriggerClick)
        trigger.removeEventListener('keydown', onTriggerKeydown)
        selectEl.removeEventListener('click', onNativeClick)
        selectEl.removeEventListener('focus', onNativeFocus)
        selectEl.removeEventListener('change', onNativeChange)
        if (patchedValue) { try { Reflect.deleteProperty(selectEl, 'value') } catch {} }
        if (patchedSelectedIndex) { try { Reflect.deleteProperty(selectEl, 'selectedIndex') } catch {} }
        if (menu?.parentNode) menu.parentNode.removeChild(menu)
        selectEl.classList.remove('cf-select-native')
        selectEl.removeAttribute('aria-hidden')
        selectEl.tabIndex = 0
        if (wrap.parentNode) {
          wrap.parentNode.insertBefore(selectEl, wrap)
          wrap.parentNode.removeChild(wrap)
        }
        dropdownHandles.delete(selectEl)
      },
    }
    dropdownHandles.set(selectEl, handle)
    return handle
  }

  function enhanceAllSelects(root?: ParentNode | null): void {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document
    scope.querySelectorAll<HTMLSelectElement>('select:not([data-cf-native])').forEach(enhanceSelect)
  }

  let bodySelectObserver: MutationObserver | null = null
  function initAll(): void {
    const work = global.webkit?.messageHandlers?.openWork
    const webview = global.chrome?.webview
    if (typeof webview?.postMessage === 'function') {
      document.querySelectorAll<HTMLElement>('[data-open-work][data-webview2]').forEach(button => {
        button.hidden = false
        button.addEventListener('click', () => {
          const view = button.dataset.openWork
          const target = button.dataset.workTarget === 'monitor' ? 'monitor' : 'sessions'
          if (view) webview.postMessage({ type: 'work.open', view, target })
          else webview.postMessage({ type: 'work.open' })
        })
      })
    }
    if (typeof work?.postMessage === 'function') {
      document.querySelectorAll<HTMLElement>('[data-open-work]').forEach(button => {
        button.hidden = false
        button.addEventListener('click', () => {
          const view = button.dataset.openWork
          const target = button.dataset.workTarget === 'monitor' ? 'monitor' : 'sessions'
          if (view) work.postMessage({ view, target })
          else work.postMessage({})
        })
      })
    }
    document.querySelectorAll<HTMLDetailsElement>('.desktop-notice-wrap, .cf-popover').forEach(attachPopover)
    enhanceAllSelects(document)
    if (!bodySelectObserver && typeof MutationObserver === 'function' && document.body) {
      bodySelectObserver = new MutationObserver(mutations => {
        for (const mutation of mutations) {
          const added = mutation.addedNodes
          for (let j = 0; j < added.length; j += 1) {
            const node = added[j]
            if (isSelectElement(node)) enhanceSelect(node)
            else if (isElementNode(node) && typeof node.querySelectorAll === 'function' && !node.classList.contains('cf-dropdown')) {
              enhanceAllSelects(node)
            }
          }
        }
      })
      bodySelectObserver.observe(document.body, { childList: true, subtree: true })
    }
  }

  // The streaming workbench mounts its own controls. Avoid observing messages
  // and reparenting controls managed by React or rendered in Markdown.
  if (document.body?.dataset?.cfControls !== 'manual') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initAll)
    else initAll()
  }

  global.ChonkyFishUI = {
    spring,
    project,
    rubberband,
    toast,
    dialog,
    attachPopover,
    attachSegmented,
    attachSheet,
    enhanceSelect,
    enhanceAllSelects,
  }
})(typeof window !== 'undefined' ? window : globalThis)
