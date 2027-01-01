/** Isolated integration check. Requires a logged-in macOS session, never activates a visible window. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildSync } from 'esbuild'
import { DESKTOP } from '../../../core/contracts/spec.ts'
import { startPageServer } from '../../desktop/page-server.ts'
import { petBuildConfig } from '../native-plugin-config.mjs'

if (process.platform !== 'darwin') {
  console.log('SKIP macOS plugin window')
  process.exit(0)
}
const root = fileURLToPath(new URL('../../../', import.meta.url))
const src = join(root, 'app/macos/Sources/Pet')
const temp = mkdtempSync(join(realpathSync(tmpdir()), 'chonkyfish-window-'))
const home = join(temp, 'home'), data = join(temp, 'data'), dsh = join(temp, 'dsh')
const local = join(data, DESKTOP.dataDir)
const preferences = JSON.stringify({ preventIdleSleep: false })
const stateFile = join(local, DESKTOP.files.pluginState)

function run(mode) {
  execFileSync(join(temp, 'window'), [mode], {
    cwd: temp, timeout: 45000, stdio: 'inherit',
    env: {
      HOME: home, CFFIXED_USER_HOME: home, DSH_HOME: dsh, CHONKYFISH_DESKTOP_HOME: data,
      TMPDIR: temp + '/', PATH: temp + ':/usr/bin:/bin',
    },
  })
  assert.equal(existsSync(join(local, DESKTOP.files.running)), false, 'host did not drain')
  assert.equal(readFileSync(join(local, DESKTOP.files.preferences), 'utf8'), preferences)
}

try {
  mkdirSync(local, { recursive: true })
  writeFileSync(join(local, DESKTOP.files.preferences), preferences)
  writeFileSync(join(temp, 'PetBuildConfig.h'), petBuildConfig())
  buildSync({
    entryPoints: [join(root, 'core/modules/avatar/algorithms/player.ts')],
    bundle: true, platform: 'neutral', format: 'iife', globalName: 'ChonkyFishAvatar',
    outfile: join(temp, 'avatar-player.js'),
  })
  symlinkSync(join(root, 'assets/avatar/random'), join(temp, 'random'))
  execFileSync('clang', [
    '-fobjc-arc', '-Wall', '-Werror', '-mmacosx-version-min=14.0', '-I', src, '-I', temp,
    ...['Cocoa', 'WebKit', 'QuartzCore', 'JavaScriptCore', 'IOKit', 'Intents', 'CoreGraphics', 'ImageIO', 'UniformTypeIdentifiers', 'QuickLookUI', 'AVFoundation', 'Speech', 'Accelerate', 'Security', 'LocalAuthentication'].flatMap(name => ['-framework', name]),
    '-larchive', join(src, 'WorkPreviewOffice.m'),
    '-o', join(temp, 'window'), join(root, 'app/macos/tests/plugin-window.m'),
    ...['WorkWindow', 'WorkApplicationIcon', 'WorkTerminal', 'WorkTabMenu', 'WorkBrowser', 'WorkMiniPlayer', 'WorkComposer', 'WorkDetails', 'PanelAppearance', 'PanelWelcome', 'WorkDictation', 'CompanionVoice', 'SpeakerProfile', 'SpeakerWorkerSession', 'SpeakerAudioCapture', 'WorkFilePanel', 'WorkPreviewFiles', 'WorkVisualStore', 'WorkHostProcess', 'PetWindow', 'PetBubbleController', 'PetView', 'PetQuickInputView', 'PetSpeechBubbleView',
      'PetPowerGuard', 'PetHostProcess', 'PetOverlayLayout', 'PetChatClient'].map(name => join(src, name + '.m')),
  ], { stdio: 'inherit' })

  writeFileSync(stateFile, JSON.stringify({ schema: DESKTOP.plugins.schema, revision: 'fresh', selection: {} }))
  run('management')
  run('restart')
  const host = await startPageServer({ homeRoot: data })
  try {
    for (const id of ['desktop.preferences', 'companion.state', 'companion.persona', 'companion.chat', 'pet.quick-chat']) {
      host.setEnabled({ id, enabled: true, revision: host.catalog.revision })
    }
  } finally {
    await host.close()
  }
  run('chat')
  assert.equal(existsSync(dsh), false)
  console.log('PASS macOS plugin window, restart, active chat without home and drain')

} finally {
  rmSync(temp, { recursive: true, force: true })
}
