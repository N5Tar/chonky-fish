import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isReservedSpellCommand, validateSpell } from './algorithms/spells.ts'
import {
  hasExactKeys,
  isIdentifier,
  isPlainObject,
  validateForgeInput,
  type SpellForgeLimits,
} from './algorithms/spell-forge.ts'
import { reject } from './database.ts'

export interface SpellbookLimits {
  readonly maxRequestIdChars: number
  readonly composer: {
    readonly spells: SpellForgeLimits
  }
}

export interface SpellMenuEntry {
  readonly cmd: string
  readonly hint: string
}

export interface SpellRow {
  readonly id: string
  readonly cmd: string
  readonly hint: string
  readonly body: string
  readonly category: string
  readonly revision: number
  readonly uses: number
}

export interface SpellbookListResult {
  readonly spells: SpellRow[]
}

export interface SpellbookHandleResult extends SpellbookListResult {
  readonly undo?: { readonly id: string; readonly revision: number }
}

export interface Spellbook {
  readonly menu: (version?: number) => readonly SpellMenuEntry[]
  readonly list: () => SpellbookListResult
  readonly handle: (input: SpellbookHandleInput) => SpellbookHandleResult
}

export interface SpellbookHandleInput {
  readonly action: string
  readonly id?: string
  readonly revision?: number
  readonly spell?: {
    readonly cmd: string
    readonly hint: string
    readonly body: string
    readonly category: string
  }
}

const isRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const isUniqueViolation = (error: unknown): boolean => {
  if (error === null || typeof error !== 'object') return false
  const errcode = 'errcode' in error ? error.errcode : undefined
  const message = 'message' in error ? error.message : ''
  return errcode === 2067 || /UNIQUE constraint failed/i.test(String(message || ''))
}
const ownAction = (obj: object): unknown => Object.hasOwn(obj, 'action') && 'action' in obj ? obj.action : undefined
const ownId = (obj: object): unknown => Object.hasOwn(obj, 'id') && 'id' in obj ? obj.id : undefined
const ownRevision = (obj: object): unknown => Object.hasOwn(obj, 'revision') && 'revision' in obj ? obj.revision : undefined
const ownSpell = (obj: object): unknown => Object.hasOwn(obj, 'spell') && 'spell' in obj ? obj.spell : undefined

function readSpellRow(row: Record<string, SQLOutputValue>): SpellRow {
  return {
    id: String(row.id),
    cmd: String(row.cmd),
    hint: String(row.hint),
    body: String(row.body),
    category: String(row.category),
    revision: Number(row.revision),
    uses: Number(row.uses),
  }
}

/** Strict RPC shape validation before routing any spells action. */
export function validateSpellInput(input: unknown, limits: SpellbookLimits): void {
  const spellLimits = limits.composer.spells
  if (!isPlainObject(input)) reject('敕令请求格式不正确。')
  const action = ownAction(input)
  if (typeof action !== 'string') reject('敕令请求格式不正确。')
  const id = ownId(input)
  const revision = ownRevision(input)
  const spell = ownSpell(input)
  if (action === 'forge') {
    const { error } = validateForgeInput(input, spellLimits)
    if (error) reject(error)
    return
  }
  const keys = ['action']
  if (action === 'save') {
    keys.push('spell')
    if (!isPlainObject(spell) || !hasExactKeys(spell, ['cmd', 'hint', 'body', 'category'])) {
      reject('敕令字段不完整或包含多余项。')
    }
    const error = validateSpell(spell, spellLimits)
    if (error) reject(error)
    if (Object.hasOwn(input, 'id') !== Object.hasOwn(input, 'revision')) reject('编辑敕令须同时提供 id 和 revision。')
  } else if (!['list', 'forget', 'restore'].includes(action)) reject('未知的敕令操作。')
  if (action === 'forget' || action === 'restore' || (action === 'save' && Object.hasOwn(input, 'id'))) {
    keys.push('id', 'revision')
    if (!isIdentifier(id, limits.maxRequestIdChars) || !isRevision(revision)) reject('敕令标识或版本无效。')
  }
  if (!hasExactKeys(input, keys)) reject('敕令请求格式不正确。')
}

