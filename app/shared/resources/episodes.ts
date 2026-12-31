import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EPISODES } from '../../../core/contracts/spec.ts'
import { parseSkillDocument } from '../../../core/modules/memory/core.ts'

export interface EpisodeResourcesPort {
  readonly paths: { readonly home: string }
  readonly work?: boolean
}

export interface EpisodePaths {
  readonly base: string
  readonly root: string
  readonly records: string
  readonly index: string
  readonly control: string
  readonly temporary: string
}

export interface ResidentPaths {
  readonly base: string
  readonly root: string
  readonly file: string
  readonly temporary: string
}

const OWNER_ID_RE = /^[a-f0-9]{32}$/

// Bundled resources, independent of project files and any provider's skill registry.
let workInstructions: string | undefined
let companionInstructions: string | undefined

function loadSkill(relativePath: string): string {
  const url = new URL('../../../' + relativePath, import.meta.url)
  const skill = parseSkillDocument(readFileSync(url, 'utf8'))
  if (!skill?.body) throw new Error('Invalid memory extraction skill: ' + relativePath)
  return skill.body
}

export function workExtractionSkill(): string {
  return workInstructions ??= loadSkill(EPISODES.workExtractionSkill)
}

export function companionExtractionSkill(): string {
  return companionInstructions ??= loadSkill(EPISODES.companionExtractionSkill)
}

// The host supplies a stable, opaque identity. Never accept an agent-provided path.
export function episodePaths(resources: EpisodeResourcesPort, ownerId: string): Readonly<EpisodePaths> {
  if (typeof ownerId !== 'string' || !OWNER_ID_RE.test(ownerId)) throw new Error('Invalid episode owner')
  const base = join(resources.paths.home, resources.work ? EPISODES.workRoot : EPISODES.root)
  const root = join(base, ownerId)
  return Object.freeze({
    base,
    root,
    records: join(root, EPISODES.records),
    index: join(root, EPISODES.index),
    control: join(root, EPISODES.control),
    temporary: join(root, EPISODES.temporary),
  })
}

export function residentBase(resources: EpisodeResourcesPort): string {
  return join(resources.paths.home, resources.work ? EPISODES.workResidentRoot : EPISODES.residentRoot)
}

export function residentPaths(resources: EpisodeResourcesPort, ownerId: string): Readonly<ResidentPaths> {
  if (typeof ownerId !== 'string' || !OWNER_ID_RE.test(ownerId)) throw new Error('Invalid resident owner')
  const base = residentBase(resources)
  const root = join(base, ownerId)
  return Object.freeze({
    base,
    root,
    file: join(root, EPISODES.residentFile),
    temporary: join(root, EPISODES.temporary),
  })
}
