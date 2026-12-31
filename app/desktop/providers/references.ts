import type { DatabaseSync, SQLInputValue } from 'node:sqlite'

export type ProviderDatabase = Pick<DatabaseSync, 'prepare'>
export type SqlParams = readonly SQLInputValue[]

export interface ModelSelectionRef {
  provider: string
  model: string
  generation: string
  effort?: string
}

export interface ProviderImpact {
  companion: boolean
  threads: number
  roles: number
}

export function choice(db: ProviderDatabase, scope: string): ModelSelectionRef | boolean | null {
  const row = db.prepare('SELECT value FROM modelChoice WHERE scope=?').get(scope) as { value?: string } | undefined
  return JSON.parse(row?.value ?? 'null') as ModelSelectionRef | boolean | null
}

export function saveChoice(db: ProviderDatabase, scope: string, value: ModelSelectionRef | boolean): void {
  db.prepare('INSERT OR REPLACE INTO modelChoice VALUES(?,?)').run(scope, JSON.stringify(value))
}

// A temporarily missing CLI cache must not disable a saved reference. Record
// explicit removals separately and release them if the same ID returns.
export function updateCustomModels(
  db: ProviderDatabase,
  id: string,
  previous: readonly { readonly id: string }[],
  next: readonly { readonly id: string }[] | null,
): void {
  const scope = 'removed:' + id
  if (!next) {
    db.prepare('DELETE FROM modelReconfirm WHERE scope=?').run(scope)
    return
  }
  const before = new Set(previous.map(m => m.id))
  const after = new Set(next.map(m => m.id))
  const insert = db.prepare('INSERT OR IGNORE INTO modelReconfirm VALUES(?,?)')
  const del = db.prepare('DELETE FROM modelReconfirm WHERE scope=? AND target=?')
  for (const model of before) if (!after.has(model)) insert.run(scope, model)
  for (const model of after) if (!before.has(model)) del.run(scope, model)
}

export function removedModels(
  db: ProviderDatabase,
  id: string,
  reported: readonly { readonly id: string }[] = [],
): string[] {
  const rows = db.prepare('SELECT target FROM modelReconfirm WHERE scope=?').all('removed:' + id) as { target: string }[]
  if (!rows.length) return []
  const known = new Set(reported.map(m => m.id))
  return rows.map(row => row.target).filter(model => !known.has(model))
}

export function invalidateBindings(db: ProviderDatabase, id: string): void {
  db.prepare("INSERT OR IGNORE INTO modelReconfirm SELECT 'thread',id FROM thread WHERE coalesce(instanceId,provider)=?").run(id)
  db.prepare("INSERT OR IGNORE INTO modelReconfirm SELECT 'purpose',task FROM textTask WHERE provider=?").run(id)
}

export function impact(db: ProviderDatabase, id: string): ProviderImpact {
  const selected = choice(db, 'companion')
  const threads = db.prepare('SELECT count(*) AS n FROM thread WHERE coalesce(instanceId,provider)=?').get(id) as { n: number }
  const roles = db.prepare('SELECT count(*) AS n FROM agentRole WHERE providerId=?').get(id) as { n: number }
  return {
    companion: typeof selected === 'object' && selected !== null && selected.provider === id,
    threads: threads.n,
    roles: roles.n,
  }
}
