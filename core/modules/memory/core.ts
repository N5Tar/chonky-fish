import type { SkillDocument } from './types.ts'

const FRONTMATTER = /^---\r?\nname:\s*(.+)\r?\ndescription:\s*(.+)\r?\n---\r?\n/

/**
 * 记忆技能文档的纯解析逻辑。
 */
export function parseSkillDocument(text: unknown): SkillDocument | null {
  if (typeof text !== 'string') return null
  const match = FRONTMATTER.exec(text)
  if (!match) return null
  const name = match[1].trim()
  const description = match[2].trim()
  if (!name || !description) return null
  return { name, description, content: text, body: text.slice(match[0].length).trim() }
}
