import { connectTool } from '../tool-socket.ts'

declare const __TASK_REQUEST_BYTES__: number
declare const __TASK_RESPONSE_BYTES__: number
declare const __TASK_TIMEOUT__: number

export type ToolFailure = (error: string) => void

export async function callJsonTool(
  name: string,
  path: string,
  command: string,
  input: string,
  fail: ToolFailure,
): Promise<void> {
  if (input === '-') {
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const raw of process.stdin) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      bytes += chunk.length
      if (bytes > __TASK_REQUEST_BYTES__) return fail('Request too large.')
      chunks.push(chunk)
    }
    input = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  }
  let args: unknown
  try { args = JSON.parse(input) } catch { return fail('Expected JSON. Use - for UTF-8 stdin.') }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return fail('Expected a JSON object.')
  return callTool(name, path, command, args, fail)
}

export async function callTool(
  name: string,
  path: string,
  command: string,
  args: object,
  fail: ToolFailure,
): Promise<void> {
  const request = JSON.stringify({ command, args })
  if (Buffer.byteLength(request) > __TASK_REQUEST_BYTES__) return fail(name + ' request is too large.')
  const socket = connectTool(path)
  const timer = setTimeout(() => socket.destroy(new Error('timeout')), __TASK_TIMEOUT__)
  try {
    socket.write(request + '\n')
    const chunks: Buffer[] = []
    let size = 0
    for await (const raw of socket) {
      const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      const end = chunk.indexOf(10)
      const part = end < 0 ? chunk : chunk.subarray(0, end)
      size += part.length
      if (size > __TASK_RESPONSE_BYTES__) throw new Error(name + ' response is too large.')
      chunks.push(part)
      if (end >= 0) break
    }
    const reply: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    const ok = reply !== null && typeof reply === 'object' && 'ok' in reply && reply.ok === true
    if (!ok) {
      const error = reply !== null && typeof reply === 'object' && 'error' in reply && typeof reply.error === 'string'
        ? reply.error : name + ' request failed.'
      return fail(error)
    }
    const data = 'data' in reply ? (reply.data ?? null) : null
    process.stdout.write(JSON.stringify(data) + '\n')
  } finally { clearTimeout(timer); socket.destroy() }
}
