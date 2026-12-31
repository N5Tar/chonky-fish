import { modelDisplayNames, type NamedModelRow } from './display-names.ts'

export interface WireModelRow extends NamedModelRow {
  readonly hidden?: boolean
  readonly favorite?: boolean
}

export interface WireCatalogEntry {
  readonly driver?: string
  readonly models?: readonly (string | WireModelRow)[]
  readonly catalog?: readonly WireModelRow[]
  readonly modelRows?: readonly (string | WireModelRow)[]
  readonly sourceOrder?: readonly number[]
}

export interface WirePacket {
  readonly state?: {
    readonly providers?: Readonly<Record<string, WireCatalogEntry | undefined>>
  }
  readonly data?: {
    readonly generators?: readonly WireCatalogEntry[]
  }
}

// A v50 directory can contain 2 MiB of IDs. Repeating them as names and
// again as picker entries would overflow the native workspace pipe.
function pack(entry: WireCatalogEntry): Record<string, unknown> {
  const { catalog, models, ...meta } = entry
  const rows = (catalog ?? models ?? []) as readonly (string | WireModelRow)[]
  const modelRows = rows.map(raw => {
    const row = raw as WireModelRow
    if (row.name === row.id && !row.hidden && !row.favorite) return row.id
    const { id, name, displayName: _displayName, ...flags } = row
    return { id, ...(name !== id && { name }), ...flags }
  })
  const out: Record<string, unknown> = { ...meta, modelRows }
  if (catalog && Array.isArray(models) && models.some((id, i) => rows[i] !== undefined && (rows[i] as WireModelRow).id !== id)) {
    const indices = new Map<string, number>()
    for (let i = 0; i < rows.length; i++) indices.set((rows[i] as WireModelRow).id, i)
    out.sourceOrder = (models as readonly string[]).map(id => indices.get(id))
  }
  return out
}

function unpack(row: WireCatalogEntry): WireCatalogEntry | Record<string, unknown> {
  if (!Array.isArray(row.modelRows)) return row
  const { modelRows, sourceOrder, ...meta } = row
  const catalog = modelDisplayNames(modelRows.map(item =>
    typeof item === 'string' ? { id: item, name: item } : { name: item.id, ...item }))
  if (meta.driver === 'api') return { ...meta, models: catalog }
  const models = sourceOrder ? sourceOrder.map(i => catalog[i]!.id) : catalog.map(item => item.id)
  return { ...meta, models, catalog }
}

function isWirePacket(value: unknown): value is WirePacket {
  return typeof value === 'object' && value !== null
}

function mapCatalogs(
  packet: unknown,
  transform: (entry: WireCatalogEntry) => WireCatalogEntry | Record<string, unknown>,
): unknown {
  if (!isWirePacket(packet)) return packet
  const rawProviders = packet.state?.providers
  if (rawProviders) {
    const providers: Record<string, unknown> = {}
    for (const [id, info] of Object.entries(rawProviders)) {
      providers[id] = info?.driver === 'api' ? transform(info) : info
    }
    return { ...packet, state: { ...packet.state, providers } }
  }
  if (Array.isArray(packet.data?.generators)) {
    return { ...packet, data: { ...packet.data, generators: packet.data.generators.map(transform) } }
  }
  return packet
}

export function packCatalogs<T extends WirePacket>(packet: T): T
export function packCatalogs(packet: unknown): unknown
export function packCatalogs(packet: unknown): unknown { return mapCatalogs(packet, pack) }

export function unpackCatalogs<T extends WirePacket>(packet: T): T
export function unpackCatalogs(packet: unknown): unknown
export function unpackCatalogs(packet: unknown): unknown { return mapCatalogs(packet, unpack) }
