export const choice = (db, scope) => JSON.parse(db.prepare('SELECT value FROM modelChoice WHERE scope=?').get(scope)?.value ?? 'null')
export const saveChoice = (db, scope, value) => db.prepare('INSERT OR REPLACE INTO modelChoice VALUES(?,?)').run(scope, JSON.stringify(value))

// A temporarily missing CLI cache must not disable a saved reference. Record
// explicit removals separately and release them if the same ID returns.
export function updateCustomModels(db, id, previous, next) {
  const scope = 'removed:' + id
  if (!next) return db.prepare('DELETE FROM modelReconfirm WHERE scope=?').run(scope)
  const before = new Set(previous.map(m => m.id))
  const after = new Set(next.map(m => m.id))
  for (const model of before) if (!after.has(model)) {
    db.prepare('INSERT OR IGNORE INTO modelReconfirm VALUES(?,?)').run(scope, model)
  }
  for (const model of after) if (!before.has(model)) {
    db.prepare('DELETE FROM modelReconfirm WHERE scope=? AND target=?').run(scope, model)
  }
}

export function removedModels(db, id, reported = []) {
  return db.prepare('SELECT target FROM modelReconfirm WHERE scope=?').all('removed:' + id)
    .map(row => row.target).filter(model => !reported.some(m => m.id === model))
}

export function invalidateBindings(db, id) {
  db.prepare("INSERT OR IGNORE INTO modelReconfirm SELECT 'thread',id FROM thread WHERE coalesce(instanceId,provider)=?").run(id)
  db.prepare("INSERT OR IGNORE INTO modelReconfirm SELECT 'purpose',task FROM textTask WHERE provider=?").run(id)
}

export function impact(db, id) {
  const selected = choice(db, 'companion')
  return {
    companion: selected?.provider === id,
    threads: db.prepare('SELECT count(*) AS n FROM thread WHERE coalesce(instanceId,provider)=?').get(id).n,
    roles: db.prepare('SELECT count(*) AS n FROM agentRole WHERE providerId=?').get(id).n,
  }
}
