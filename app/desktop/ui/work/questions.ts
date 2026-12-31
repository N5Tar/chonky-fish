import { validAnswers } from '../../work/algorithms/answers.ts'
import type { QuestionAnswer, QuestionField } from '../../work/algorithms/answers.ts'
import { element } from './elements.ts'

export interface QuestionRequest {
  readonly id: string
  readonly questions: readonly QuestionField[]
}

export interface QuestionThreadLike {
  readonly approvals?: readonly { readonly id: string }[]
}

// Keep unsent answers in this window only, including across thread switches.
const cards = new Map<string, HTMLElement>()

export function pruneQuestions(threads: readonly QuestionThreadLike[]): void {
  if (!cards.size) return
  const current = new Set<string>()
  for (let i = 0; i < threads.length; i++) {
    const approvals = threads[i]?.approvals
    if (!approvals) continue
    for (let j = 0; j < approvals.length; j++) {
      const approval = approvals[j]
      if (approval) current.add(approval.id)
    }
  }
  for (const id of cards.keys()) if (!current.has(id)) cards.delete(id)
}

function questionField(
  card: HTMLElement,
  field: QuestionField,
  name: string,
  limit: number,
): () => QuestionAnswer {
  const group = element('fieldset')
  const multi = field.type === 'multi'
  const hint = multi ? '（多选 ' + (field.min ?? 0) + '–' + (field.max ?? 0) + ' 项）' : ''
  const title = (field.header ? field.header + ' · ' : '') + field.title + hint + (field.required ? '' : '（可选）')
  group.append(element('legend', title))
  card.append(group)
  const inputs = field.options.map(option => {
    const label = element('label')
    const control = element('input')
    control.type = multi ? 'checkbox' : 'radio'
    control.name = name
    const text = element('span', option.label)
    if (option.description) text.append(element('small', option.description))
    label.append(control, text)
    group.append(label)
    return control
  })
  let writeIn: HTMLInputElement | undefined
  if (!inputs.length || field.other) {
    const input = element('input', '', 'question-answer')
    input.type = field.secret ? 'password' : 'text'
    if (field.type === 'number' || field.type === 'integer') input.inputMode = 'decimal'
    input.autocomplete = 'off'
    input.maxLength = limit
    input.placeholder = inputs.length ? '其他，请填写' : '输入回答'
    input.setAttribute('aria-label', title + ' ' + input.placeholder)
    input.addEventListener('input', () => {
      if (input.value.trim()) for (const item of inputs) item.checked = false
    })
    for (const item of inputs) item.addEventListener('change', () => { input.value = '' })
    group.append(input)
    writeIn = input
  }
  return () => {
    if (writeIn?.value.trim()) return writeIn.value
    const selected: number[] = []
    for (let i = 0; i < inputs.length; i++) if (inputs[i]?.checked) selected.push(i)
    return selected.length || (multi && field.required) ? selected : null
  }
}

export function questionCard(
  request: QuestionRequest,
  limit: number,
  answer: (answers: QuestionAnswer[]) => void,
): HTMLElement {
  const existing = cards.get(request.id)
  if (existing) return existing
  const card = element('section', '', 'approval work-questions')
  const fields = request.questions
  const read = fields.map((field, i) => questionField(card, field, request.id + '-' + i, limit))
  const actions = element('div', '', 'options')
  const cancel = element('button', '取消', 'cf-btn is-ghost is-sm')
  const submit = element('button', '提交回答', 'cf-btn is-primary is-sm')
  const error = element('span')
  error.setAttribute('role', 'status')
  cancel.onclick = () => answer([])
  submit.onclick = () => {
    const answers = read.map(get => get())
    if (!validAnswers(fields, answers, limit)) {
      error.textContent = '请检查必填项、选项数量和回答格式。'
      return
    }
    error.textContent = ''
    answer(answers)
  }
  actions.append(error, cancel, submit)
  card.append(actions)
  cards.set(request.id, card)
  return card
}
