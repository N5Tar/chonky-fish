import { t } from '../i18n.js'
import { get } from './timeline.js'

const options = ['full', 'ask']
const labelKey = value => value === 'ask' ? 'composer.ask' : 'composer.full'
const titleKey = value => value === 'ask' ? 'health.permAskTitle' : 'health.permFullTitle'

export function createPermissionPicker(workspace, onOpen) {
  const button = get('agyPermission'), label = get('agyPermissionLabel'), menu = get('permissionMenu')
  const items = [...menu.querySelectorAll('[role="menuitemradio"]')]
  let current = '', value = 'full'

  function place() {
    if (menu.hidden) return
    const rect = button.getBoundingClientRect()
    menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + 'px'
    const above = rect.top - menu.offsetHeight - 7
    menu.style.top = (above >= 8 ? above : Math.min(innerHeight - menu.offsetHeight - 8, rect.bottom + 6)) + 'px'
  }

  function close(focus = false) {
    if (menu.hidden) return
    menu.hidden = true
    button.setAttribute('aria-expanded', 'false')
    if (focus) button.focus({ preventScroll: true })
  }

  function updateItems() {
    for (const item of items) {
      const mode = item.dataset.value === 'ask' ? 'ask' : 'full'
      const selected = mode === value
      item.setAttribute('aria-checked', String(selected))
      item.classList.toggle('is-selected', selected)
      item.title = t(titleKey(mode))
      const text = item.querySelector('.cf-dropdown-option-text')
      if (text) text.textContent = t(labelKey(mode))
    }
  }

  function open(focusIndex) {
    if (button.hidden || button.disabled) return
    onOpen?.()
    updateItems()
    menu.hidden = false
    button.setAttribute('aria-expanded', 'true')
    place()
    const target = focusIndex == null
      ? items.find(item => item.dataset.value === value) || items[0]
      : items[(focusIndex + items.length) % items.length]
    target?.focus({ preventScroll: true })
  }

  function choose(next) {
    if (button.disabled || button.hidden || !options.includes(next)) return
    const changed = next !== value
    close()
    if (changed) workspace.action('setAgyPermission', next)
    get('draft').focus({ preventScroll: true })
  }

  function sync({ ready, busy, thread, running }) {
    const provider = thread?.provider || 'codex'
    const hidden = !thread || provider.split('.')[0] !== 'agy'
    const disabled = !ready || busy || running || thread?.status === 'background'
    value = thread?.agyPermission === 'ask' ? 'ask' : 'full'
    button.hidden = hidden
    button.disabled = disabled
    button.dataset.value = value
    if (hidden || disabled || current !== thread?.id) close()
    current = thread?.id || ''
    const text = t(labelKey(value))
    if (label.textContent !== text) label.textContent = text
    const title = t(titleKey(value))
    button.title = title
    button.setAttribute('aria-label', t('composer.agyPermission') + ' · ' + text)
    if (!menu.hidden) { updateItems(); place() }
    return { ask: !hidden && value === 'ask', title }
  }

  button.addEventListener('click', () => {
    if (!menu.hidden) return close(true)
    open()
  })
  button.addEventListener('keydown', event => {
    if (!menu.hidden || event.metaKey || event.altKey || event.ctrlKey) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      open(event.key === 'ArrowUp' ? items.length - 1 : 0)
    }
  })
  menu.addEventListener('click', event => {
    const item = event.target.closest('[role="menuitemradio"]')
    if (item) choose(item.dataset.value)
  })
  menu.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return
    const { key, target } = event
    if (key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    if (key === 'Tab') { close(); return }
    if (event.metaKey || event.altKey || event.ctrlKey) return
    const i = items.indexOf(target)
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      const delta = key === 'ArrowDown' ? 1 : -1
      items[(i + delta + items.length) % items.length]?.focus({ preventScroll: true })
    } else if (key === 'Home' || key === 'End') {
      event.preventDefault()
      event.stopPropagation()
      items[key === 'Home' ? 0 : items.length - 1]?.focus({ preventScroll: true })
    }
  })
  const outside = event => {
    if (!menu.hidden && !button.contains(event.target) && !menu.contains(event.target)) close()
  }
  document.addEventListener('pointerdown', outside, true)
  document.addEventListener('focusin', outside)
  window.addEventListener('blur', () => close())
  window.addEventListener('resize', place)
  get('conversation').addEventListener('scroll', place)
  new ResizeObserver(place).observe(get('draftBox'))
  return { sync, close }
}
