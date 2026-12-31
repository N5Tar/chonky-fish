// T3's ViewedImagesTimelineRow lives outside the collapsible list of tools.
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { createPortal } from 'react-dom'
import { ImageOff, PanelRightOpen } from 'lucide-react'
import { Preview } from './markdown/diagram.tsx'
import { imageSource } from './markdown/algorithms/destination.ts'
import { viewedImages } from './algorithms/viewed-images.ts'
import type { StepMessage, ViewedImage } from './timeline-types.ts'

interface WebkitFilesWindow extends Window {
  webkit?: {
    messageHandlers?: {
      workFiles?: unknown
    }
  }
}

function source(image: ViewedImage): string {
  return String(imageSource(image.href, image.viewed))
}

function Gallery({ images }: { readonly images: readonly ViewedImage[] }) {
  const [selected, select] = useState<string | null>(null)
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set())
  const available = images.filter(image => !image.pending && !failed.has(source(image)))
  const current = available.find(image => image.path === selected)
  return (
    <>
      {images.map(image => {
        const { name, path, href } = image
        if (image.pending) {
          return <span key={path} className="viewed-pending" role="status" aria-label={'正在读取 ' + name} />
        }
        const src = source(image)
        if (failed.has(src)) {
          return (
            <a key={path} className="viewed-missing" href={href} data-link-tooltip={path}>
              <ImageOff size={14} />
              {name} · 无法预览
            </a>
          )
        }
        return (
          <div key={path} className="viewed-frame">
            <button type="button" className="markdown-image" aria-label={'放大 ' + name} onClick={() => select(path)}>
              <img
                src={src}
                alt={name}
                loading="lazy"
                decoding="async"
                onError={() => setFailed(previous => new Set(previous).add(src))}
              />
            </button>
            <a href={href} className="viewed-open" aria-label={'在侧栏打开 ' + name} data-link-tooltip={path}>
              <PanelRightOpen size={15} />
            </a>
          </div>
        )
      })}
      {current &&
        createPortal(
          <Preview
            src={source(current)}
            alt={current.name}
            close={() => select(null)}
            index={available.indexOf(current)}
            count={available.length}
            change={(index: number) => select(available[index]?.path ?? null)}
          />,
          document.body,
        )}
    </>
  )
}

export interface ViewedImagesController {
  update(steps: readonly StepMessage[], cwd?: string): void
  dispose(): void
}

export function createViewedImages(row: HTMLElement): ViewedImagesController {
  let root: Root | null = null
  let strip: HTMLDivElement | null = null
  let previous: ViewedImage[] | null = null
  function dispose(): void {
    root?.unmount()
    strip?.remove()
    root = null
    strip = null
    previous = null
  }
  return {
    dispose,
    update(steps, cwd) {
      if (!(window as WebkitFilesWindow).webkit?.messageHandlers?.workFiles) return dispose()
      const images = viewedImages(steps, cwd)
      if (!images.length) return dispose()
      if (
        previous?.length === images.length &&
        previous.every(
          (item, i) =>
            item.path === images[i]!.path &&
            item.pending === images[i]!.pending &&
            item.viewed === images[i]!.viewed,
        )
      ) {
        return
      }
      if (!root) {
        strip = document.createElement('div')
        strip.className = 'viewed-images'
        strip.setAttribute('data-image-gallery', '')
        row.append(strip)
        root = createRoot(strip)
      }
      previous = images
      root.render(<Gallery images={images} />)
    },
  }
}
