export { messageSpeakerSignature, resolveMessageAvatarLayout } from '../../conversation/algorithms/avatar-layout.js'

const SEGMENT_BREAK_ROLES = new Set(['user', 'turn-fold', 'fork', 'fork-handoff', 'system', 'notice'])

function headerTurnId(item) {
  if (item?.turnId) return item.turnId
  if (typeof item?.id === 'string' && (item.id.startsWith('turn-fold/') || item.id.startsWith('working/'))) {
    return item.id.split('/')[1] || ''
  }
  return ''
}

function sameTurn(a, b) {
  return !a?.turnId || !b?.turnId || a.turnId === b.turnId
}

export function resolveMessageSpeakers(messages = [], context) {
  const persona = context?.persona || null
  const inSubagent = Boolean(persona)
  const threadAvatar = context?.threadAvatar || ''
  const result = new Array(messages.length).fill(null)

  let foldIndex = -1
  let foldTurn = ''
  let foldMatched = false

  for (let i = 0; i < messages.length; i++) {
    const item = messages[i]
    const role = item?.role
    const prev = i > 0 ? messages[i - 1] : null

    if (inSubagent) {
      if (role !== 'user' && role !== 'assistant') continue
      const samePrev = prev?.role === role
      result[i] = {
        kind: role === 'user' ? 'main' : 'agent',
        character: role === 'user' ? threadAvatar : persona.character,
        persona: role === 'assistant' ? persona : null,
        continued: samePrev,
        showAvatar: !samePrev,
      }
      continue
    }

    if (role === 'turn-fold' || role === 'working') {
      foldIndex = i
      foldTurn = headerTurnId(item)
      foldMatched = false
      if (role === 'working') {
        result[i] = {
          kind: 'main',
          character: threadAvatar,
          persona: null,
          continued: false,
          showAvatar: true,
        }
      }
      continue
    }

    const itemTurn = item?.turnId || ''
    if (foldIndex >= 0 && (SEGMENT_BREAK_ROLES.has(role) || (foldTurn && itemTurn && itemTurn !== foldTurn))) {
      foldIndex = -1
      foldTurn = ''
      foldMatched = false
    } else if (foldIndex >= 0 && !foldTurn && itemTurn) {
      foldTurn = itemTurn
    }

    if (role === 'user') {
      const samePrev = prev?.role === 'user'
      result[i] = {
        kind: 'owner',
        character: '',
        persona: null,
        continued: samePrev,
        showAvatar: !samePrev,
      }
      continue
    }

    if (role !== 'assistant') continue

    if (foldIndex >= 0 && !foldMatched) {
      foldMatched = true
      result[foldIndex] = {
        kind: 'main',
        character: threadAvatar,
        persona: null,
        continued: false,
        showAvatar: true,
      }
      result[i] = {
        kind: 'main',
        character: threadAvatar,
        persona: null,
        continued: true,
        showAvatar: false,
      }
      continue
    }

    const samePrev = prev?.role === 'assistant' &&
      (prev.provider || '') === (item.provider || '') &&
      sameTurn(prev, item)
    result[i] = {
      kind: 'main',
      character: threadAvatar,
      persona: null,
      continued: samePrev,
      showAvatar: !samePrev,
    }
  }
  return result
}

export function messageSpeaker(item, previous, context, next) {
  if (!item) return null
  const rows = previous ? [previous, item] : [item]
  const index = previous ? 1 : 0
  if (next) rows.push(next)
  return resolveMessageSpeakers(rows, context)[index]
}
