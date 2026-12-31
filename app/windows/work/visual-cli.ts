import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, lstatSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DESKTOP } from '../../../core/contracts/spec.ts'

const { work } = DESKTOP
const utf8 = new TextDecoder('utf8', { fatal: true })
const ENV_KEYS = [
  'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramData',
] as const
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

interface VisualOutput {
  readonly published?: true
  readonly screenshotPath?: string
  readonly height?: unknown
  readonly consoleMessages?: unknown
}

async function main(): Promise<VisualOutput> {
  const [action, input, extra] = process.argv.slice(2)
  const root = process.env.CHONKYFISH_VISUAL_DIR
  if ((action !== 'render' && action !== 'preview') || !input || extra || !root || !isAbsolute(root) ||
      realpathSync.native(root) !== root || !lstatSync(root).isDirectory()) throw new Error()
  const source: AsyncIterable<unknown> = input === '-' ? process.stdin : createReadStream(resolve(input))
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const raw of source) {
    if (!(raw instanceof Uint8Array) && typeof raw !== 'string') throw new Error()
    const chunk: Uint8Array = typeof raw === 'string' ? Buffer.from(raw) : raw
    if ((size += chunk.length) > work.visualMaxBytes) throw new Error()
    chunks.push(chunk)
  }
  const html = utf8.decode(Buffer.concat(chunks))
  if (!html.trim() || html.includes('\0')) throw new Error()
  if (action === 'render') {
    writeFileSync(join(root, randomUUID() + '.html'), html, { flag: 'wx' })
    return { published: true }
  }
  const app = join(dirname(process.execPath), DESKTOP.windows.workTools.app)
  const env: NodeJS.ProcessEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]))
  const result = await new Promise<string>((ok, fail) => {
    const child = execFile(app, ['--visual-preview'], {
      windowsHide: true, timeout: work.visualPreview.timeoutMs,
      maxBuffer: work.maxImageBytes * 2, cwd: dirname(app), env,
    }, (error, stdout) => error ? fail(error) : ok(stdout))
    if (!child.stdin) return fail(new Error())
    child.stdin.on('error', fail)
    child.stdin.end(html)
  })
  const parsed: unknown = JSON.parse(result)
  if (!isRecord(parsed) || typeof parsed.png !== 'string') throw new Error()
  const screenshotPath = join(root, randomUUID() + '.png')
  writeFileSync(screenshotPath, Buffer.from(parsed.png, 'base64'), { flag: 'wx' })
  return { screenshotPath, height: parsed.height, consoleMessages: parsed.consoleMessages }
}

main().then(value => console.log(JSON.stringify(value)), () => {
  console.error('FishVisual preview or render failed. Check the HTML and current work turn.')
  process.exitCode = 1
})
