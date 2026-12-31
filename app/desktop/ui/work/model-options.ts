import type { ProviderModelEntry } from '../../work/algorithms/provider-settings.ts'
import { t } from '../i18n.ts'

export type ModelOptionInput = ProviderModelEntry

export interface ModelFamilyChoice {
  readonly id: string
  readonly name?: string
  readonly displayName?: string
  readonly variants: Map<string, string>
  readonly initial: string
  favorite?: boolean
  efforts: string[]
  readonly defaultEffort?: string
  readonly isDefault?: boolean
}

export type ModelChoice = ModelOptionInput | ModelFamilyChoice

export interface ModelOptionsState {
  readonly providers?: Readonly<Record<string, { readonly models?: readonly ModelOptionInput[] } | undefined>>
}

export interface ModelSelectionInput {
  readonly provider: string
  readonly model?: string
  readonly effort?: string
}

export interface SelectedModelOption {
  readonly choice: ModelChoice | undefined
  readonly level: string
  readonly name: string
}

// The menu has one row per model. agy still requires the exact invocation ID
// returned by the CLI, even when only the thought level changes.
function agyRank(id: string): number {
  switch (id) {
    case 'minimal': return 0
    case 'low': return 1
    case 'medium': return 2
    case 'high': return 3
    case 'xhigh': return 4
    case 'max': return 5
    default: return -1
  }
}

const compareEfforts = (a: string, b: string): number => agyRank(a) - agyRank(b)

function sortEfforts(variants: Map<string, string>): string[] {
  const keys: string[] = []
  let ordered = true
  let prev = -2
  for (const key of variants.keys()) {
    const rank = agyRank(key)
    if (rank < prev) ordered = false
    prev = rank
    keys.push(key)
  }
  return ordered ? keys : keys.sort(compareEfforts)
}

export const isFamilyChoice = (choice: ModelChoice | undefined): choice is ModelFamilyChoice =>
  Boolean(choice && 'variants' in choice)

export const effortLabel = (id: string): string =>
  id === 'xhigh' ? 'Extra High' : id.charAt(0).toUpperCase() + id.slice(1)

export function modelOptions(models: readonly ModelOptionInput[] = []): ModelChoice[] {
  const choices = new Map<string, ModelChoice>()
  const families: ModelFamilyChoice[] = []
  for (const item of models) {
    if (!item.familyId) {
      choices.set(item.id, item)
      continue
    }
    const existing = choices.get(item.familyId)
    let family: ModelFamilyChoice
    if (existing && 'variants' in existing) {
      family = existing
    } else {
      family = { id: item.familyId, name: item.familyName, variants: new Map(), initial: item.id, efforts: [] }
      choices.set(item.familyId, family)
      families.push(family)
    }
    if (item.favorite) family.favorite = true
    if (item.effort !== undefined) family.variants.set(item.effort, item.id)
  }
  for (const family of families) family.efforts = sortEfforts(family.variants)
  return [...choices.values()]
}

export function selectedOption(state: ModelOptionsState, thread: ModelSelectionInput): SelectedModelOption {
  const { provider, model, effort } = thread
  const models = state.providers?.[provider]?.models
  const item = models?.find(m => m.id === model)
  let choice: ModelChoice | undefined = item
  if (item?.familyId && models) {
    // Only aggregate the matching family instead of grouping and sorting the whole catalog.
    const familyId = item.familyId
    let family: ModelFamilyChoice | undefined
    for (const candidate of models) {
      if (!candidate.familyId) {
        if (candidate.id === familyId) {
          family = undefined
          choice = candidate
        }
        continue
      }
      if (candidate.familyId !== familyId) continue
      if (!family) {
        family = {
          id: familyId,
          name: candidate.familyName,
          variants: new Map(),
          initial: candidate.id,
          efforts: [],
        }
      }
      if (candidate.favorite) family.favorite = true
      if (candidate.effort !== undefined) family.variants.set(candidate.effort, candidate.id)
    }
    if (family) {
      family.efforts = sortEfforts(family.variants)
      choice = family
    }
  }
  return {
    choice,
    level: item?.effort || effort || '',
    name: choice?.displayName || choice?.name || model || t('models.followCli'),
  }
}
