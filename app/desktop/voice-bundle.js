/**
 * 桌面版语音前端打包器：
 * 打包桌面语音控制器（app/desktop/voice/bootstrap.js）并复用原 createVoiceComposerControl，
 * 在浏览器全局挂载 ChonkyFishVoiceBundle（供 page-server 的 /desktop/voice-bundle.js 使用）。
 */
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'

let cachedBundle = null

export function buildVoiceBundle({ refresh = false } = {}) {
  if (cachedBundle && !refresh) return cachedBundle
  const desktopEntry = fileURLToPath(new URL('./voice/bootstrap.js', import.meta.url))
  const composerEntry = fileURLToPath(new URL('../dsh/ui/voice/composer.js', import.meta.url))
  const contents = [
    `export { createDesktopVoiceController } from ${JSON.stringify(desktopEntry)}`,
    `export { createVoiceComposerControl } from ${JSON.stringify(composerEntry)}`,
  ].join('\n')
  const result = buildSync({
    stdin: {
      contents,
      resolveDir: dirname(desktopEntry),
      sourcefile: 'desktop-voice-bundle-entry.js',
    },
    bundle: true,
    format: 'iife',
    globalName: 'ChonkyFishVoiceBundle',
    platform: 'browser',
    target: ['chrome120'],
    define: { 'import.meta.url': 'location.href' },
    legalComments: 'none',
    write: false,
  })
  cachedBundle = result.outputFiles[0].text
  return cachedBundle
}
