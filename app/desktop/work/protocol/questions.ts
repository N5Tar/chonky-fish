// T3 Code v0.1.13: AntigravityProtocol, elicitationForm and CodexAdapterV2.
// Keep native field ids and values here. The work window sees only labels.
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { validAnswers } from '../algorithms/answers.ts'
import type { QuestionField, QuestionFieldOption, QuestionFieldType } from '../algorithms/answers.ts'
import { isRecord } from './rpc.ts'
import type { QuestionAskHost, QuestionRequestHost, RpcMessage } from './rpc-types.ts'

const limits = DESKTOP.work
const BIDI_CONTROL_RE = /[\u202a-\u202e\u2066-\u2069]/u
const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const cancel = { action: 'cancel' } as const
const decline = { action: 'decline' } as const

interface FieldOptionInput {
  readonly value: unknown
  readonly label: unknown
  readonly description?: unknown
}

interface FieldExtra {
  readonly header?: string
  readonly required?: boolean
  readonly other?: string
  readonly secret?: boolean
  readonly min?: number
  readonly max?: number
}

interface CompiledField {
  readonly id: string
  readonly values: readonly (string | boolean)[]
  other: string | undefined
  question: QuestionField
}

type FormAction =
  | { readonly action: 'decline' }
  | { readonly action: 'cancel' }
  | { readonly action: 'accept'; readonly content: Record<string, string | number | boolean | (string | boolean)[]> }

function field(
  id: unknown,
  title: unknown,
  type: QuestionFieldType,
  entries: readonly FieldOptionInput[] = [],
  extra: FieldExtra = {},
): CompiledField | undefined {
  if (typeof id !== 'string' || !text(id) || typeof title !== 'string' || !text(title) ||
      !Array.isArray(entries) || entries.length > limits.maxApprovalOptions) return
  if ((type === 'choice' || type === 'multi') && !entries.length) return
  const values: (string | boolean)[] = []
  const options: QuestionFieldOption[] = []
  for (const entry of entries) {
    const label = text(entry.label)
    const value = entry.value
    if (!label || !(typeof value === 'string' || typeof value === 'boolean') || values.includes(value)) return
    values.push(value)
    const description = text(entry.description)
    options.push({ label, ...(description && description !== label && { description }) })
  }
  const { other, ...meta } = extra
  const question: QuestionField = {
    title: title.trim(),
    type,
    required: true,
    options,
    ...meta,
    ...(other && { other: true }),
  }
  return { id, values, other, question }
}

async function ask(
  rpc: Pick<QuestionAskHost, 'options'>,
  fields: readonly (CompiledField | undefined)[],
): Promise<Record<string, string | number | boolean | (string | boolean)[]> | null | undefined> {
  if (!rpc.options.ask || !fields.length || fields.length > limits.maxApprovalOptions) return
  const validFields: CompiledField[] = []
  const seenIds = new Set<string>()
  for (const entry of fields) {
    if (!entry || seenIds.has(entry.id)) return
    seenIds.add(entry.id)
    validFields.push(entry)
  }
  const questions = validFields.map(f => f.question)
  const payload = JSON.stringify(questions)
  if (payload.length > limits.maxApprovalChars || BIDI_CONTROL_RE.test(payload)) return
  const answers = await rpc.options.ask(questions)
  if (!validAnswers(questions, answers, limits.maxDraftChars)) return null
  const pairs: [string, string | number | boolean | (string | boolean)[]][] = []
  for (const [index, answer] of answers.entries()) {
    if (answer === null) continue
    const { id, values, question, other } = validFields[index]!
    if (typeof answer === 'string') {
      const numeric = question.type === 'integer' || question.type === 'number'
      pairs.push([other || id, numeric ? Number(answer) : answer])
    } else {
      const selected: (string | boolean)[] = []
      for (const n of answer) {
        const value = values[n]
        if (value !== undefined) selected.push(value)
      }
      if (question.type === 'multi') {
        pairs.push([id, selected])
      } else {
        const first = selected[0]
        if (first !== undefined) pairs.push([id, first])
      }
    }
  }
  return Object.fromEntries(pairs)
}

