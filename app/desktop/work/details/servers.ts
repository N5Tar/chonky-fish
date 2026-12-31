import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename, join } from 'node:path'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { reject } from '../database.ts'

const exec = promisify(execFile)
const PS_TREE_RE = /^\s*(\d+)\s+(\d+)\s+(.+)$/
const WIN_NETSTAT_RE = /^\s*TCP\s+(127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i
const LSOF_ADDR_RE = /^n(\*|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]):(\d+)$/

export interface ServerJob {
  id: string
  name: string
}

export interface ServerListener {
  pid: number
  port: number
  host: string
  name: string
  source: string
  jobId: string | undefined
  url: string
}

interface RawPort {
  pid: number
  port: number
  host: string
  name: string
}

async function collect(tool: string, args: readonly string[]): Promise<string> {
  try {
    return (await exec(tool, args, {
      timeout: DESKTOP.work.details.scanTimeoutMs,
      windowsHide: true,
      maxBuffer: DESKTOP.work.details.maxStatBytes,
    })).stdout
  } catch { return '' }
}

// Associate a listener with its process ancestry, or the inherited marker
// when its original parent has already exited. Never forward process arguments.
export async function listeners(
  threadId: string,
  agent: number,
  jobs: ReadonlyMap<number, ServerJob>,
): Promise<ServerListener[]> {
  const windows = process.platform === 'win32'
  if (windows && agent <= 1 && !jobs.size) return []
  const system = windows ? join(process.env.SystemRoot ?? '', 'System32') : ''
  const [sockets, tree] = windows ? await Promise.all([
    collect(join(system, 'netstat.exe'), ['-ano', '-p', 'tcp']),
    collect(join(system, DESKTOP.windows.workTools.shell), ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "{0} {1} {2}" -f $_.ProcessId,$_.ParentProcessId,$_.Name }']),
  ]) : await Promise.all([
    collect('/usr/sbin/lsof', ['-nP', '-a', '-u', process.getuid ? String(process.getuid()) : '', '-iTCP', '-sTCP:LISTEN', '-Fpn']),
    collect('/bin/ps', ['-axo', 'pid=,ppid=,comm=']),
  ])
  const parents = new Map<number, { parent: number; name: string }>()
  for (const line of tree.split(/\r?\n/)) {
    const match = PS_TREE_RE.exec(line)
    if (match) parents.set(Number(match[1]), { parent: Number(match[2]), name: basename(match[3]) })
  }
  const ports: RawPort[] = []
  let pid: number | undefined
  for (const line of sockets.split('\n')) {
    if (windows) {
      const row = WIN_NETSTAT_RE.exec(line)
      if (!row) continue
      pid = Number(row[3])
      const info = parents.get(pid)
      if (info && pid !== process.pid && pid !== agent && pid !== 1) {
        ports.push({ pid, port: Number(row[2]), host: row[1] === '[::1]' ? '[::1]' : 'localhost', name: info.name })
      }
      continue
    }
    if (line.startsWith('p')) pid = Number(line.slice(1))
    const match = LSOF_ADDR_RE.exec(line)
    if (!match || pid === undefined) continue
    const info = parents.get(pid)
    if (!info || pid === process.pid || pid === agent || pid === 1) continue
    ports.push({ pid, port: Number(match[2]), host: match[1] === '[::1]' ? '[::1]' : 'localhost', name: info.name })
  }
  if (!ports.length) return []
  const marked = new Set<number>()
  const candidates = [...new Set(ports.map(item => item.pid))]
  const markers = windows ? '' : await collect('/bin/ps', ['eww', '-p', candidates.join(','), '-o', 'pid=,command='])
  const token = 'CHONKYFISH_WORK_THREAD=' + threadId
  for (const line of markers.split('\n')) {
    if (line.split(' ').includes(token)) marked.add(parseInt(line, 10))
  }
  const unique = new Map<number, ServerListener>()
  for (const item of ports) {
    const seen = new Set<number>()
    let owner: number | undefined = item.pid
    while (owner !== undefined && owner > 1 && !seen.has(owner)) {
      seen.add(owner)
      if (owner === agent || jobs.has(owner)) break
      owner = parents.get(owner)?.parent
    }
    const job = owner !== undefined ? jobs.get(owner) : undefined
    if (owner !== agent && !job && !marked.has(item.pid)) continue
    unique.set(item.port, {
      ...item,
      source: job?.name || '智能体',
      jobId: job?.id,
      url: 'http://' + item.host + ':' + item.port,
    })
  }
  return [...unique.values()].sort((a, b) => a.port - b.port)
}

export async function stopListener(
  scan: () => Promise<ServerListener[]>,
  input: { pid?: unknown; port?: unknown },
  stopJob: (id: string) => void,
): Promise<Record<string, never>> {
  const server = (await scan()).find(s => s.pid === input.pid && s.port === input.port)
  if (!server) reject('该服务器已停止或已不属于当前会话。')
  if (server.jobId) stopJob(server.jobId)
  else process.kill(server.pid, 'SIGTERM')
  return {}
}
