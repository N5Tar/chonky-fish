import { modelDisplayNames } from './display-names.js'

// A v50 directory can contain 2 MiB of IDs. Repeating them as names and
// again as picker entries would overflow the native workspace pipe.
function pack({ catalog, models, ...meta }) {
  const rows = catalog ?? models
  const modelRows = rows.map(({ id, name, displayName, ...flags }) =>
    name === id && !flags.hidden && !flags.favorite ? id : { id, ...(name !== id && { name }), ...flags })
  if (catalog && models.some((id, i) => rows[i].id !== id)) {
    const indices = new Map(rows.map(({ id }, i) => [id, i]))
    meta.sourceOrder = models.map(id => indices.get(id))
  }
  return { ...meta, modelRows }
}

function unpack(row) {
  if (!Array.isArray(row.modelRows)) return row
  const { modelRows, sourceOrder, ...meta } = row
  const catalog = modelDisplayNames(modelRows.map(item =>
    typeof item === 'string' ? { id: item, name: item } : { name: item.id, ...item }))
  if (meta.driver === 'api') return { ...meta, models: catalog }
  const models = sourceOrder ? sourceOrder.map(i => catalog[i].id) : catalog.map(item => item.id)
  return { ...meta, models, catalog }
}

function mapCatalogs(packet, transform) {
  if (packet?.state?.providers) {
    const { state } = packet
    const providers = Object.fromEntries(Object.entries(state.providers).map(([id, info]) =>
      [id, info?.driver === 'api' ? transform(info) : info]))
    return { ...packet, state: { ...state, providers } }
  }
  if (Array.isArray(packet?.data?.generators)) {
    return { ...packet, data: { ...packet.data, generators: packet.data.generators.map(transform) } }
  }
  return packet
}

export const packCatalogs = packet => mapCatalogs(packet, pack)
export const unpackCatalogs = packet => mapCatalogs(packet, unpack)
