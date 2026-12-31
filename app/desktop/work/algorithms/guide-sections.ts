export interface GuideSection {
  readonly id: string
  readonly level: 2 | 3
  readonly title: string
  readonly content: string
}

const SECTION_IDS: ReadonlyMap<string, string> = new Map([
  ['何时派发', 'when'],
  ['任务简报', 'brief'],
  ['并行构建与验证交接', 'resources'],
  ['Rust Cargo（重点）', 'cargo'],
  ['遇锁或外部占用（含跨会话）', 'locks'],
  ['其他工具链的共享资源与并行边界', 'toolchains'],
  ['派发和收结果', 'dispatch'],
  ['运行中追加与纠偏', 'steer'],
  ['异常、停滞与恢复', 'recovery'],
  ['结果验收与集成', 'verify'],
  ['独立审查与修复', 'review'],
  ['查看或保存分工配置', 'roles'],
  ['记住角色偏好', 'remember'],
  ['查询可用提供方与模型', 'models'],
  ['命令参数格式', 'commands'],
])

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/
const HEADING_RE = /^(#{2,3})\s+(.+?)\s*$/

function fallbackId(title: string, used: ReadonlySet<string>, index: number): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `section-${index}`
  let id = slug
  let suffix = 2
  while (used.has(id)) id = `${slug}-${suffix++}`
  return id
}

export function parseGuideSections(markdown: unknown): GuideSection[] {
  const lines = String(markdown).split(/\r?\n/)
  const headings: { level: 2 | 3; title: string; start: number }[] = []
  let fence: { char: string; length: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const marker = FENCE_RE.exec(line)
    if (marker) {
      const seq = marker[1]!
      const rest = line.slice(marker[0].length)
      if (!fence) {
        if (!(seq[0] === '`' && rest.includes('`'))) fence = { char: seq[0]!, length: seq.length }
      } else if (seq[0] === fence.char && seq.length >= fence.length && rest.trim() === '') {
        fence = null
      }
      continue
    }
    if (fence) continue
    const heading = HEADING_RE.exec(line)
    if (heading) headings.push({ level: heading[1]!.length === 2 ? 2 : 3, title: heading[2]!, start: i })
  }
  const used = new Set<string>()
  return headings.map((heading, index) => {
    const preferred = SECTION_IDS.get(heading.title)
    const id = preferred && !used.has(preferred) ? preferred : fallbackId(heading.title, used, index + 1)
    used.add(id)
    let end = lines.length
    for (let next = index + 1; next < headings.length; next++) {
      if (headings[next]!.level <= heading.level) {
        end = headings[next]!.start
        break
      }
    }
    while (end > heading.start + 1 && lines[end - 1]!.trim() === '') end--
    return {
      id,
      level: heading.level,
      title: heading.title,
      content: lines.slice(heading.start, end).join('\n') + '\n',
    }
  })
}

export function formatGuideList(markdown: unknown): string {
  const sections = parseGuideSections(markdown)
  if (!sections.length) return ''
  return sections.map(section => `${'  '.repeat(section.level - 2)}${section.id}  ${section.title}`).join('\n') + '\n'
}

export function selectGuideSection(markdown: unknown, target: unknown): string | null {
  if (typeof target !== 'string' || !target) return null
  return parseGuideSections(markdown).find(section => section.id === target)?.content ?? null
}
