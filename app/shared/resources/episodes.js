import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EPISODES } from '../../../core/contracts/spec.js'
import { parseSkillDocument } from '../../../core/modules/memory/core.js'

// Bundled resources, independent of project files and any provider's skill registry.
let workInstructions
let companionInstructions

function loadSkill(relativePath) {
  const url = new URL('../../../' + relativePath, import.meta.url)
  const skill = parseSkillDocument(readFileSync(url, 'utf8'))
  if (!skill?.body) throw new Error('Invalid memory extraction skill: ' + relativePath)
  return skill.body
}

export function workExtractionSkill() {
  return workInstructions ??= loadSkill(EPISODES.workExtractionSkill)
}

export function companionExtractionSkill() {
  return companionInstructions ??= loadSkill(EPISODES.companionExtractionSkill)
}

// The host supplies a stable, opaque identity. Never accept an agent-provided path.
export function episodePaths(resources, ownerId) {
  if (typeof ownerId !== 'string' || !/^[a-f0-9]{32}$/.test(ownerId)) throw new Error('Invalid episode owner')
  const base = join(resources.paths.home, resources.work ? EPISODES.workRoot : EPISODES.root)
  const root = join(base, ownerId)
  return Object.freeze({
    base, root, records: join(root, EPISODES.records), index: join(root, EPISODES.index),
    control: join(root, EPISODES.control), temporary: join(root, EPISODES.temporary),
  })
}

export function residentBase(resources) {
  return join(resources.paths.home, resources.work ? EPISODES.workResidentRoot : EPISODES.residentRoot)
}

export function residentPaths(resources, ownerId) {
  if (typeof ownerId !== 'string' || !/^[a-f0-9]{32}$/.test(ownerId)) throw new Error('Invalid resident owner')
  const base = residentBase(resources)
  const root = join(base, ownerId)
  return Object.freeze({
    base, root, file: join(root, EPISODES.residentFile), temporary: join(root, EPISODES.temporary),
  })
}
