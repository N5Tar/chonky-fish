export function resolveMessageAvatarLayout(leftGap, rightGap, gutter) {
  const need = Number.isFinite(gutter) && gutter > 0 ? gutter : 0
  if (!need) return 'header'
  return Math.floor(leftGap) >= need && Math.floor(rightGap) >= need ? 'outside' : 'header'
}

export function messageSpeakerSignature(speaker) {
  if (!speaker) return ''
  const persona = speaker.persona
  return [
    speaker.kind,
    speaker.showAvatar ? '1' : '0',
    speaker.continued ? '1' : '0',
    speaker.character || '',
    persona?.role || '',
    persona?.variant ?? '',
  ].join('|')
}

export function resolveConversationSpeakers(messages = [], { assistantCharacter = '', ownerCharacter = '' } = {}) {
  const result = new Array(messages.length).fill(null)
  for (let i = 0; i < messages.length; i++) {
    const item = messages[i]
    const role = item?.role
    if (role !== 'user' && role !== 'assistant') continue
    const prev = i > 0 ? messages[i - 1] : null
    const samePrev = prev?.role === role && (!prev?.turnId || !item?.turnId || prev.turnId === item.turnId)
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
