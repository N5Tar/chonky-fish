export type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

// Identify raster images before constructing a data URL or sending an ACP image.
export function imageType(bytes: Uint8Array): ImageMimeType | undefined {
  const len = bytes.length
  if (len >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
      bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png'
  if (len >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  const end = len < 12 ? len : 12
  if (end >= 8 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[end - 4] === 0x57 && bytes[end - 3] === 0x45 && bytes[end - 2] === 0x42 && bytes[end - 1] === 0x50) {
    return 'image/webp'
  }
  if (len >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
}
