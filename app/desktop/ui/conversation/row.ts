import { t } from '../i18n.ts'
import type { ConversationSpeaker } from './algorithms/avatar-layout.ts'

export type { ConversationSpeaker }

const SVG_NS = 'http://www.w3.org/2000/svg'

function createEl<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

export function createOwnerAvatarIcon(source?: string | null): HTMLImageElement | SVGSVGElement {
  if (source) {
    const img = document.createElement('img')
    img.src = source
    img.alt = ''
    img.setAttribute('aria-hidden', 'true')
    img.draggable = false
    return img
  }
  const svg = document.createElementNS(SVG_NS, 'svg')
  const path = document.createElementNS(svg.namespaceURI ?? SVG_NS, 'path')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  path.setAttribute('d', 'M15.8 7.5a3.8 3.8 0 1 1-7.6 0 3.8 3.8 0 0 1 7.6 0ZM4.8 19.6a7.2 6.2 0 0 1 14.4 0')
  svg.append(path)
  return svg
}

export interface ApplyMessageAvatarOptions<TSpeaker extends ConversationSpeaker = ConversationSpeaker> {
  readonly getOwnerAvatarSrc?: () => string
  readonly renderAssistantAvatar?: (speaker: TSpeaker) => Node
}

export function applyMessageAvatar<TSpeaker extends ConversationSpeaker = ConversationSpeaker>(
  row: HTMLElement,
  slot: HTMLElement,
  speaker: TSpeaker | null | undefined,
  { getOwnerAvatarSrc, renderAssistantAvatar }: ApplyMessageAvatarOptions<TSpeaker> = {},
): void {
  slot.removeAttribute('data-character')
  slot.removeAttribute('data-role')
  slot.removeAttribute('data-variant')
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
    slot.replaceChildren(renderAssistantAvatar(speaker))
  } else {
    slot.replaceChildren(createEl('span', '', 'agent-avatar-art'))
  }
}

export interface ConversationRowMessage {
  readonly id: string
  readonly role: string
  readonly text?: string | null
}

export interface ConversationRowMountResult<TItem extends ConversationRowMessage = ConversationRowMessage> {
  update(item: TItem, streaming?: boolean, context?: string): void
  dispose?(): void
}

export type ConversationRowMount<
  TItem extends ConversationRowMessage = ConversationRowMessage,
  TActions = unknown,
> = (
  host: HTMLElement,
  options: { readonly actions?: TActions; readonly lineBreaks?: boolean },
) => ConversationRowMountResult<TItem>

export interface ConversationRowHandle<
  TItem extends ConversationRowMessage = ConversationRowMessage,
  TSpeaker extends ConversationSpeaker = ConversationSpeaker,
> {
  readonly row: HTMLElement
  hasAvatar?: boolean
  pending?: boolean
  avatarSignature?: string
  locale?: string
  streaming?: boolean
  context?: string
  message?: TItem
  readonly updateAvatar?: ((speaker: TSpeaker | null) => void) | null
  update(item: TItem, streaming?: boolean, context?: string): void
  dispose?(): void
}

export interface CreateStandardMessageRowOptions<
  TItem extends ConversationRowMessage = ConversationRowMessage,
  TSpeaker extends ConversationSpeaker = ConversationSpeaker,
  TActions = unknown,
> extends ApplyMessageAvatarOptions<TSpeaker> {
  readonly speaker?: TSpeaker | null
  readonly actions?: TActions
  readonly mount?: ConversationRowMount<TItem, TActions>
  readonly lineBreaks?: boolean
  readonly getUserLabel?: (message: TItem) => string
  readonly getAssistantLabel?: (message: TItem) => string
  readonly getSystemLabel?: (message: TItem) => string
}

export function createStandardMessageRow<
  TItem extends ConversationRowMessage,
  TSpeaker extends ConversationSpeaker = ConversationSpeaker,
  TActions = unknown,
>(
  message: TItem,
  {
    speaker,
    actions,
    mount,
    lineBreaks = false,
    getOwnerAvatarSrc,
    renderAssistantAvatar,
    getUserLabel = () => t('timeline.me'),
    getAssistantLabel = () => t('timeline.assistantReply'),
    getSystemLabel = () => t('conversation.systemNotice'),
  }: CreateStandardMessageRowOptions<TItem, TSpeaker, TActions> = {},
): ConversationRowHandle<TItem, TSpeaker> {
  const user = message.role === 'user'
  const row = createEl('article', '', user ? 'message user' : 'message')
  if (message.role === 'system' || message.role === 'notice') {
    row.classList.add('system')
    row.setAttribute('aria-label', getSystemLabel(message))
    return {
      row,
      update(item: TItem) {
        row.setAttribute('aria-label', getSystemLabel(item))
        row.textContent = item.text ?? ''
      },
    }
  }
  if (typeof mount !== 'function') {
    throw new Error('createStandardMessageRow requires a mount function for user/assistant rows')
  }
  row.setAttribute('aria-label', user ? getUserLabel(message) : getAssistantLabel(message))
  const avatarOptions: ApplyMessageAvatarOptions<TSpeaker> = { getOwnerAvatarSrc, renderAssistantAvatar }
  let avatarSlot: HTMLSpanElement | undefined
  let contentHost: HTMLElement = row
  if (speaker) {
    avatarSlot = createEl('span', '', 'msg-avatar')
    contentHost = createEl('div', '', 'msg-main')
    row.append(avatarSlot, contentHost)
    applyMessageAvatar(row, avatarSlot, speaker, avatarOptions)
  }
  const hasAvatar = Boolean(avatarSlot)
  const mounted = mount(contentHost, { actions, lineBreaks })
  return {
    row,
    hasAvatar,
    updateAvatar: avatarSlot ? next => applyMessageAvatar(row, avatarSlot, next, avatarOptions) : null,
    update(item: TItem, streaming?: boolean, context?: string) {
      row.setAttribute('aria-label', user ? getUserLabel(item) : getAssistantLabel(item))
      mounted.update(item, streaming, context)
    },
    dispose: mounted.dispose,
  }
}
