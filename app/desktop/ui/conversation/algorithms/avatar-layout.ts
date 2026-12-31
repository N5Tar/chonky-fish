export type MessageAvatarLayout = 'outside' | 'header'

export interface SpeakerPersona {
  readonly variant: number
  readonly role?: string | null
}

export interface ConversationSpeaker {
  readonly kind: string
  readonly character?: string
  readonly persona?: SpeakerPersona | null
  readonly continued?: boolean
  readonly showAvatar?: boolean
}

export interface ConversationSpeakerMessage {
  readonly role?: string
  readonly turnId?: string
}

export interface ResolveConversationSpeakersOptions {
  readonly assistantCharacter?: string
  readonly ownerCharacter?: string
}

export function resolveMessageAvatarLayout(leftGap: number, rightGap: number, gutter: number): MessageAvatarLayout {
  const need = Number.isFinite(gutter) && gutter > 0 ? gutter : 0
  if (!need) return 'header'
  return Math.floor(leftGap) >= need && Math.floor(rightGap) >= need ? 'outside' : 'header'
}

export function messageSpeakerSignature(speaker?: ConversationSpeaker | null): string {
  if (!speaker) return ''
  const persona = speaker.persona
  return `${speaker.kind}|${speaker.showAvatar ? '1' : '0'}|${speaker.continued ? '1' : '0'}|${speaker.character || ''}|${persona?.role || ''}|${persona?.variant ?? ''}`
}

export function resolveConversationSpeakers(
  messages: readonly (ConversationSpeakerMessage | null | undefined)[] = [],
  { assistantCharacter = '', ownerCharacter = '' }: ResolveConversationSpeakersOptions = {},
): Array<ConversationSpeaker | null> {
  const length = messages.length
  const result = new Array<ConversationSpeaker | null>(length).fill(null)
  for (let i = 0; i < length; i++) {
    const item = messages[i]
    const role = item?.role
    if (role !== 'user' && role !== 'assistant') continue
    // Companion chat treats each assistant item as an independent message (paragraphs stay inside one item),
    // so keep continued=false and showAvatar=true to avoid .is-continued hiding the avatar or tightening spacing.
    const prev = role === 'user' && i > 0 ? messages[i - 1] : null
    const samePrev = prev?.role === 'user' && (!prev.turnId || !item?.turnId || prev.turnId === item.turnId)
    result[i] = {
      kind: role === 'user' ? 'owner' : 'main',
      character: role === 'user' ? ownerCharacter : assistantCharacter,
      persona: null,
      continued: samePrev,
      showAvatar: !samePrev,
    }
  }
  return result
}
