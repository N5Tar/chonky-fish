import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { canAppendNote, issueTitle, publicationError, validIssueSelection } from '../../../core/modules/issues/index.ts'
import { matchesIssueSelection, type IssueSelection } from './algorithms/issue-selection.ts'
import { now, reject } from './database.ts'
import { issueVisuals, type IssueVisuals } from './issue-visuals.ts'
import { responseSource } from './response-source.ts'

export interface IssueSummary {
  readonly id: number
  readonly title: string
  readonly count: number
  threadIds: string[]
}

export interface IssueToolNote {
  readonly id: number
  readonly text: string
}

export interface IssueNoteView {
  readonly id: number
  readonly threadId: string | null
  readonly messageId: string | null
  readonly kind: string
  readonly createdAt: string
  readonly hasVisuals: boolean
  readonly text: string
}

export interface IssuePage<TNote = IssueNoteView | IssueToolNote> {
  notes: TNote[]
  next?: string
}

export interface IssueDetail extends IssuePage<IssueNoteView | IssueToolNote> {
  readonly id: number
  readonly title: string
  threadIds?: string[]
  count?: number
}

export interface IssueRequest {
  readonly threadId?: string
  readonly input: unknown
}

export interface WorkIssuesService {
  readonly checkReference: (id: number) => void
  readonly readIssue: (id: number, cursor?: string) => IssueDetail
  readonly index: () => IssueSummary[] | undefined
  readonly handle: (request: IssueRequest) => { readonly data?: {
    readonly id?: number
    readonly title?: string
    readonly count?: number
    readonly threadIds?: string[]
    readonly notes?: (IssueNoteView | IssueToolNote)[]
    readonly next?: string
    readonly visuals?: IssueVisuals | null
  } }
}

type SqlRow = Record<string, SQLOutputValue>

interface ValidatedIssueInput {
  readonly action: string
  readonly issueId?: number
  readonly noteId?: number
  readonly messageId?: string
  readonly title?: string
  readonly cursor?: unknown
  readonly selection?: IssueSelection
}

const fields = new Map<string, readonly string[]>([
  ['create', ['title']], ['rename', ['issueId', 'title']], ['delete', ['issueId']],
  ['read', ['issueId']], ['link', ['issueId']], ['unlink', ['issueId']],
  ['preview', ['issueId', 'messageId']], ['visuals', ['issueId', 'noteId']],
  ['publish', ['issueId', 'messageId']], ['remove', ['issueId', 'noteId']],
])
const scopedActions = new Set(['link', 'unlink', 'publish', 'preview'])
const CURSOR_RE = /^[1-9]\d{0,15}:\d{1,16}$/
const positiveId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0

interface RawIssueInput {
  readonly action?: unknown
  readonly issueId?: unknown
  readonly noteId?: unknown
  readonly messageId?: unknown
  readonly title?: unknown
  readonly cursor?: unknown
  readonly selection?: unknown
}

function isRecord(value: unknown): value is RawIssueInput {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asInt(value: SQLOutputValue | undefined): number {
  return typeof value === 'number' ? value : Number(value)
}

function asStr(value: SQLOutputValue | undefined): string {
  return typeof value === 'string' ? value : ''
}

function asOptStr(value: SQLOutputValue | undefined): string | null {
  return typeof value === 'string' ? value : null
}

function codePointCountAndCut(text: string, maxCodePoints: number): { count: number; cut: number } {
  let count = 0
  let cut = -1
  for (let i = 0; i < text.length; i++) {
    if (count === maxCodePoints && cut < 0) cut = i
    const c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      i++
    }
    count++
  }
  return { count, cut }
}

function toSelection(value: unknown): IssueSelection | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (!('text' in value) || !('start' in value) || !('end' in value) || !('prefix' in value) || !('suffix' in value)) return undefined
  const { text, start, end, prefix, suffix } = value
  if (typeof text !== 'string' || typeof prefix !== 'string' || typeof suffix !== 'string' ||
      typeof start !== 'number' || typeof end !== 'number') return undefined
  return { text, start, end, prefix, suffix }
}

