export function messageSpeaker(item, previous, context) {
  const role = item?.role
  if (role !== 'user' && role !== 'assistant') return null
  const persona = context?.persona || null
  const inSubagent = Boolean(persona)
  const kind = role === 'user' ? (inSubagent ? 'main' : 'owner') : (inSubagent ? 'agent' : 'main')
  const samePrevious = previous?.role === role &&
    (inSubagent || role === 'user' || (previous.provider || '') === (item.provider || ''))
  return {
    kind,
    character: kind === 'agent' ? persona.character : (kind === 'main' ? (context?.threadAvatar || '') : ''),
    persona: kind === 'agent' ? persona : null,
    continued: samePrevious,
    showAvatar: !samePrevious,
  }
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
