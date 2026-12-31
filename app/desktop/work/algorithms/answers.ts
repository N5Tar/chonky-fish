import { isWellFormedString } from './unicode.ts'
export type QuestionFieldType = 'choice' | 'multi' | 'text' | 'number' | 'integer'

export interface QuestionFieldOption {
  readonly label: string
  readonly description?: string
}

export interface QuestionField {
  readonly title: string
  readonly type: QuestionFieldType
  readonly required: boolean
  readonly options: readonly QuestionFieldOption[]
  readonly header?: string
  readonly other?: boolean
  readonly secret?: boolean
  readonly min?: number
  readonly max?: number
}

export type QuestionAnswer = string | readonly number[] | null

// A position maps to exactly one field of the live request. Values from the
// CLI (including duplicate labels) never act as UI identifiers.
export function validAnswers(
  fields: readonly QuestionField[],
  answers: unknown,
  limit: number,
): answers is QuestionAnswer[] {
  if (!Array.isArray(answers) || answers.length !== fields.length) return false
  let chars = 0
  return fields.every(({ options, required, type, other, min, max }, i) => {
    const answer: unknown = answers[i]
    if (answer === null) return !required
    if (typeof answer === 'string') {
      chars += answer.length
      if (!answer.trim() || chars > limit || answer.includes('\0') || !isWellFormedString(answer)) return false
      if (type === 'integer' || type === 'number') {
        const number = Number(answer)
        return Number.isFinite(number) && (type !== 'integer' || Number.isSafeInteger(number))
      }
      return type === 'text' || Boolean(other)
    }
    if (!Array.isArray(answer) || !options.length || new Set<unknown>(answer).size !== answer.length ||
        !answer.every((n): n is number => Number.isInteger(n) && n >= 0 && n < options.length)) return false
    return type === 'multi'
      ? min !== undefined && max !== undefined && answer.length >= min && answer.length <= max
      : answer.length === 1
  })
}
