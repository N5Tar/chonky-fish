import { randomUUID } from 'node:crypto'
import { isReservedSpellCommand, validateSpell } from './algorithms/spells.js'
import { validateForgeInput } from './algorithms/spell-forge.js'
import { reject } from './database.js'

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
const hasExactKeys = (value, keys) => {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every(key => Object.hasOwn(value, key))
}
const isIdentifier = (value, maxChars) =>
  typeof value === 'string' && value.length > 0 && value.length <= maxChars && /^[A-Za-z0-9_.:-]+$/.test(value)
const isRevision = value => Number.isSafeInteger(value) && value > 0
const isUniqueViolation = error =>
  error?.errcode === 2067 || /UNIQUE constraint failed/i.test(String(error?.message || ''))

/** Strict RPC shape validation before routing any spells action. */
export function validateSpellInput(input, limits) {
  const spellLimits = limits.composer.spells
  if (!isPlainObject(input) || typeof input.action !== 'string') reject('咒语请求格式不正确。')
  const { action, id, revision, spell } = input
  if (action === 'forge') {
    const { error } = validateForgeInput(input, spellLimits)
    if (error) reject(error)
    return
  }
  const keys = ['action']
  if (action === 'save') {
    keys.push('spell')
    if (!isPlainObject(spell) || !hasExactKeys(spell, ['cmd', 'hint', 'body', 'category'])) {
      reject('咒语字段不完整或包含多余项。')
    }
    const error = validateSpell(spell, spellLimits)
    if (error) reject(error)
    if (Object.hasOwn(input, 'id') !== Object.hasOwn(input, 'revision')) reject('编辑咒语须同时提供 id 和 revision。')
  } else if (!['list', 'forget', 'restore'].includes(action)) reject('未知的咒语操作。')
  if (action === 'forget' || action === 'restore' || (action === 'save' && Object.hasOwn(input, 'id'))) {
    keys.push('id', 'revision')
    if (!isIdentifier(id, limits.maxRequestIdChars) || !isRevision(revision)) reject('咒语标识或版本无效。')
  }
  if (!hasExactKeys(input, keys)) reject('咒语请求格式不正确。')
}

export function createSpellbook({ db, limits }) {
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

  let cachedMenu = null
  let cachedDataVersion = -1

  function nextRevision() {
    const current = nextRevisionStmt.get().current
    const next = current + 1
    if (!Number.isSafeInteger(current) || !Number.isSafeInteger(next) || next < 1) {
      reject('咒语版本计数异常，无法保存。')
    }
    return next
  }

  // snapshot() already checks this connection's data_version once per read.
  function menu(version = dataVersionStmt.get().data_version) {
    if (cachedMenu && version === cachedDataVersion && !db.isTransaction) return cachedMenu
    const rows = Object.freeze(menuStmt.all()
      .filter(row => !isReservedSpellCommand(row.cmd))
      .map(row => Object.freeze({ cmd: row.cmd, hint: row.hint })))
    if (!db.isTransaction) {
      cachedMenu = rows
      cachedDataVersion = version
    }
    return rows
  }

  function list() {
    return { spells: listStmt.all().filter(row => !isReservedSpellCommand(row.cmd)) }
  }

  function handle({ action, id, revision, spell }) {
    if (action === 'list') return list()
    const restoring = action === 'restore'
    const forgetting = action === 'forget'
    if (!restoring && !forgetting && action !== 'save') reject('未知的咒语操作。')
    const current = id && byIdStmt.get(id)
    const stale = restoring ? '撤销信息已过期，请刷新后重试。' :
      `咒语已更新，请刷新后再${forgetting ? '遗忘' : '保存'}。`
    if (restoring) {
      if (!current) reject('该咒语已无法撤销遗忘。')
      if (!current.deleted) reject('咒语已在魔法书中。')
    } else if ((id || forgetting) && (!current || current.deleted)) reject('咒语不存在或已被遗忘。')
    if (current && current.revision !== revision) reject(stale)

    const next = nextRevision()
    if (forgetting) {
      if (!forgetStmt.run(next, id, revision).changes) reject(stale)
      pruneDeletedStmt.run(spellLimits.maxEntries)
      cachedMenu = null
      return { ...list(), undo: { id, revision: next } }
    }
    const cmd = restoring ? current.cmd : spell.cmd
    if (restoring && isReservedSpellCommand(cmd)) reject(`/${cmd} 是内置或保留命令，无法撤销。`)
    const duplicate = restoring ? `/${cmd} 已被新咒语占用，无法撤销。` : `魔法书里已有 /${cmd} 了，换个名字吧。`
    const conflict = activeByCmdStmt.get(cmd)
    if (conflict && conflict.id !== id) reject(duplicate)
    if ((!id || restoring) && countActiveStmt.get().count >= spellLimits.maxEntries) {
      reject(`自定义咒语已达 ${spellLimits.maxEntries} 条上限，请先遗忘一条再${restoring ? '撤销' : '保存'}。`)
    }
    try {
      if (restoring) {
        if (!restoreStmt.run(next, id, revision).changes) reject(stale)
      } else {
        const fields = [cmd, spell.hint.trim(), spell.body.trim(), spell.category, next]
        if (!id) insertStmt.run(randomUUID(), ...fields)
        else if (!updateStmt.run(...fields, id, revision).changes) reject(stale)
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
