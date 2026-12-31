/**
 * Windows 平台实现。
 *
 * 目录持久化：显式「不做目录 fsync」。
 * Windows 的 fsync 对应 FlushFileBuffers，只对文件句柄有效；对目录句柄调用会得到
 * EPERM / EISDIR / EINVAL（libuv 层），所以这里不是「尝试后吞掉错误」，而是根本不尝试。
 * 契约差异：
 * - 仍然保证「不读到半个文件」：临时文件先写入并 fsync，再原子 rename。
 * - 不保证「重命名后的目录项已落盘」：NTFS 上文件内容已刷盘，目录项由文件系统自行提交。
 * 需要更强的崩溃一致性时，不能靠目录 fsync，要改成单文件 append-only journal。
 *
 * 路径归属：分隔符 '\\' 与 '/' 都接受，大小写不敏感（NTFS 默认行为），并识别盘符。
 * 只在绝对路径上使用；调用方负责 resolve。
 */
export const name = 'win32'
export const directorySync = false
export const caseInsensitivePaths = true

export interface Win32Platform {
  readonly name: 'win32'
  readonly directorySync: false
  readonly caseInsensitivePaths: true
  isWithin(root: string, target: string): boolean
  isSamePath(left: string, right: string): boolean
  syncDirectory(directory?: string): Promise<void>
}

const foldSlice = (value: string, end: number): string =>
  (end === value.length ? value : value.slice(0, end)).replace(/\//g, '\\').toLowerCase()

function trimTrailingSeparators(value: string): number {
  let end = value.length
  while (end > 0) {
    const code = value.charCodeAt(end - 1)
    if (code !== 47 && code !== 92) break
    end--
  }
  return end
}

const normAscii = (code: number): number =>
  code === 47 ? 92 : code >= 65 && code <= 90 ? code + 32 : code

function isAsciiSlice(value: string, end: number): boolean {
  for (let i = 0; i < end; i++) {
    if (value.charCodeAt(i) >= 128) return false
  }
  return true
}

function isWithinFolded(root: string, baseEnd: number, target: string, fullEnd: number): boolean {
  const base = foldSlice(root, baseEnd)
  const full = foldSlice(target, fullEnd)
  if (!base || !full) return false
  // Prefix must end on a separator boundary so C:\fish does not own C:\fishy.
  return full.length > base.length && full.startsWith(base + '\\')
}

function isSameFolded(left: string, baseEnd: number, right: string, otherEnd: number): boolean {
  const base = foldSlice(left, baseEnd)
  return base.length > 0 && base === foldSlice(right, otherEnd)
}

/** Windows 路径归属：绝对路径、已 resolve；不同盘符直接判否。 */
export function isWithin(root: string, target: string): boolean {
  const baseEnd = trimTrailingSeparators(root)
  const fullEnd = trimTrailingSeparators(target)
  if (baseEnd === 0 || fullEnd === 0) return false
  if (fullEnd <= baseEnd) {
    return isAsciiSlice(root, baseEnd) && isAsciiSlice(target, fullEnd)
      ? false
      : isWithinFolded(root, baseEnd, target, fullEnd)
  }
  const sep = target.charCodeAt(baseEnd)
  if (sep >= 128) return isWithinFolded(root, baseEnd, target, fullEnd)
  for (let i = 0; i < baseEnd; i++) {
    const c1 = root.charCodeAt(i)
    const c2 = target.charCodeAt(i)
    if ((c1 | c2) >= 128) {
      if (c1 === c2 && c1 !== 0x03a3) continue
      return isWithinFolded(root, baseEnd, target, fullEnd)
    }
    if (normAscii(c1) !== normAscii(c2)) return false
  }
  return sep === 47 || sep === 92
}

export function isSamePath(left: string, right: string): boolean {
  const baseEnd = trimTrailingSeparators(left)
  const otherEnd = trimTrailingSeparators(right)
  if (baseEnd === 0) return false
  if (baseEnd !== otherEnd) {
    return isAsciiSlice(left, baseEnd) && isAsciiSlice(right, otherEnd)
      ? false
      : isSameFolded(left, baseEnd, right, otherEnd)
  }
  for (let i = 0; i < baseEnd; i++) {
    const c1 = left.charCodeAt(i)
    const c2 = right.charCodeAt(i)
    if ((c1 | c2) >= 128) {
      if (c1 === c2 && c1 !== 0x03a3) continue
      return isSameFolded(left, baseEnd, right, otherEnd)
    }
    if (normAscii(c1) !== normAscii(c2)) return false
  }
  return true
}

export function createWin32Platform(): Win32Platform {
  return {
    name,
    directorySync,
    caseInsensitivePaths,
    isWithin,
    isSamePath,
    /** Windows cannot flush a directory handle; file data was already synced. */
    async syncDirectory(): Promise<void> {
      /* intentionally empty: see the durability note above */
    },
  }
}

export const win32Platform: Win32Platform = createWin32Platform()
