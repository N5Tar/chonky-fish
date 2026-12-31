import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP } from '../../core/contracts/spec.ts'

const commonFlags = ['-Wall', '-Wextra', '-Werror', '-mmacosx-version-min=14.0']
const cFlags = ['-std=c11', '-D_DARWIN_C_SOURCE', ...commonFlags]

function compileHelper(directory, filename, source, flags) {
  const output = join(directory, filename)
  execFileSync('clang', [
    ...flags,
    '-o', output, fileURLToPath(new URL(source, import.meta.url)),
  ], { stdio: 'inherit' })
  return output
}

export function buildWorkFiles(directory) {
  return compileHelper(directory, DESKTOP.files.workFiles, './Sources/WorkFiles/main.c', cFlags)
}

export function buildWorkShell(directory) {
  return compileHelper(directory, DESKTOP.files.workShell, './Sources/WorkShell/main.c', cFlags)
}

export function buildWorkVisual(directory) {
  const theme = readFileSync(new URL('../desktop/ui/work/markdown/' + DESKTOP.files.visualTheme, import.meta.url), 'utf8')
  const preview = DESKTOP.work.visualPreview
  const settings = {
    MAX_BYTES: DESKTOP.work.visualMaxBytes,
    WIDTH: preview.width, MIN_WIDTH: preview.minWidth, MAX_WIDTH: preview.maxWidth,
    HEIGHT: preview.viewportHeight, MAX_CAPTURE_HEIGHT: preview.maxCaptureHeight,
    MESSAGES: preview.maxConsoleMessages, CHARS: preview.maxConsoleChars, TIMEOUT_MS: preview.timeoutMs,
    ORIGIN: DESKTOP.work.visualScheme + '://preview/',
    THEME: theme,
  }
  return compileHelper(directory, DESKTOP.files.workVisual, './Sources/WorkVisual/main.m', [
    '-fobjc-arc', ...commonFlags, '-framework', 'Cocoa', '-framework', 'WebKit',
    ...Object.entries(settings).map(([name, value]) => '-DCHONKYFISH_VISUAL_' + name + '=' + JSON.stringify(value)),
  ])
}
