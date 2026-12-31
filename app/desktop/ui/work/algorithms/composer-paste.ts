// T3 Code textPaste.ts checks bytes, including multibyte clipboard text.
export interface PasteLimits {
  readonly pasteThresholdBytes: number
  readonly pastedTextFile: string
}

export function pastedTextFile(
  text: string,
  names: readonly string[],
  remaining: number,
  { pasteThresholdBytes, pastedTextFile: file }: PasteLimits,
): string | undefined {
  // Each UTF-16 code unit contributes 1–3 UTF-8 bytes (a pair contributes 4).
  // Only clipboard text near the threshold needs encoding.
  if (!text) return undefined
  if (text.length <= remaining && text.length < pasteThresholdBytes &&
    (3 * text.length < pasteThresholdBytes || new TextEncoder().encode(text).length < pasteThresholdBytes)) return undefined
  if (!names.length) return file
  const existing = new Set<string>()
  for (let i = 0; i < names.length; i++) existing.add(names[i]!.toLowerCase())
  let name = file
  for (let index = 2; existing.has(name); index++) name = file.replace(/\.txt$/, '-' + index + '.txt')
  return name
}
