import { isNativeCommand } from './composer.ts'
import type { DecodedDraft } from '../composer-types.ts'

const REVIEW_COMMAND = /^\s*\/review(?:\s|$)/

// Commands need a new prompt. A pasted absolute path such as /Users/me/file
// is ordinary text and can still steer the active turn.
export function requiresNewTurn(text: string): boolean {
  return isNativeCommand(text) || REVIEW_COMMAND.test(text)
}

export function supportsTextOnly(draft: Pick<DecodedDraft, 'text' | 'files' | 'issue' | 'invalidIssue'>): boolean {
  return !draft.files.length && !draft.issue && !draft.invalidIssue && !requiresNewTurn(draft.text)
}
