// Adapted from T3 Code's workEntriesViewedImages (MIT, see ../T3-LICENSE.txt).
import { localImagePath } from '../../../work/algorithms/image-path.ts'
import { destination } from '../markdown/algorithms/destination.ts'
import type { StepMessage, ViewedImage } from '../timeline-types.ts'

export function imagePath(step: Pick<StepMessage, 'kind' | 'summary' | 'viewedImagePath'>): string | undefined {
  const path = localImagePath(step.viewedImagePath || (step.kind === 'read' && step.summary))
  return typeof path === 'string' && path ? path : undefined
}

export function viewedImages(
  steps: readonly Pick<StepMessage, 'kind' | 'summary' | 'status' | 'viewedImagePath'>[],
  cwd?: string,
): ViewedImage[] {
  const images = new Map<string, ViewedImage>()
  for (const step of steps) {
    if (step.status !== 'completed' && step.status !== 'running') continue
    const path = imagePath(step)
    if (!path) continue
    const target = destination(path.replaceAll('%', '%25').replaceAll('#', '%23').replaceAll('?', '%3F'), cwd) as {
      path?: string
      href: string
      line?: number
    } | null
    if (!target?.path) continue
    const existing = images.get(target.path)
    const pending = step.status === 'running'
    // A second, still-running read must not hide an earlier successful one.
    if (existing && (pending || (!existing.pending && existing.viewed))) continue
    const viewed = step.viewedImagePath === target.path && !target.path.startsWith(`${cwd}/`)
    const name = target.path.split('/').at(-1) ?? ''
    images.set(target.path, { ...target, path: target.path, viewed, name, pending })
  }
  return [...images.values()]
}
