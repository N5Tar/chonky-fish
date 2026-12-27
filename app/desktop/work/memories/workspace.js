import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DESKTOP } from '../../../../core/contracts/spec.js'
import {
  inspectPrivateDirectory,
  inspectPrivateFile,
  readPrivateFile,
} from '../../../shared/platform/private-fs.js'
import { redactSecrets } from '../../../shared/adapters/memory/algorithms/redact.js'

const files = DESKTOP.files.workMemoryFiles
const limits = DESKTOP.work.memories
const entryStat = path => lstatSync(path, { throwIfNoEntry: false })
const fail = () => { throw new Error('工作台记忆目录不可用。') }
const stripControls = value => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\r\n?/g, '\n')

function ensureDirectories(desktopDir, { create = true } = {}) {
  if (typeof desktopDir !== 'string' || !desktopDir) fail()
  const desktop = entryStat(desktopDir)
  if (!desktop || !desktop.isDirectory() || desktop.isSymbolicLink()) fail()
  const work = join(desktopDir, DESKTOP.files.workDirectory)
  if (!create && !entryStat(work)) return null
  inspectPrivateDirectory(work, { create })
  const basePath = join(work, DESKTOP.files.workMemories)
  if (!create && !entryStat(basePath)) return null
  inspectPrivateDirectory(basePath, { create })
  return basePath
}

function atomicWrite(path, value) {
  inspectPrivateDirectory(dirname(path))
  const temporary = join(dirname(path), files.temporaryPrefix + randomUUID() + '-' + basename(path))
  let fd
  try {
    fd = openSync(temporary, 'wx', 0o600)
    writeFileSync(fd, value, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    if (entryStat(path)) inspectPrivateFile(path)
    renameSync(temporary, path)
    inspectPrivateFile(path)
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    try { unlinkSync(temporary) } catch { /* The temporary may already have been renamed. */ }
    throw error
  }
}

// Explicit role preferences are separate from conversation memory.
export function memoryWorkspace(desktopDir, options) {
  const basePath = ensureDirectories(desktopDir, options)
  if (!basePath) return null
  const handbookDirectory = join(basePath, limits.roleHandbooksDirectory)
  const validRoleId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(value)
  const validProjectId = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value)
  const handbookPath = roleId => join(handbookDirectory, roleId, 'AGENTS.md')
  const projectPath = (roleId, projectId) => join(handbookDirectory, roleId, 'projects',
    createHash('sha256').update(projectId).digest('hex') + '-preference.md')

  function readHandbookFile(path) {
    if (!entryStat(path)) return ''
    inspectPrivateFile(path)
    const content = readPrivateFile(path, limits.maxRoleHandbookBytes)
    return content.endsWith('\n') ? content : content + '\n'
  }

  function writeHandbookFile(path, content, roleId, projectScoped = false) {
    if (Buffer.byteLength(content) > limits.maxRoleHandbookBytes) throw new Error('角色手册内容超出上限。')
    if (entryStat(path)) {
      inspectPrivateFile(path)
      if (readFileSync(path, 'utf8') === content) return false
    }
    inspectPrivateDirectory(handbookDirectory, { create: true })
    const roleDirectory = join(handbookDirectory, roleId)
    inspectPrivateDirectory(roleDirectory, { create: true })
    if (projectScoped) inspectPrivateDirectory(join(roleDirectory, 'projects'), { create: true })
    atomicWrite(path, content)
    return true
  }

  function readRoleHandbook(roleId, projectId) {
    if (!validRoleId(roleId) || (projectId != null && !validProjectId(projectId))) throw new Error('角色或项目标识无效。')
    const common = readHandbookFile(handbookPath(roleId))
    if (projectId == null) return common
    const preference = readHandbookFile(projectPath(roleId, projectId))
    return [common, preference].filter(Boolean).join('\n')
  }

  function rememberRolePreference(input) {
    const { roleId, projectId, preference, topic } = input ?? {}
    if (!validRoleId(roleId) || (projectId != null && !validProjectId(projectId)) ||
        typeof topic !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(topic) ||
        typeof preference !== 'string' || !preference.isWellFormed() || !preference.trim() ||
        /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(preference)) throw new Error('角色偏好内容无效。')
    const clean = redactSecrets(stripControls(preference)).replace(/\s+/g, ' ').trim()
    if (!clean || Buffer.byteLength(clean) > limits.maxRoleHandbookBytes) throw new Error('角色偏好内容无效。')
    const path = projectId == null ? handbookPath(roleId) : projectPath(roleId, projectId)
    const title = projectId == null ? '# 角色工作手册\n\n## 通用偏好\n' : '# 项目工作手册\n\n## 明确偏好\n'
    const current = readHandbookFile(path)
    const values = new Map()
    if (current.startsWith(title)) for (const line of current.slice(title.length).split('\n').filter(Boolean)) {
      const match = /^- \[([a-z0-9][a-z0-9-]{0,47})\] (.*)$/.exec(line)
      if (match) values.set(match[1], match[2])
      else if (line.startsWith('- ')) values.set('general', line.slice(2))
    }
    values.set(topic, clean)
    const next = title + [...values].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => '- [' + key + '] ' + value).join('\n') + '\n'
    if (current === next) return false
    return writeHandbookFile(path, next, roleId, projectId != null)
  }

  function removeRoleHandbook(roleId) {
    if (!validRoleId(roleId)) throw new Error('角色标识无效。')
    if (!entryStat(handbookDirectory)) return false
    inspectPrivateDirectory(handbookDirectory)
    const directory = join(handbookDirectory, roleId)
    if (!entryStat(directory)) return false
    inspectPrivateDirectory(directory)
    rmSync(directory, { recursive: true })
    return true
  }

  return { readRoleHandbook, rememberRolePreference, removeRoleHandbook }
}
