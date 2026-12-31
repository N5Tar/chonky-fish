// T3 Code's viewedImagePreviewPath and WORKSPACE_IMAGE_PREVIEW_EXTENSIONS.
// Paths from CLI tools are literal filenames, including %, # and ?.
const CONTROL_OR_BACKSLASH_RE = /[\x00-\x1f\\]/
const FILE_URL_RE = /^file:\/\//i
const ENCODED_SLASH_RE = /%2f/i
const SCHEME_UNC_OR_CTRL_RE = /^(?:[a-z][a-z\d+.-]*:|\/\/)|[\x00-\x1f\\]/i
const IMAGE_EXT_RE = /\.(?:avif|bmp|gif|ico|heic|heif|jfif|jpe?g|png|svg|tiff?|webp)$/i

export function localImagePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || CONTROL_OR_BACKSLASH_RE.test(value)) return
  let path = value.trim()
  if (FILE_URL_RE.test(path)) {
    try {
      const url = new URL(path)
      if (url.host || url.search || url.hash || ENCODED_SLASH_RE.test(url.pathname)) return
      path = decodeURIComponent(url.pathname)
    } catch { return }
  }
  if (SCHEME_UNC_OR_CTRL_RE.test(path) || !IMAGE_EXT_RE.test(path)) return
  return path
}
