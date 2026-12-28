import { t } from '../i18n.js'

function createEl(tag, text = '', className = '') {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

export function createOwnerAvatarIcon(source) {
  if (source) {
    const img = document.createElement('img')
    img.src = source
    img.alt = ''
    img.setAttribute('aria-hidden', 'true')
    img.draggable = false
    return img
  }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  path.setAttribute('d', 'M15.8 7.5a3.8 3.8 0 1 1-7.6 0 3.8 3.8 0 0 1 7.6 0ZM4.8 19.6a7.2 6.2 0 0 1 14.4 0')
  svg.append(path)
  return svg
}

export function applyMessageAvatar(row, slot, speaker, { getOwnerAvatarSrc, renderAssistantAvatar } = {}) {
  for (const attr of ['data-character', 'data-role', 'data-variant']) {
    slot.removeAttribute(attr)
  }
  if (!speaker) {
    row.classList.remove('has-avatar', 'is-continued')
    row.removeAttribute('data-speaker')
    slot.className = 'msg-avatar'
    slot.setAttribute('aria-hidden', 'true')
    slot.replaceChildren()
    return
  }
  row.classList.add('has-avatar')
  row.classList.toggle('is-continued', Boolean(speaker.continued))
  row.dataset.speaker = speaker.kind
  slot.className = 'msg-avatar is-' + speaker.kind
  slot.setAttribute('aria-hidden', 'true')
  if (speaker.character) slot.dataset.character = speaker.character
  if (speaker.kind === 'agent' && speaker.persona) {
    slot.dataset.variant = String(speaker.persona.variant)
    if (speaker.persona.role) slot.dataset.role = speaker.persona.role
  }
  if (!speaker.showAvatar) {
    slot.replaceChildren()
    return
  }
  if (speaker.kind === 'owner') {
    slot.replaceChildren(createOwnerAvatarIcon(getOwnerAvatarSrc?.()))
  } else if (renderAssistantAvatar) {
    const content = renderAssistantAvatar(speaker)
    slot.replaceChildren(content)
  } else {
    slot.replaceChildren(createEl('span', '', 'agent-avatar-art'))
  }
}

export function createStandardMessageRow(message, {
  speaker,
  actions,
  mount,
  lineBreaks = false,
  getOwnerAvatarSrc,
  renderAssistantAvatar,
  getUserLabel = () => t('timeline.me'),
  getAssistantLabel = () => t('timeline.assistantReply'),
  getSystemLabel = () => t('conversation.systemNotice'),
} = {}) {
  const user = message.role === 'user'
  const row = createEl('article', '', user ? 'message user' : 'message')
  if (message.role === 'system' || message.role === 'notice') {
    row.classList.add('system')
    row.setAttribute('aria-label', getSystemLabel(message))
    return {
      row,
      update(item) {
        row.setAttribute('aria-label', getSystemLabel(item))
        row.textContent = item.text
      },
    }
  }
  if (typeof mount !== 'function') {
    throw new Error('createStandardMessageRow requires a mount function for user/assistant rows')
  }
  row.setAttribute('aria-label', user ? getUserLabel(message) : getAssistantLabel(message))
  const hasAvatar = Boolean(speaker)
  const avatarOptions = { getOwnerAvatarSrc, renderAssistantAvatar }
  let avatarSlot, contentHost = row
  if (hasAvatar) {
    avatarSlot = createEl('span', '', 'msg-avatar')
    contentHost = createEl('div', '', 'msg-main')
    row.append(avatarSlot, contentHost)
    applyMessageAvatar(row, avatarSlot, speaker, avatarOptions)
  }
  const mounted = mount(contentHost, { actions, lineBreaks })
  return {
    row,
    hasAvatar,
    updateAvatar: hasAvatar ? next => applyMessageAvatar(row, avatarSlot, next, avatarOptions) : null,
    update(item, streaming, context) {
      row.setAttribute('aria-label', user ? getUserLabel(item) : getAssistantLabel(item))
      mounted.update(item, streaming, context)
    },
    dispose: mounted.dispose,
  }
}