function validate({ input, threadId }: IssueRequest): ValidatedIssueInput {
  if (!isRecord(input) || typeof input.action !== 'string') reject('议题请求格式不正确。')
  const { action } = input
  const keys = fields.get(action)
  const scoped = scopedActions.has(action)
  const selected = action === 'publish' && Object.hasOwn(input, 'selection')
  const paged = action === 'read' && Object.hasOwn(input, 'cursor')
  if (!keys || (action !== 'create' && scoped !== !!threadId) ||
      Object.keys(input).length !== 1 + keys.length + Number(selected || paged) ||
      !keys.every(key => Object.hasOwn(input, key)) ||
      (action !== 'create' && !positiveId(input.issueId)) ||
      (keys.includes('noteId') && !positiveId(input.noteId)) ||
      (keys.includes('messageId') && (typeof input.messageId !== 'string' || !input.messageId))) {
    reject('议题请求格式不正确。')
  }
  let selection: IssueSelection | undefined
  if (selected) {
    if (!validIssueSelection(input.selection)) reject('选段已失效或过长，请重新选择。')
    selection = toSelection(input.selection)
    if (!selection) reject('选段已失效或过长，请重新选择。')
  }
  let title: string | undefined
  if (keys.includes('title')) {
    const normalized = issueTitle(input.title) as string | null
    if (!normalized) reject('请输入有效的议题名称，最多 ' + DESKTOP.work.maxTitleChars + ' 个字符。')
    title = normalized
  }
  return {
    action,
    ...(positiveId(input.issueId) && { issueId: input.issueId }),
    ...(positiveId(input.noteId) && { noteId: input.noteId }),
    ...(typeof input.messageId === 'string' && { messageId: input.messageId }),
    ...(title !== undefined && { title }),
    ...(paged && { cursor: input.cursor }),
    ...(selection !== undefined && { selection }),
  }
}

