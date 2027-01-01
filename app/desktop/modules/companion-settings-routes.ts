import { DESKTOP, ROUTES } from '../../../core/contracts/spec.ts'

// Strict allowlist of companion settings HTTP operations callable by the trusted
// workbench document via its native bridge (never exposing the loopback port).
export const companionSettingsRoutes = Object.freeze({
  configRead: ['GET', ROUTES.config],
  configWrite: ['PUT', ROUTES.config],
  preferencesRead: ['GET', DESKTOP.routes.preferences],
  preferencesWrite: ['PUT', DESKTOP.routes.preferences],
  localeRead: ['GET', DESKTOP.routes.locale],
  localeWrite: ['PUT', DESKTOP.routes.locale],
  voiceSettingsRead: ['GET', ROUTES.voiceSettings],
  voiceSettingsWrite: ['PUT', ROUTES.voiceSettings],
  voiceCredentialsRead: ['GET', ROUTES.voiceCredentials],
  voiceCredentialsWrite: ['PUT', ROUTES.voiceCredentials],
  voiceCapabilities: ['GET', ROUTES.voiceCapabilities],
  voicePreview: ['POST', ROUTES.voicePreview],
  storageRead: ['GET', DESKTOP.routes.storage],
  storageRefresh: ['GET', `${DESKTOP.routes.storage}?refresh=1`],
  storageAction: ['POST', DESKTOP.routes.storage],
  migrationStatus: ['GET', ROUTES.migrationStatus],
  migrationExport: ['POST', ROUTES.migrationExport],
  migrationCancel: ['POST', ROUTES.migrationImportCancel],
  migrationCommit: ['POST', ROUTES.migrationImportCommit],
} as const satisfies Readonly<Record<string, readonly [string, string]>>)