function acpField(id: string, property: unknown, required: boolean, fallback: unknown): CompiledField | undefined {
  if (!isRecord(property)) return
  const title = text(property.description) || text(property.title) || fallback
  if (property.type === 'boolean') {
    return field(id, title, 'choice', [{ value: true, label: '是' }, { value: false, label: '否' }], { required })
  }
  if (property.type === 'number' || property.type === 'integer') {
    return field(id, title, property.type, [], { required })
  }
  if (property.type === 'string' && property.enum == null && property.oneOf == null) {
    return field(id, title, 'text', [], { required })
  }
  const multi = property.type === 'array'
  if (!multi && property.type !== 'string') return
  const schema = multi ? property.items : property
  if (!isRecord(schema)) return
  const titled = multi ? schema.anyOf : schema.oneOf
  const values = titled ?? schema.enum
  if (!Array.isArray(values) || values.length > limits.maxApprovalOptions) return
  const options: FieldOptionInput[] = values.map(item => titled
    ? isRecord(item)
      ? { value: item.const, label: text(item.title) || item.const, description: item.description }
      : { value: undefined, label: undefined }
    : { value: item, label: item })
  if (multi) {
    const min = property.minItems ?? 0
    const max = property.maxItems ?? options.length
    if (typeof min !== 'number' || typeof max !== 'number' ||
        !Number.isSafeInteger(min) || !Number.isSafeInteger(max) ||
        min < 0 || max < 1 || min > Math.min(options.length, max)) return
    return field(id, title, 'multi', options, { required, min, max })
  }
  return field(id, title, 'choice', options, { required })
}

export async function agyForm(rpc: QuestionAskHost, params: unknown): Promise<FormAction> {
  if (!isRecord(params)) return decline
  const schema = params.requestedSchema
  if (params.sessionId !== rpc.identity.sessionId || params.mode !== 'form' ||
      !isRecord(schema) || !isRecord(schema.properties) ||
      (schema.required != null && !Array.isArray(schema.required))) return decline
  const properties = schema.properties
  const required = new Set<unknown>(Array.isArray(schema.required) ? schema.required : [])
  const entries = Object.entries(properties)
  if (entries.length > limits.maxApprovalOptions ||
      [...required].some(id => typeof id !== 'string' || !Object.hasOwn(properties, id))) return decline
  const fields: CompiledField[] = []
  for (const [id, p] of entries) {
    const compiled = acpField(id, p, required.has(id), params.message)
    if (!compiled) return decline
    fields.push(compiled)
  }
  // agy emits q0 and q0_other for a single question with a write-in answer.
  const folded = new Set<CompiledField>()
  for (const entry of fields) {
    const { id, question } = entry
    if (question.type !== 'choice' || question.required) continue
    const other = fields.find(f => (f.id === id + '__other' || f.id === id + '_other') &&
      f.question.type === 'text' && !f.question.required)
    if (other) {
      entry.other = other.id
      entry.question = { ...question, other: true }
      folded.add(other)
    }
  }
  const content = await ask(rpc, fields.filter(f => !folded.has(f)))
  if (content === undefined) return decline
  return content === null ? cancel : { action: 'accept', content }
}

export async function agyInteraction(
  rpc: Pick<QuestionAskHost, 'options'>,
  { toolCall, options }: { readonly toolCall: unknown; readonly options: unknown },
): Promise<string | number | boolean | (string | boolean)[] | undefined> {
  if (!isRecord(toolCall) || !Array.isArray(options) || options.length > limits.maxApprovalOptions) return
  const id = toolCall.toolCallId
  const question = field(id, toolCall.title || '请选择', 'choice',
    options.map(o => isRecord(o)
      ? { label: text(o.name) || o.optionId, value: o.optionId }
      : { label: undefined, value: undefined }))
  const result = await ask(rpc, [question])
  return typeof id === 'string' ? result?.[id] : undefined
}

export function handleCodexQuestion(
  rpc: QuestionRequestHost,
  msg: RpcMessage,
  matches: boolean | undefined,
): boolean {
  if (msg.method !== 'item/tool/requestUserInput' || msg.id == null) return false
  const empty = { answers: {} }
  rpc.handle({ id: msg.id }, { result: empty }, async () => {
    const questions = msg.params?.questions
    if (!matches || !Array.isArray(questions) || questions.length > limits.maxApprovalOptions) return empty
    const fields = questions.map(q => {
      if (!isRecord(q)) return undefined
      const options = q.options ?? []
      if (!Array.isArray(options) || options.length > limits.maxApprovalOptions) return undefined
      return field(
        q.id,
        q.question,
        options.length ? 'choice' : 'text',
        options.map(o => isRecord(o)
          ? { label: o.label, value: o.label, description: o.description }
          : { label: undefined, value: undefined }),
        {
          header: text(q.header) || '',
          other: q.isOther && typeof q.id === 'string' ? q.id : undefined,
          secret: q.isSecret === true,
        },
      )
    })
    const content = await ask(rpc, fields)
    if (!content) return empty
    return { answers: Object.fromEntries(Object.entries(content).map(([id, value]) => [id, { answers: [value] }])) }
  })
  return true
}