// All writes run inside the workspace transaction. The snapshots contain the
// issue index only. Reading content and resolving a send each check the grant.
export function workIssues(db: DatabaseSync, enabled: () => boolean): WorkIssuesService {
  function check(): void {
    if (!enabled()) reject('议题插件未启用，请启用插件或移除议题引用。')
  }
  const summaries = db.prepare(`SELECT id,title,
    (SELECT count(*) FROM issueNote WHERE issueId=issue.id) AS count FROM issue ORDER BY id DESC`)
  const header = db.prepare('SELECT id,title FROM issue WHERE id=?')
  const members = db.prepare('SELECT threadId FROM issueThread WHERE issueId=? ORDER BY rowid')
  const links = db.prepare('SELECT threadId,issueId FROM issueThread ORDER BY rowid')
  const notes = db.prepare(`SELECT id,threadId,messageId,kind,createdAt,visuals IS NOT NULL AS hasVisuals
    FROM issueNote WHERE issueId=? AND id>=? ORDER BY id`)
  const excerpt = db.prepare('SELECT substr(text,?,?) AS text FROM issueNote WHERE issueId=? AND id=?')
  const count = db.prepare('SELECT count(*) AS n FROM issueNote WHERE issueId=?')

  function index(): IssueSummary[] | undefined {
    if (!enabled()) return undefined
    const rows = summaries.all() as SqlRow[]
    const result: IssueSummary[] = []
    const threads = new Map<number, string[]>()
    for (const row of rows) {
      const id = asInt(row.id)
      const threadIds: string[] = []
      result.push({ id, title: asStr(row.title), count: asInt(row.count), threadIds })
      threads.set(id, threadIds)
    }
    for (const row of links.iterate() as IterableIterator<SqlRow>) {
      threads.get(asInt(row.issueId))?.push(asStr(row.threadId))
    }
    return result
  }

  function get(id: number): { id: number; title: string } {
    const issue = header.get(id) as SqlRow | undefined
    if (!issue) reject('议题不存在或已删除，请重新选择。')
    return { id: asInt(issue.id), title: asStr(issue.title) }
  }

  function checkReference(id: number): void {
    check()
    get(id)
    const row = count.get(id) as SqlRow | undefined
    if (!asInt(row?.n)) reject('议题没有共享内容，请移除引用或先发布内容。')
  }

  // SQLite substr counts Unicode code points. A cursor identifies a stable
  // note and offset, never a byte boundary or a position in a mutable list.
  function page(id: number, cursor: unknown, tool = false): IssuePage {
    let start = 0, offset = 0
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || !CURSOR_RE.test(cursor)) reject('议题分页位置无效。')
      ;[start, offset] = cursor.split(':').map(Number) as [number, number]
      if (!positiveId(start) || !Number.isSafeInteger(offset)) reject('议题分页位置无效。')
    }
    const rows = notes.all(id, start) as SqlRow[]
    if (start && asInt(rows[0]?.id) !== start) reject('共享内容已变化，请重新读取。')
    const result: IssuePage = { notes: [] }
    let remaining = tool ? DESKTOP.work.issues.toolPageChars : DESKTOP.work.maxMessageChars
    for (const note of rows) {
      const noteId = asInt(note.id)
      if (!remaining) {
        result.next = noteId + ':0'
        break
      }
      const chunk = excerpt.get(offset + 1, remaining + 1, id, noteId) as SqlRow | undefined
      const text = asStr(chunk?.text)
      if (offset && !text) reject('议题分页位置无效。')
      const { count: chars, cut } = codePointCountAndCut(text, remaining)
      if (chars > remaining) {
        result.next = noteId + ':' + (offset + remaining)
      }
      const body = result.next ? text.slice(0, cut) : text
      result.notes.push(tool ? { id: noteId, text: body } : {
        id: noteId, threadId: asOptStr(note.threadId), messageId: asOptStr(note.messageId),
        kind: asStr(note.kind), createdAt: asStr(note.createdAt), hasVisuals: !!note.hasVisuals, text: body,
      })
      if (result.next) break
      remaining -= chars
      offset = 0
    }
    return result
  }

  function readIssue(id: number, cursor?: string): IssueDetail {
    check()
    return { ...get(id), ...page(id, cursor, true) }
  }

  function checkAnswer(threadId: string, issueId: number, messageId: string): void {
    const linkedRow = db.prepare('SELECT issueId FROM issueThread WHERE threadId=?').get(threadId) as SqlRow | undefined
    const linkedId = linkedRow ? asInt(linkedRow.issueId) : undefined
    const completed = db.prepare(`SELECT 1 FROM visibleMessage m JOIN turn t ON t.id=m.turnId
      WHERE m.viewId=? AND m.id=? AND m.role='assistant' AND m.status!='continuation'
        AND t.status='completed'`).get(threadId, messageId)
    const error = publicationError({ linkedId, issueId, completed }) as string | undefined
    if (error) reject(error)
  }

  function publish(threadId: string, issueId: number, messageId: string, selection?: IssueSelection): void {
    const source = (responseSource(db, threadId, messageId) as { text: string }).text
    if (!source.trim()) reject('回答内容为空。')
    if (selection && !matchesIssueSelection(source, selection)) reject('选段与原回答不符，请重新选择。')
    const text = selection?.text ?? source
    const kind = selection ? 'selection' : 'answer'
    // A repeated click/receipt retry must not publish the same excerpt twice.
    if (db.prepare(`SELECT 1 FROM issueNote WHERE issueId=? AND threadId=? AND messageId=?
      AND kind=? AND text=?`).get(issueId, threadId, messageId, kind, text)) return
    const current = count.get(issueId) as SqlRow | undefined
    if (!canAppendNote(asInt(current?.n))) reject('共享条目数量已达上限，请移除部分条目。')
    const visuals = selection ? null : issueVisuals(db, messageId)
    db.prepare('INSERT INTO issueNote(issueId,threadId,messageId,kind,text,createdAt,visuals) VALUES(?,?,?,?,?,?,?)')
      .run(issueId, threadId, messageId, kind, text, now(), visuals && JSON.stringify(visuals))
  }

  function handle(request: IssueRequest) {
    check()
    const input = validate(request)
    const { threadId } = request
    const { action } = input
    let id = input.issueId ?? 0
    if (threadId && !db.prepare('SELECT 1 FROM thread WHERE id=?').get(threadId)) reject('会话不存在，请重新选择。')
    if (action === 'create') {
      const existing = db.prepare('SELECT count(*) AS n FROM issue').get() as SqlRow | undefined
      if (asInt(existing?.n) >= DESKTOP.work.issues.maxIssues) reject('议题数量已达上限。')
      id = Number(db.prepare('INSERT INTO issue(title,createdAt) VALUES(?,?)').run(input.title!, now()).lastInsertRowid)
    } else get(id)
    if (action === 'delete') {
      db.prepare('DELETE FROM issue WHERE id=?').run(id)
      return {}
    }
    if (action === 'rename') db.prepare('UPDATE issue SET title=? WHERE id=?').run(input.title!, id)
    if (action === 'link' || (action === 'create' && threadId)) {
      db.prepare(`INSERT INTO issueThread(threadId,issueId) VALUES(?,?)
        ON CONFLICT(threadId) DO UPDATE SET issueId=excluded.issueId`).run(threadId!, id)
    }
    if (action === 'unlink' && !db.prepare('DELETE FROM issueThread WHERE threadId=? AND issueId=?').run(threadId!, id).changes) {
      reject('议题关联已变化，请刷新。')
    }
    if (action === 'preview' || action === 'publish') {
      checkAnswer(threadId!, id, input.messageId!)
      if (action === 'preview') return { data: { visuals: issueVisuals(db, input.messageId!) } }
      publish(threadId!, id, input.messageId!, input.selection)
    }
    // A single answer fits the timeline budget. Fetch its pages separately
    // so a collection of dashboards cannot overflow the native bridge.
    if (action === 'visuals') {
      const note = db.prepare('SELECT visuals FROM issueNote WHERE issueId=? AND id=?').get(id, input.noteId!) as SqlRow | undefined
      if (!note) reject('共享内容已移除。')
      const raw = note.visuals
      return { data: { visuals: typeof raw === 'string' ? JSON.parse(raw) as IssueVisuals : null } }
    }
    if (action === 'remove' && !db.prepare('DELETE FROM issueNote WHERE issueId=? AND id=?').run(id, input.noteId!).changes) {
      reject('共享内容已移除。')
    }
    const threadIds = (members.all(id) as SqlRow[]).map(row => asStr(row.threadId))
    const total = asInt((count.get(id) as SqlRow | undefined)?.n)
    const data: IssueDetail = {
      ...get(id),
      threadIds,
      notes: [],
      count: total,
      ...(action === 'read' ? page(id, input.cursor) : {}),
    }
    if (action !== 'read') delete (data as { notes?: unknown }).notes
    return { data }
  }

  return { checkReference, readIssue, index, handle }
}
