// Editing uses the original name. In a picker a duplicate also needs the
// invocation ID, including when another model with that name is hidden.
export function modelDisplayNames(rows) {
  const counts = new Map()
  for (const { name } of rows) counts.set(name, (counts.get(name) || 0) + 1)
  return rows.map(row => row.name && counts.get(row.name) > 1
    ? { ...row, displayName: row.name + ' · ' + row.id }
    : row)
}
