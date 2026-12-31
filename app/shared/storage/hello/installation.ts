import type { Stats } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { initialHelloState, type HelloAbsDraft } from '../../../../core/modules/hello/schema.ts'
import { createHelloRepository } from './repository.ts'

export interface HelloInstallationResources {
  readonly paths: Readonly<Record<string, string>> & { readonly hello: string }
  readonly spec: {
    readonly DEFAULT_CONFIG: {
      readonly abs: HelloAbsDraft
    }
  }
}

export interface InitializeHelloInstallationOptions {
  resources: HelloInstallationResources
  syncDirectory?: (dir: string) => Promise<void>
}

const LEGACY_DRAFT_KEYS = [
  'state',
  'diary',
  'skills',
  'personalProfile',
  'workspace',
  'perceptionPreferences',
  'socialConfig',
  'socialBindings',
  'socialPeerBindings',
] as const

const EXISTING_INSTALL_KEYS = [
  'config',
  'state',
  'proactive',
  'tasks',
  'abs',
  'skills',
  'diary',
  'personalProfile',
  'perceptionPreferences',
  'social',
  'workspace',
] as const

function errorCode(error: unknown): string | undefined {
  return error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

async function hasData(path: string): Promise<boolean> {
  let info: Stats
  try {
    info = await lstat(path)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false
    throw error
  }
  // A link or special entry is pre-existing data; never follow it or classify
  // it as a clean install. Empty directories alone are not evidence.
  if (!info.isDirectory()) return true
  for (const name of await readdir(path)) {
    if (await hasData(join(path, name))) return true
  }
  return false
}

// Called before ensureLayout or any background module creates default files.
// Persist the new-install draft first, so a restart before opening the UI cannot
// mistake those generated files for evidence of an existing installation.
export async function initializeHelloInstallation({ resources, syncDirectory }: InitializeHelloInstallationOptions): Promise<boolean> {
  const store = createHelloRepository({ path: resources.paths.hello, syncDirectory })
  const state = await store.read()
  if (state) {
    if (state.installationVersion === 1) return state.entryKind === 'existing'
    // Old clients let users bypass onboarding. Do not trap those users on
    // upgrade, but never retire an actual interrupted setup operation.
    if (
      state.entryKind === 'new' &&
      state.status === 'draft' &&
      !state.operations.some((op) => op.status === 'applying' || op.status === 'partial')
    ) {
      for (const key of LEGACY_DRAFT_KEYS) {
        const target = resources.paths[key]
        if (target && await hasData(target)) {
          state.entryKind = 'existing'
          break
        }
      }
    }
    const revision = state.revision
    state.installationVersion = 1
    state.revision += 1
    await store.write(state, revision)
    return state.entryKind === 'existing'
  }
  for (const key of EXISTING_INSTALL_KEYS) {
    const target = resources.paths[key]
    if (target && await hasData(target)) return true
  }
  await store.write(initialHelloState({ abs: resources.spec.DEFAULT_CONFIG.abs }), null)
  return false
}
