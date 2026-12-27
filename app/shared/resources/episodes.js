import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EPISODES } from '../../../core/contracts/spec.js'
import { parseSkillDocument } from '../../../core/modules/memory/core.js'

// A bundled resource, independent of project files and any provider's skill registry.
let instructions
export function workExtractionSkill() {
  if (instructions) return instructions
  const url = new URL('../../../' + EPISODES.workExtractionSkill, import.meta.url)
  const skill = parseSkillDocument(readFileSync(url, 'utf8'))
  if (!skill?.body) throw new Error('Invalid work memory extraction skill')
  instructions = skill.body
  return instructions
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
