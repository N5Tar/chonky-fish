import type { IncomingMessage, ServerResponse } from 'node:http'
import { DESKTOP, ROUTES } from '../../../core/contracts/spec.ts'
import { loopbackRejection } from '../fish-runtime.ts'
import { hostI18n } from '../nav.ts'
import { renderDesktopDocument } from '../pages/ui-shell.ts'
import { workWindow } from '../work/manifest.ts'
import { modelMessage } from './errors.ts'
import { companionModels, type CompanionCodexPool, type CompanionSelectionInput, type CompanionSettingsInput } from './companion.ts'

export interface ModelConnectionsHostContext {
  readonly catalog: {
    readonly plugins: readonly { readonly id: string; readonly enabled: boolean }[]
    readonly active: readonly string[]
  }
}

export interface InstallModelConnectionsOptions {
  desktopDir: string
  resources: { readonly paths: { readonly models?: string } }
  signal: AbortSignal
  hostContext: ModelConnectionsHostContext
  peer: (id: string) => CompanionCodexPool | null | undefined
  route: (path: string, handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void, mode?: string) => void
  notice?: string
}

const JSON_CONTENT_TYPE_RE = /^application\/json\b/i

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!JSON_CONTENT_TYPE_RE.test(request.headers['content-type'] || '')) throw new Error()
  let size = 0
  const chunks: Buffer[] = []
  for await (const raw of request) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    if ((size += chunk.length) > DESKTOP.work.maxRequestBytes) throw new Error()
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
}

export function installModelConnections({
  desktopDir, resources, signal, hostContext, peer, route, notice,
}: InstallModelConnectionsOptions) {
  const enabled = (id: string): boolean =>
    !signal.aborted && hostContext.catalog.plugins.some(p => p.id === id && p.enabled)
  const models = companionModels({
    directory: desktopDir,
    modelsFile: resources.paths.models,
    signal,
    enabled: () => enabled('connections.models'),
    standalone: () => !hostContext.catalog.active.includes(workWindow.id),
    codex: () => (enabled('companion.codex') && peer('companion.codex')) || null,
  })
  route(ROUTES.models, async (request, response) => {
    const json = (status: number, body: Record<string, unknown>): void => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify(body))
    }
    try {
      const origin = request.headers.origin
      if (loopbackRejection(request) || (origin && origin !== 'http://' + request.headers.host)) {
        json(403, { ok: false })
        return
      }
      const { pathname } = new URL(request.url ?? '', 'http://127.0.0.1')
      const { method } = request
      if (method === 'GET' && pathname === ROUTES.modelsPage) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        const { t } = hostI18n(hostContext)
        const control = '<button class="cf-btn is-secondary" data-open-settings="providers">' + t('models.open') + '</button>'
        response.end(renderDesktopDocument({
          activeId: 'models', title: t('settings.section.providers'), notice, hostContext,
          bodyHtml: '<main class="cf-page" style="margin:auto">' + control + '</main>',
        }))
        return
      }
      if (method === 'GET' && pathname === ROUTES.models) {
        json(200, { ok: true, ...await models.menu() })
        return
      }
      if (method === 'PUT' && pathname === ROUTES.models) {
        const body = await readJsonBody(request)
        const data = body.selection
          ? await models.select(body.selection as CompanionSelectionInput)
          : await models.legacy(body as { providers?: unknown; activeId?: string })
        json(200, { ok: true, ...data })
        return
      }
      if (method === 'POST' && pathname === ROUTES.desktopModelSettings) {
        const body = await readJsonBody(request)
        const settingsInput: CompanionSettingsInput = {
          action: typeof body.action === 'string' ? body.action : '',
          ...(typeof body.op === 'string' && { op: body.op }),
          ...body,
        }
        const data = await models.settings(settingsInput)
        json(200, { ok: true, data })
        return
      }
      json(404, { ok: false })
    } catch (error) {
      json(409, { ok: false, message: modelMessage(error, hostI18n(hostContext).t, 'config') })
    }
  }, 'prefix')
  return models
}
