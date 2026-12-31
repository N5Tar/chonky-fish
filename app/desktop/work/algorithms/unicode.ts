// ES2023 browser targets do not all provide String.prototype.isWellFormed.
export const isWellFormedString = (value: string): boolean => {
  for (let i = 0, len = value.length; i < len; i++) {
    const code = value.charCodeAt(i)
    if ((code & 0xf800) !== 0xd800) continue
    if (code >= 0xdc00 || i + 1 >= len || (value.charCodeAt(i + 1) & 0xfc00) !== 0xdc00) return false
    i++
  }
  return true
}
