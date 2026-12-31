import { isAbsolute } from 'node:path'
import { workEpisodeTools as episodeTools } from '../../../../core/modules/memory/episode-tools.ts'
import { callJsonTool } from './turn-tool-client.ts'

function fail(error: string): void {
  process.stderr.write(JSON.stringify({ error }) + '\n')
  process.exitCode = 1
}

async function main(): Promise<void> {
  const [command, raw = '{}', extra] = process.argv.slice(2)
  if (!command || ['help', 'guide', '--help', '-h'].includes(command)) {
    for (const { function: tool } of episodeTools) {
      if (raw !== '{}' && raw !== tool.name) continue
      const fields = Object.entries(tool.parameters.properties).map(([key, value]) =>
        '  ' + key + ' (' + value.type + ') ' + (value.description || value.enum?.join('|') || ''))
      process.stdout.write([tool.name + ' ' + tool.description, ...fields].join('\n') + '\n')
    }
    return
  }
  if (!episodeTools.some(t => t.function.name === command) || extra !== undefined) return fail('FishMemory guide')
  const path = process.env.CHONKYFISH_MEMORY_SOCKET
  if (!path || !isAbsolute(path)) return fail('FishMemory requires an active turn.')
  await callJsonTool('FishMemory', path, command, raw, fail)
}
main().catch(() => fail('FishMemory is unavailable or the request failed.'))
