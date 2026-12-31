import { isAbsolute } from 'node:path'
import { shellInstructions } from '../tool-socket.ts'
import { panelCommands, panelInstructions } from '../details/panel-tool.ts'
import { callJsonTool } from './turn-tool-client.ts'

const panelCommandSet: ReadonlySet<string> = new Set(panelCommands)

function fail(error: string): void {
  process.stderr.write(JSON.stringify({ error }) + '\n')
  process.exitCode = 1
}

async function main(): Promise<void> {
  const [command, raw = '{}', extra] = process.argv.slice(2)
  if (!command || ['help', 'guide', '--help', '-h'].includes(command)) {
    process.stdout.write(shellInstructions(panelInstructions) + '\n' +
      'scripts.create {"name":"Build","command":"npm run build","icon":"build"}\n' +
      'scripts.update {"id":"...","name":"New name"} (partial update, optional fields: command, icon, shortcut)\n' +
      'scripts.delete / scripts.run / jobs.logs / jobs.stop {"id":"..."}\n' +
      'Use script IDs for scripts and job IDs for jobs. List commands take no arguments.\n')
    return
  }
  if (!panelCommandSet.has(command) || extra !== undefined) return fail('Expected FishPanel command and one JSON object.')
  const path = process.env.CHONKYFISH_PANEL_SOCKET
  if (!path || !isAbsolute(path)) return fail('FishPanel requires an authorized active turn.')
  await callJsonTool('FishPanel', path, command, raw, fail)
}
main().catch(() => fail('FishPanel is unavailable or the request failed.'))
