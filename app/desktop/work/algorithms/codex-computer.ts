// Adapted from T3 Code's toolActivity, CodexToolPresentation and
// CodexMcpElicitation. See app/desktop/ui/work/T3-LICENSE.txt.
import { appIdentifier } from './step.ts'
import type { CuaPreviousProjection } from '../../../../core/modules/cua/registry.ts'
import { cuaRegistry } from '../../../../core/modules/cua/registry.ts'

export interface CodexComputerLimits {
  readonly maxAppIdentifierChars: number
}

export interface CodexComputerProjection {
  readonly kind: 'computer' | 'web'
  readonly title: string
  readonly summary: string
  readonly appId?: string
}

export interface CodexComputerAccessResult {
  readonly action: 'accept'
  readonly content: Record<string, string | false>
}

interface ComputerItem {
  readonly server?: unknown
  readonly namespace?: unknown
  readonly tool?: unknown
  readonly arguments?: unknown
  readonly appContext?: unknown
  readonly result?: unknown
}

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const asObj = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const SKY_REPL_RE = /\bsky\s*\.|["']@oai\/sky["']/u
const appNames = new Map<string, string>(Object.entries({
  'com.apple.finder': 'Finder', 'com.apple.safari': 'Safari', 'com.google.chrome': 'Chrome',
  'com.microsoft.edgemac': 'Microsoft Edge', 'org.mozilla.firefox': 'Firefox', 'company.thebrowser.browser': 'Arc',
}))

export const isComputerServer = (name: unknown): boolean =>
  name === 'cua_repl' || name === 'computer-use' || name === 'unified-computer-use'

export function projectComputer(
  item: ComputerItem,
  previous: CuaPreviousProjection | null | undefined,
  limits: CodexComputerLimits,
): CodexComputerProjection | undefined {
  const cua = cuaRegistry.projectCall(item, previous, limits)
  if (cua) return cua
  const result = asObj(item.result)
  const meta = asObj(result?._meta)
  const surface = asObj(meta?.['codex/toolSurface'])
  const server = text(item.server || item.namespace).replace(/^mcp__|__$/g, '')
  const tool = text(item.tool).replace(/^mcp__/, '').replace('__', '.')
  const name = server && !tool.includes('.') ? server + '.' + tool : tool
  const args = asObj(item.arguments)
  const appContext = asObj(item.appContext)
  const repl = isComputerServer(server) || isComputerServer(name.split('.')[0]) ||
    ((name === 'node_repl.js' || name === 'js') && SKY_REPL_RE.test(text(args?.code)))
  const retained = previous?.kind === 'computer' || previous?.kind === 'web' ? previous : undefined
  const summary = text(args?.title) || retained?.summary || text(appContext?.actionName)
  // The unified REPL also drives browsers. A completed surface wins over
  // the preliminary classification, including on a reused item id.
  if (surface?.kind === 'browserUse' || (!surface && retained?.kind === 'web')) {
    return {
      kind: 'web',
      title: text(appContext?.appName) || text(surface?.browserFamily) || (retained?.kind === 'web' && retained.title) || '浏览器',
      summary,
    }
  }
  if (surface?.kind !== 'computerUse' && !repl && !retained) return
  const app = asObj(surface?.app)
  const appId = app
    ? (app.kind === 'appId' ? (appIdentifier(app.appId, limits) as string | undefined) : undefined)
    : retained?.appId
  const title = text(appContext?.appName) || text(args?.appName) || text(args?.application) || text(args?.app) ||
    (app?.kind === 'displayName' && text(app.displayName)) || (appId ? appNames.get(appId.toLowerCase()) : undefined) ||
    retained?.title || 'Computer Use'
  return { kind: 'computer', title, summary, appId }
}

// T3's full-access response acknowledges this invocation only. Do not
// request persistence, guess a user input or treat a URL as a confirmation.
const once = /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i
const persistence = /session|always|permanent|forever|persistent/i

export function computerAccess(params: { readonly mode?: unknown; readonly requestedSchema?: unknown }): CodexComputerAccessResult | undefined {
  const schema = asRecord(params.requestedSchema)
  if (params.mode !== 'form' || schema?.type !== 'object' ||
      (schema.required != null && !Array.isArray(schema.required)) ||
      (schema.properties != null && (typeof schema.properties !== 'object' || Array.isArray(schema.properties)))) return
  const props = asRecord(schema.properties)
  const entries: [string, string | false][] = []
  if (props) {
    for (const [key, rawField] of Object.entries(props)) {
      const field = asObj(rawField)
      if (!field) return
      if (field.type === 'boolean' && (key.toLowerCase() === 'persist' ||
          [key, field.title, field.description].some(value => persistence.test(text(value))))) {
        entries.push([key, false])
        continue
      }
      const values: unknown = Array.isArray(field.oneOf)
        ? field.oneOf.map(option => asObj(option)?.const)
        : field.enum
      if (!Array.isArray(values) || (field.type != null && field.type !== 'string')) return
      const choice: unknown = values.find(value => once.test(text(value)))
      if (typeof choice !== 'string' || !choice) return
      entries.push([key, choice])
    }
  }
  const content: Record<string, string | false> = Object.fromEntries(entries)
  if (Array.isArray(schema.required) && schema.required.some(key => typeof key !== 'string' || !Object.hasOwn(content, key))) return
  return { action: 'accept', content }
}
