import { LIMITS } from '../../../../core/contracts/spec.js'
import { readStreamBytes } from '../../http/json-body.js'

const codes = { INVALID_ARCHIVE: 400, UNSUPPORTED_VERSION: 409, LIMIT_EXCEEDED: 413, UNSAFE_PATH: 400, INVALID_DATA: 400, MIGRATION_BUSY: 409, STALE_TARGET: 409, BACKUP_FAILED: 500, IMPORT_FAILED: 500, RECOVERY_REQUIRED: 503, NOT_FOUND: 404 }
const resultError = error => ({ status: codes[error?.code] || 500, code: codes[error?.code] ? error.code : 'MIGRATION_FAILED' })
const send = (response, status, data) => {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  response.end(JSON.stringify(data))
}
const fail = (response, status, code) => send(response, status, { ok: false, error: { code } })
function authorize(request, response, connection) {
  const rejection = connection.requestRejection(request)
  if (rejection === undefined) return true
  fail(response, rejection, rejection === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN')
  return false
}
async function body(request, max) {
  const declared = request.headers?.['content-length']
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > max)) throw Object.assign(new Error(), { code: 'LIMIT_EXCEEDED' })
  return readStreamBytes(request, max, { onLimit: 'stop', tooLargeError: () => Object.assign(new Error(), { code: 'LIMIT_EXCEEDED' }) })
}
async function jsonBody(req, max = 4096) {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i.test(req.headers['content-type'] || '')) throw Object.assign(new Error(), { code: 'UNSUPPORTED_MEDIA_TYPE' })
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await body(req, max))) } catch (error) { if (error.code) throw error; throw Object.assign(new Error(), { code: 'INVALID_DATA' }) }
}
const queryId = req => new URL(req.url, 'http://local').searchParams.get('id')
async function readPayloadId(req, res) {
  const payload = await jsonBody(req)
  if (!payload || typeof payload.id !== 'string' || Object.keys(payload).some(key => key !== 'id')) {
    fail(res, 400, 'INVALID_ARGUMENT')
    return null
  }
  return payload.id
}

export function registerMigrationRoutes(ports, { service, resources, ready, isClosed }) {
  const routes = resources.routes
  const connection = ports.connection
  if (!connection || typeof connection.requestRejection !== 'function') throw new Error('Connection request authentication is required for migration routes')
  const regs = []
  const register = (path, handler, { checkClosed = true } = {}) => regs.push(ports.webServer.register({
    kind: 'exact', path,
    async handler(req, res) {
      if (!authorize(req, res, connection)) return
      try {
        await ready
        if (checkClosed && isClosed()) return fail(res, 503, 'UNAVAILABLE')
        await handler(req, res)
      } catch (e) { const out = resultError(e); fail(res, out.status, out.code) }
    },
  }))
  register(routes.migrationExport, async (req, res) => {
    if (req.method === 'POST') return send(res, 200, { ok: true, data: await service.prepareExport() })
    if (req.method !== 'GET') return fail(res, 405, 'METHOD_NOT_ALLOWED')
    const archive = await service.download(queryId(req))
    res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': 'attachment; filename="chonkyfish.fishpack"', 'content-length': archive.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end(archive)
  })
  register(routes.migrationImportInspect, async (req, res) => {
    if (req.method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED')
    if (req.headers['content-type'] !== 'application/zip' && req.headers['content-type'] !== 'application/octet-stream') return fail(res, 415, 'UNSUPPORTED_MEDIA_TYPE')
    send(res, 200, { ok: true, data: await service.inspect(await body(req, LIMITS.migrationArchiveBytes)) })
  })
  register(routes.migrationImportCommit, async (req, res) => {
    if (req.method === 'GET') return send(res, 200, { ok: true, data: await service.status(queryId(req)) })
    if (req.method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED')
    const id = await readPayloadId(req, res)
    if (id !== null) send(res, 200, { ok: true, data: await service.commit(id) })
  })
  register(routes.migrationImportCancel, async (req, res) => {
    if (req.method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED')
    const id = await readPayloadId(req, res)
    if (id !== null) send(res, 200, { ok: true, data: await service.cancel(id) })
  }, { checkClosed: false })
  regs.push(ports.webServer.register({ kind: 'exact', path: routes.migrationStatus, async handler(req, res) {
    if (!authorize(req, res, connection)) return
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'METHOD_NOT_ALLOWED')
    try { await ready; send(res, 200, { ok: true, data: await service.status(queryId(req)) }) }
    catch (e) { const out = resultError(e); fail(res, out.status, out.code) }
  } }))
  return () => regs.reverse().forEach(dispose => { try { dispose() } catch {} })
}