export function createSpellbook({ db, limits }: { readonly db: DatabaseSync; readonly limits: SpellbookLimits }): Spellbook {
  const spellLimits = limits.composer.spells
  const listStmt = db.prepare(`SELECT id,cmd,hint,body,category,revision,uses
    FROM spell WHERE deleted=0 ORDER BY revision DESC, rowid DESC`)
  const menuStmt = db.prepare('SELECT cmd,hint FROM spell WHERE deleted=0 ORDER BY revision DESC, rowid DESC')
  const dataVersionStmt = db.prepare('PRAGMA data_version')
  const nextRevisionStmt = db.prepare('SELECT coalesce(max(revision), 0) AS current FROM spell')
  const countActiveStmt = db.prepare('SELECT count(*) AS count FROM spell WHERE deleted=0')
  const byIdStmt = db.prepare('SELECT id,cmd,revision,deleted FROM spell WHERE id=?')
  const activeByCmdStmt = db.prepare('SELECT id FROM spell WHERE cmd=? AND deleted=0')
  const insertStmt = db.prepare(`INSERT INTO spell(id,cmd,hint,body,category,revision,uses,deleted)
    VALUES(?,?,?,?,?,?,0,0)`)
  const updateStmt = db.prepare(`UPDATE spell SET cmd=?,hint=?,body=?,category=?,revision=?
    WHERE id=? AND revision=? AND deleted=0`)
  const forgetStmt = db.prepare('UPDATE spell SET deleted=1,revision=? WHERE id=? AND revision=? AND deleted=0')
  const restoreStmt = db.prepare('UPDATE spell SET deleted=0,revision=? WHERE id=? AND revision=? AND deleted=1')
  const pruneDeletedStmt = db.prepare(`DELETE FROM spell WHERE deleted=1 AND id NOT IN (
    SELECT id FROM spell WHERE deleted=1 ORDER BY revision DESC, rowid DESC LIMIT ?
  )`)

  let cachedMenu: readonly SpellMenuEntry[] | null = null
  let cachedDataVersion = -1

  function nextRevision(): number {
    const current = Number(nextRevisionStmt.get()?.current)
    const next = current + 1
    if (!Number.isSafeInteger(current) || !Number.isSafeInteger(next) || next < 1) {
      reject('敕令版本计数异常，无法保存。')
    }
    return next
  }

  // snapshot() already checks this connection's data_version once per read.
  function menu(version = Number(dataVersionStmt.get()?.data_version)): readonly SpellMenuEntry[] {
    if (cachedMenu && version === cachedDataVersion && !db.isTransaction) return cachedMenu
    const rows = Object.freeze(menuStmt.all()
      .filter(row => !isReservedSpellCommand(row.cmd))
      .map(row => Object.freeze({ cmd: String(row.cmd), hint: String(row.hint) })))
    if (!db.isTransaction) {
      cachedMenu = rows
      cachedDataVersion = version
    }
    return rows
  }

  function list(): SpellbookListResult {
    return {
      spells: listStmt.all()
        .filter(row => !isReservedSpellCommand(row.cmd))
        .map(readSpellRow),
    }
  }

  function handle({ action, id, revision, spell }: SpellbookHandleInput): SpellbookHandleResult {
    if (action === 'list') return list()
    const restoring = action === 'restore'
    const forgetting = action === 'forget'
    if (!restoring && !forgetting && action !== 'save') reject('未知的敕令操作。')
    const current = id ? byIdStmt.get(id) : undefined
    const stale = restoring ? '撤销信息已过期，请刷新后重试。' :
      `敕令已更新，请刷新后再${forgetting ? '移除' : '保存'}。`
    if (restoring) {
      if (!current) reject('该敕令已无法撤销移除。')
      if (!current.deleted) reject('敕令已在敕令簿中。')
    } else if ((id || forgetting) && (!current || current.deleted)) reject('敕令不存在或已被移除。')
    if (current && current.revision !== revision) reject(stale)

    const next = nextRevision()
    if (forgetting) {
      if (!id || revision === undefined) reject('敕令标识或版本无效。')
      if (!forgetStmt.run(next, id, revision).changes) reject(stale)
      pruneDeletedStmt.run(spellLimits.maxEntries)
      cachedMenu = null
      return { ...list(), undo: { id, revision: next } }
    }
    if (!restoring && !spell) reject('敕令字段不完整或包含多余项。')
    const cmd = restoring ? String(current!.cmd) : spell!.cmd
    if (restoring && isReservedSpellCommand(cmd)) reject(`/${cmd} 是内置或保留命令，无法撤销。`)
    const duplicate = restoring ? `/${cmd} 已被新敕令占用，无法撤销。` : `敕令簿里已有 /${cmd} 了，换个名字吧。`
    const conflict = activeByCmdStmt.get(cmd)
    if (conflict && conflict.id !== id) reject(duplicate)
    if ((!id || restoring) && Number(countActiveStmt.get()?.count) >= spellLimits.maxEntries) {
      reject(`自定义敕令已达 ${spellLimits.maxEntries} 条上限，请先移除一条再${restoring ? '撤销' : '保存'}。`)
    }
    try {
      if (restoring) {
        if (!id || revision === undefined) reject('敕令标识或版本无效。')
        if (!restoreStmt.run(next, id, revision).changes) reject(stale)
      } else {
        const currentSpell = spell!
        const hint = currentSpell.hint.trim()
        const body = currentSpell.body.trim()
        if (!id) insertStmt.run(randomUUID(), cmd, hint, body, currentSpell.category, next)
        else {
          if (revision === undefined) reject('敕令标识或版本无效。')
          if (!updateStmt.run(cmd, hint, body, currentSpell.category, next, id, revision).changes) reject(stale)
        }
      }
    } catch (error) {
      if (isUniqueViolation(error)) reject(duplicate)
      throw error
    }
    cachedMenu = null
    return list()
  }

  return { menu, list, handle }
}
