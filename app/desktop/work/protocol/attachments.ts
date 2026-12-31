import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { DESKTOP } from '../../../../core/contracts/spec.ts'
import { decodeDraft, issuePrompt, promptText, fileName } from '../algorithms/composer.ts'
import { imageType } from '../algorithms/media.ts'
import { ProtocolError } from './rpc.ts'
import type { InlineImagePromptBlock, PromptBlock, PromptBlocksOptions } from './rpc-types.ts'

// ACP has no localImage type. Keep the path when the provider lacks image
// support, the file changed, or inlining would exhaust the JSON frame.
function inlineImage(path: string, budget: number): { readonly block: InlineImagePromptBlock; readonly bytes: number } | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || !stat.size || stat.size > budget) return
    const bytes = Buffer.alloc(stat.size)
    if (readSync(fd, bytes) !== bytes.length) return
    const mimeType = imageType(bytes)
    if (mimeType) return { block: { type: 'image', mimeType, data: bytes.toString('base64') }, bytes: bytes.byteLength }
  } catch { /* The CLI can report inaccessible local paths. */ }
  finally { if (fd !== undefined) closeSync(fd) }
}

export function promptBlocks(
  draft: string,
  provider: string | undefined,
  { attachments = true, images = false, readReply, issueTool, checkIssue }: PromptBlocksOptions = {},
): PromptBlock[] {
  const { files, issue, invalidIssue } = decodeDraft(draft)
  if (invalidIssue) throw new ProtocolError('议题引用已失效，请重新选择。')
  if (files.length && (!attachments || files.length > DESKTOP.work.composer.maxFiles)) {
    throw new ProtocolError('请检查工作台附件插件和附件数量。')
  }
  const text = promptText(draft, readReply)
  const blocks: PromptBlock[] = []
  if (text) blocks.push({ type: 'text', text })
  if (issue) {
    if (!issueTool) throw new ProtocolError('议题查询工具不可用，本次引用未发送。')
    if (!checkIssue) throw new ProtocolError('议题已失效或插件已停用，本次引用未发送。')
    try { checkIssue(issue.id) } catch { throw new ProtocolError('议题已失效或插件已停用，本次引用未发送。') }
    blocks.push({ type: 'text', text: issuePrompt(issue.id) })
  }
  let budget = DESKTOP.work.composer.maxInlineImageBytes
  for (const file of files) {
    const { path, kind } = file
    if (provider === 'codex' && kind === 'skill') blocks.push({ type: 'skill', name: fileName(file), path })
    if (kind !== 'image') continue
    if (provider === 'codex') blocks.push({ type: 'localImage', path })
    else if (images && budget > 0) {
      const image = inlineImage(path, budget)
      if (!image) continue
      budget -= image.bytes
      blocks.push(image.block)
    }
  }
  return blocks
}
