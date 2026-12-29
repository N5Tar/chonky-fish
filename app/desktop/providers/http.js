import { DESKTOP, ROUTES } from '../../../core/contracts/spec.js'
import { loopbackRejection } from '../fish-runtime.js'
import { hostI18n } from '../nav.js'
import { renderDesktopDocument } from '../ui/shell.js'
import { workWindow } from '../work/manifest.js'
import { modelMessage } from './errors.js'
import { companionModels } from './companion.js'

async function input(request) {
  if (!/^application\/json\b/i.test(request.headers['content-type'] || '')) throw new Error()
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    if ((size += chunk.length) > DESKTOP.work.maxRequestBytes) throw new Error()
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks))
}

export function installModelConnections({ desktopDir, resources, signal, hostMode, peer, route, notice }) {
  const enabled = id => !signal.aborted && hostMode.catalog.plugins.some(p => p.id === id && p.enabled)
  const models = companionModels({
    directory: desktopDir, modelsFile: resources.paths.models, signal, readOnly: hostMode.readOnly,
    enabled: () => enabled('connections.models'),
    standalone: () => !hostMode.catalog.active.includes(workWindow.id),
    codex: () => enabled('companion.codex') && peer('companion.codex') || null,
  })
  route(ROUTES.models, async (request, response) => {
    const json = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify(body))
    }
    try {
      const origin = request.headers.origin
      if (loopbackRejection(request) || (origin && origin !== 'http://' + request.headers.host)) return json(403, { ok: false })
      const { pathname } = new URL(request.url, 'http://127.0.0.1')
      const { method } = request
      if (method === 'GET' && pathname === ROUTES.modelsPage) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        const { t } = hostI18n(hostMode)
        const label = t(hostMode.readOnly ? 'models.readOnly' : 'models.open')
        const control = hostMode.readOnly ? '<p>' + label + '</p>' :
          '<button class="cf-btn is-secondary" data-open-settings="providers">' + label + '</button>'
        return response.end(renderDesktopDocument({ activeId: 'models', title: t('settings.section.providers'), notice, hostMode,
          bodyHtml: '<main class="cf-page" style="margin:auto">' + control + '</main>' }))
      }
      if (method === 'GET' && pathname === ROUTES.models) return json(200, { ok: true, ...await models.menu() })
      if (hostMode.readOnly) return json(409, { ok: false, error: 'HOSTED_BY_DSH' })
      if (method === 'PUT' && pathname === ROUTES.models) {
        const body = await input(request)
        const data = body.selection ? await models.select(body.selection) : await models.legacy(body)
        return json(200, { ok: true, ...data })
      }
      if (method === 'POST' && pathname === ROUTES.desktopModelSettings) {
        const data = await models.settings(await input(request))
        return json(200, { ok: true, data })
      }
      return json(404, { ok: false })
    } catch (error) {
      return json(409, { ok: false, message: modelMessage(error, hostI18n(hostMode).t, 'config') })
    }
  }, 'prefix')
  return models
}
