import { join } from 'node:path'
import { EPISODES } from '../../../core/contracts/spec.js'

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
