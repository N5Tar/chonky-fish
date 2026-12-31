export interface NamedModelRow {
  readonly id: string
  readonly name?: string
  readonly displayName?: string
}

// Editing uses the original name. In a picker a duplicate also needs the
// invocation ID, including when another model with that name is hidden.
export function modelDisplayNames<T extends NamedModelRow>(rows: readonly T[]): (T & { displayName?: string })[] {
  const counts = new Map<string | undefined, number>()
  let hasDup = false
  for (const { name } of rows) {
    const next = (counts.get(name) ?? 0) + 1
    counts.set(name, next)
    if (name && next > 1) hasDup = true
  }
  if (!hasDup) return rows.slice()
  return rows.map(row => row.name && (counts.get(row.name) ?? 0) > 1
    ? { ...row, displayName: row.name + ' · ' + row.id }
    : row)
}
