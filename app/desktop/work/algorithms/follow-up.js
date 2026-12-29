import { isNativeCommand } from './composer.js'

// Commands need a new prompt. A pasted absolute path such as /Users/me/file
// is ordinary text and can still steer the active turn.
export function requiresNewTurn(text) {
  return isNativeCommand(text) || /^\s*\/review(?:\s|$)/.test(text)
}

export function supportsTextOnly(draft) {
  return !draft.files.length && !draft.issue && !draft.invalidIssue && !requiresNewTurn(draft.text)
}
