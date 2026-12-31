/**
 * 大肥鱼 · 日记模块（Host 侧）· 本地 Markdown Provider。
 *
 * 存储约定（和设计文档一致）：
 *   - 一个日期一个 UTF-8 文件：`<directory>/YYYY-MM-DD.md`；
 *   - 正文原样保存（只统一换行符、保证末尾一个 `\n`），不自动加标题；
 *   - `overwrite=false` 用独占创建，已有文件绝不覆盖；
 *   - `overwrite=true` 先写同目录临时文件、再 rename 原子替换；
 *   - 读取不存在返回 null（由 Core 映射 DIARY_NOT_FOUND）；
 *   - 所有底层异常包装成 DIARY_STORAGE_ERROR，不把绝对路径暴露给模型。
 *
 * 这个文件是 V1 唯一的 Provider。将来接 Notion 时只需要另写一个实现
 * `write / read / list / has` 的同构对象，Tool 与 Core 不变。
 */
import { randomUUID } from 'node:crypto'
import { access, mkdir, open, readFile, readdir, rename, unlink, writeFile, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { isValidDateText } from '../../../core/modules/diary/date.ts'
import { DiaryError, alreadyExists, invalidDate, storageError } from '../../../core/modules/diary/errors.ts'
import { createDiaryModule as assembleDiary, type DiaryModuleResources } from '../../../core/modules/diary/index.ts'
import type { DiaryEntry, DiaryProvider, DiaryWriteStatus } from '../../../core/modules/diary/core.ts'

/** 严格 `YYYY-MM-DD.md` 文件名。 */
const DIARY_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.md$/

type MigrationRunner = <T>(operation: () => T | Promise<T>) => Promise<T>

export interface LocalDiaryProviderOptions {
  directory: string
  isMigrationBusy?: () => boolean
  withMigrationWrite?: MigrationRunner
  withMigrationRead?: MigrationRunner
}

export interface LocalDiaryProvider extends DiaryProvider {
  readonly directory: string
  read(date: string): Promise<{ date: string; content: string } | null>
  has(date: string): Promise<boolean>
}

export interface LocalDiaryModuleResources extends DiaryModuleResources {
  isMigrationBusy?: () => boolean
  withMigrationWrite?: MigrationRunner
  withMigrationRead?: MigrationRunner
}

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

/** 正文规范化：CRLF/CR → LF，末尾只留一个换行。 */
function normalizeContent(content: string): string {
  return String(content).replace(/\r\n?/g, '\n').replace(/\n+$/, '') + '\n'
}

const passThrough: MigrationRunner = (operation) => Promise.resolve(operation())

export function createLocalDiaryProvider({
  directory,
  isMigrationBusy = () => false,
  withMigrationWrite = passThrough,
  withMigrationRead = passThrough,
}: LocalDiaryProviderOptions): LocalDiaryProvider {
  if (typeof directory !== 'string' || directory.trim() === '') {
    throw new TypeError('local diary provider requires a directory')
  }

  let layoutReady: Promise<void> | null = null

  /** 首次使用时建目录；之后复用同一个 Promise。 */
  function ensureLayout(): Promise<void> {
    if (layoutReady === null) {
      layoutReady = mkdir(directory, { recursive: true }).then(
        () => undefined,
        (error: unknown) => {
          layoutReady = null
          throw error
        },
      )
    }
    return layoutReady
  }

  /** 文件名只由校验过的日期拼接；Core 已校验，Provider 再兜一层。 */
  function pathFor(date: string): string {
    if (!isValidDateText(date)) throw invalidDate()
    return join(directory, `${date}.md`)
  }

  async function exists(path: string): Promise<boolean> {
    try {
      await access(path)
      return true
    } catch {
      return false
    }
  }

  /** 写入某一天的日记。 */
  async function writeImpl(diary: DiaryEntry, overwrite = false): Promise<DiaryWriteStatus> {
    if (isMigrationBusy()) throw storageError('资料迁移期间暂不能写入日记')
    const date = diary && diary.date
    if (!isValidDateText(date)) throw invalidDate()
    const content = diary && typeof diary.content === 'string' ? diary.content : ''
    const path = pathFor(date)
    const text = normalizeContent(content)

    try {
      await ensureLayout()
    } catch {
      throw storageError('日记目录创建失败')
    }

    if (!overwrite) {
      let handle: FileHandle | null = null
      let created = false
      try {
        handle = await open(path, 'wx')
        created = true
        await handle.writeFile(text, 'utf8')
        return 'created'
      } catch (error) {
        if (errorCode(error) === 'EEXIST') throw alreadyExists(date)
        // 刚创建但写入失败：清掉半截文件，别留下空日记。
        if (created) {
          await unlink(path).catch(() => {})
        }
        throw storageError('日记写入失败')
      } finally {
        if (handle) {
          await handle.close().catch(() => {})
        }
      }
    }

    try {
      const existed = await exists(path)
      const temporary = join(directory, `.diary-${process.pid}-${randomUUID()}.tmp`)
      try {
        await writeFile(temporary, text, { encoding: 'utf8', flag: 'wx' })
        await rename(temporary, path)
      } catch (error) {
        await unlink(temporary).catch(() => {})
        throw error
      }
      return existed ? 'updated' : 'created'
    } catch (error) {
      if (error instanceof DiaryError) throw error
      throw storageError('日记写入失败')
    }
  }

  /** 读取某一天：不存在返回 null。 */
  async function readImpl(date: string): Promise<{ date: string; content: string } | null> {
    const path = pathFor(date)
    try {
      const content = await readFile(path, 'utf8')
      return { date, content }
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null
      throw storageError('日记读取失败')
    }
  }

  /** 列出已有日记日期（倒序、只保留合法日期文件名）。 */
  async function listImpl(limit?: number): Promise<string[]> {
    let names: string[]
    try {
      names = await readdir(directory)
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return []
      throw storageError('日记列表读取失败')
    }
    const dates: string[] = []
    for (const name of names) {
      const match = DIARY_FILE_PATTERN.exec(name)
      const day = match?.[1]
      if (!day || !isValidDateText(day)) continue
      dates.push(day)
    }
    dates.sort((left, right) => (left < right ? 1 : left > right ? -1 : 0))
    return dates.slice(0, limit)
  }

  /** 某天是否已有日记（给调用方做存在性判断）。 */
  async function hasImpl(date: string): Promise<boolean> {
    return exists(pathFor(date))
  }

  return {
    directory,
    write: (diary, overwrite = false) => withMigrationWrite(() => writeImpl(diary, overwrite)),
    read: (date) => withMigrationRead(() => readImpl(date)),
    list: (limit) => withMigrationRead(() => listImpl(limit)),
    has: (date) => withMigrationRead(() => hasImpl(date)),
  }
}

export function createDiaryModule({ resources }: { resources: LocalDiaryModuleResources }) {
  const provider = createLocalDiaryProvider({
    directory: resources.paths.diary,
    isMigrationBusy: resources.isMigrationBusy || (() => false),
    withMigrationWrite: resources.withMigrationWrite || passThrough,
    withMigrationRead: resources.withMigrationRead || passThrough,
  })
  return assembleDiary({ resources, provider })
}
