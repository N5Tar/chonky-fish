import {
  cloudDrift,
  cloudOverlap,
  foamLine,
  footSpray,
  horizon,
  runnerTop,
  sunGlints,
  surfFrame,
  surfStage,
  wakeFoam,
  waveBands,
  type SurfPose,
  type SurfStage,
} from './algorithms/surf.ts'
import { isHostPageReady, type WelcomePlanVisible } from './algorithms/choreography.ts'

type SurfLayerName = 'ocean' | 'stride' | 'reach'

interface OceanLayers {
  readonly sky: HTMLCanvasElement
  readonly cutout: CanvasRenderingContext2D
  readonly sea: HTMLCanvasElement
}

interface SurfArtwork {
  ocean?: HTMLImageElement
  stride?: HTMLImageElement
  reach?: HTMLImageElement
  layers?: OceanLayers
}

function feather(ctx: CanvasRenderingContext2D, mask: CanvasGradient): void {
  ctx.save()
  ctx.globalCompositeOperation = 'destination-out'
  mask.addColorStop(0, 'transparent')
  mask.addColorStop(1, '#000')
  ctx.fillStyle = mask
  ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height)
  ctx.restore()
}

function eraseOval(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  scale: number,
  outer: number,
  inner: number,
): void {
  ctx.save()
  ctx.scale(scale, 1)
  feather(ctx, ctx.createRadialGradient(x / scale, y, outer, x / scale, y, inner))
  ctx.restore()
}

function prepareSky(clouds: CanvasRenderingContext2D, cutout: CanvasRenderingContext2D, ocean: HTMLImageElement): void {
  // Replace the sun and gulls on the moving strip with open sky sampled
  // from the same height in the painting.
  clouds.drawImage(ocean, 0, 0, 1600, 900)
  clouds.globalCompositeOperation = 'destination-over'
  eraseOval(clouds, 145, 0, 2.25, 178, 126)
  clouds.drawImage(ocean, -680, 0, 1600, 900)
  eraseOval(clouds, 316, 251, 2, 36, 26)
  eraseOval(clouds, 377, 292, 2, 22, 15)
  const blue = clouds.createLinearGradient(0, 210, 0, 320)
  blue.addColorStop(0, '#50aafd')
  blue.addColorStop(1, '#53b6fd')
  clouds.fillStyle = blue
  clouds.fillRect(240, 210, 190, 110)
  feather(clouds, clouds.createLinearGradient(0, 385, -32 * horizon.slope, 417))

  // The opening stays still. Trace only the gulls so the clouds can
  // pass behind their wings without a stationary patch of blue sky.
  cutout.drawImage(clouds.canvas, 0, 0)
  eraseOval(cutout, 145, 0, 2.2, 159, 100)
  cutout.globalCompositeOperation = 'destination-out'
  cutout.fillStyle = '#000'
  cutout.fill(new Path2D(
    'M276 236 Q308 237 316 247 L325 255 Q343 241 356 261 Q340 249 329 261 L333 264 L327 267 L313 267 L312 261 L317 259 Q304 244 287 242 Z ' +
    'M352 286 Q366 282 375 292 Q385 283 403 292 Q386 289 379 295 L381 299 L368 299 L370 295 Q363 288 352 287 Z',
  ))
  // Subsequent draws replace the sky colours while retaining this alpha mask.
  cutout.globalCompositeOperation = 'source-atop'

  // Continue the low clouds below the sloping cut, then blend the seam.
  clouds.drawImage(ocean, -1500, 40, 3100, 900)
  feather(clouds, clouds.createLinearGradient(cloudOverlap, 0, 0, 0))
}

// Cache the moving parts and the fixed sky mask once, in artwork coordinates.
function prepareOcean(doc: Document, ocean: HTMLImageElement): OceanLayers | undefined {
  const sky = doc.createElement('canvas')
  const skyMask = doc.createElement('canvas')
  const sea = doc.createElement('canvas')
  sky.width = skyMask.width = sea.width = 1600
  sky.height = skyMask.height = 600
  sea.height = 900 - horizon.y
  const clouds = sky.getContext('2d')
  const cutout = skyMask.getContext('2d')
  const water = sea.getContext('2d')
  if (!clouds || !water || !cutout) return undefined
  prepareSky(clouds, cutout, ocean)
  // Level the water so each row follows the sloping horizon.
  water.setTransform(1, -horizon.slope, 0, 1, 0, -horizon.y)
  water.drawImage(ocean, 0, 0, 1600, 900)
  return { sky, cutout, sea }
}

function drawOcean(
  ctx: CanvasRenderingContext2D,
  layers: OceanLayers,
  [x, y, width, height]: readonly [number, number, number, number],
  elapsed: number,
): void {
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(width / 1600, height / 900)
  const { sky, cutout, sea } = layers
  for (const left of cloudDrift(elapsed)) cutout.drawImage(sky, left, 0)
  ctx.drawImage(cutout.canvas, 0, 0)
  ctx.transform(1, horizon.slope, 0, 1, 0, horizon.y)
  for (const band of waveBands(elapsed)) {
    ctx.drawImage(sea, 0, band.source, sea.width, band.sourceHeight, band.x, band.y, band.width, band.height)
  }
  ctx.restore()
}

function drawRunner(ctx: CanvasRenderingContext2D, stride: HTMLImageElement, pose: SurfPose, span: number): void {
  const { size, frame, lift } = pose
  const cell = stride.naturalWidth / 4
  ctx.save()
  ctx.translate(span * pose.x, pose.foot)
  ctx.fillStyle = 'rgba(19, 94, 192, 0.35)'
  ctx.beginPath()
  ctx.ellipse(0, 0, size * 0.21, size * 0.027, 0.08, 0, 2 * Math.PI)
  ctx.fill()
  ctx.fillStyle = '#efffff'
  for (const fleck of wakeFoam(pose)) {
    ctx.globalAlpha = fleck.opacity
    ctx.beginPath()
    ctx.ellipse(fleck.x, fleck.y, fleck.radius * 2, fleck.radius * 0.46, 0.13, 0, 2 * Math.PI)
    ctx.fill()
  }
  ctx.globalAlpha = 1
  ctx.drawImage(stride, (frame % 4) * cell, Math.floor(frame / 4) * cell, cell, cell,
    -size / 2, runnerTop(size, lift), size, size)
  for (const bead of footSpray(pose)) {
    ctx.globalAlpha = bead.opacity
    ctx.fillStyle = '#f0ffff'
    ctx.beginPath()
    ctx.arc(bead.x, bead.y, bead.radius, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()
}

const FOAM_COLORS = ['#c7faffcf', '#ffffff', '#56caff'] as const

function drawSurf(
  ctx: CanvasRenderingContext2D,
  art: SurfArtwork,
  stage: SurfStage,
  pose: SurfPose,
  elapsed: number,
  reduced: boolean,
): void {
  const { span } = stage
  ctx.setTransform(ctx.canvas.width / span, 0, 0, ctx.canvas.height / 900, 0, 0)
  ctx.clearRect(0, 0, span, 900)
  ctx.save()
  if (reduced) ctx.globalAlpha = 1 - pose.fade
  const backdrop = pose.closeUp ? art.reach : art.ocean
  if (backdrop) ctx.drawImage(backdrop, stage.art[0], stage.art[1], stage.art[2], stage.art[3])
  if (!pose.closeUp) {
    if (art.layers) drawOcean(ctx, art.layers, stage.art, elapsed)
    if (art.stride) drawRunner(ctx, art.stride, pose, span)
  }
  if (!reduced) {
    ctx.fillStyle = '#fff'
    for (const [x, y, r] of sunGlints(span, elapsed)) {
      if (pose.closeUp && x > span * 0.45 && x < span * 0.85) continue
      ctx.beginPath()
      ctx.moveTo(x - r, y)
      ctx.quadraticCurveTo(x, y, x, y - r)
      ctx.quadraticCurveTo(x, y, x + r, y)
      ctx.quadraticCurveTo(x, y, x, y + r)
      ctx.quadraticCurveTo(x, y, x - r, y)
      ctx.fill()
    }
    if (pose.spray > 0) {
      const light = ctx.createRadialGradient(span * 0.65, 630, 0, span * 0.65, 630, 970)
      light.addColorStop(0, '#fff')
      light.addColorStop(0.56, '#e3fdff')
      light.addColorStop(1, 'rgba(116,226,255,0)')
      ctx.fillStyle = light
      ctx.globalAlpha = pose.spray
      ctx.fillRect(0, 0, span, 900)
      ctx.globalAlpha = 1
    }
    if (pose.fade > 0) {
      // Erase below the moving crest to expose the already-rendered workbench.
      for (let layer = 0; layer < FOAM_COLORS.length; layer += 1) {
        ctx.fillStyle = FOAM_COLORS[layer]
        if (layer === 2) ctx.globalCompositeOperation = 'destination-out'
        ctx.beginPath()
        ctx.moveTo(0, 900)
        for (const [x, y] of foamLine(span, pose.fade, layer)) ctx.lineTo(x, y)
        ctx.lineTo(span, 900)
        ctx.fill()
      }
    }
  }
  ctx.restore()
}

function isSurfLayer(value: string | undefined): value is SurfLayerName {
  return value === 'ocean' || value === 'stride' || value === 'reach'
}

export function mountSurf(
  shadow: ShadowRoot,
  plan: WelcomePlanVisible,
  onFinish: () => void,
  onPainted?: () => void,
): () => void {
  const doc = shadow.ownerDocument
  const canvas = doc.createElement('canvas')
  canvas.className = 'surf'
  const status = doc.createElement('div')
  status.className = 'surf-status'
  status.setAttribute('role', 'status')
  const en = plan.locale === 'en'
  status.textContent = en ? 'Restoring projects and conversations…' : '正在恢复项目和会话…'
  const retry = doc.createElement('button')
  retry.type = 'button'
  retry.textContent = en ? 'Retry' : '重新读取'
  retry.hidden = true
  status.append(retry)
  status.hidden = true

  const ctx = canvas.getContext('2d')
  const art: SurfArtwork = {}
  const images: HTMLImageElement[] = []
  const source = doc.getElementById('work-surf')
  const existingOcean = doc.getElementById('work-ocean')
  const poster = existingOcean instanceof HTMLImageElement ? existingOcean : undefined
  const workspace = doc.querySelector<HTMLElement>('.workspace')
  const { timings, reducedMotion } = plan
  const start = performance.now() - plan.elapsedMs
  let posterLoaded = Boolean(poster && poster.complete && poster.naturalWidth > 0)
  let posterFailed = Boolean(poster && poster.complete && poster.naturalWidth === 0)
  let view = ''
  let stage: SurfStage | undefined
  let frame: number | null = null
  let readyAt: number | null = null
  let decoded = false
  let painted = false
  let stopped = false
  let slowFired = false
  let slow: ReturnType<typeof setTimeout> | undefined

  function syncView(next: 'fallback' | 'poster' | 'painted'): void {
    const hidePoster = next === 'painted' || posterFailed
    if (next === view && (!poster || poster.hidden === hidePoster)) return
    view = next
    canvas.classList.toggle('painted', next === 'painted')
    canvas.classList.toggle('fallback', next === 'fallback')
    if (poster) poster.hidden = hidePoster
    if (next === 'fallback') status.hidden = false
    else if (readyAt != null || retry.hidden) status.hidden = true
  }

  function resetSlow(): void {
    slowFired = false
    if (slow !== undefined) clearTimeout(slow)
    slow = setTimeout(() => {
      slowFired = true
      showStatus(true)
    }, timings.maxLoadingMs)
  }

  function showStatus(withRetry: boolean): void {
    if (stopped) return
    if (withRetry && readyAt == null) retry.hidden = false
    if (readyAt == null || view === 'fallback') status.hidden = false
  }

  function onPosterLoad(): void {
    if (stopped || posterFailed || posterLoaded) return
    posterLoaded = true
    if (view !== 'painted') syncView('poster')
  }

  function onPosterError(): void {
    if (stopped || posterFailed) return
    posterFailed = true
    if (view === 'painted') return syncView('painted')
    syncView('fallback')
    showStatus(!reducedMotion || !art.reach)
  }

  if (poster) {
    poster.className = 'surf-poster'
    poster.alt = ''
    poster.setAttribute('aria-hidden', 'true')
    poster.decoding = 'sync'
    if (!posterLoaded && !posterFailed) {
      poster.addEventListener('load', onPosterLoad, { once: true })
      poster.addEventListener('error', onPosterError, { once: true })
    }
    if (!reducedMotion) {
      art.ocean = poster
      images.push(poster)
    }
  }
  if (source instanceof HTMLTemplateElement) {
    for (const layer of source.content.querySelectorAll('img')) {
      const name = layer.dataset.layer
      const src = layer.getAttribute('src')?.trim() ?? ''
      if (!isSurfLayer(name) || !src || (reducedMotion && name !== 'reach')) continue
      if (name === 'ocean' && poster) continue
      const img = new Image()
      img.src = src
      art[name] = img
      images.push(img)
    }
  }
  shadow.append(...(poster ? [poster, canvas, status] : [canvas, status]))

  const fallbackView = (): 'poster' | 'fallback' => (poster && posterLoaded && !posterFailed ? 'poster' : 'fallback')
  const observer = new MutationObserver(sync)
  const resize = new ResizeObserver(() => {
    if (!canvas.clientWidth || !canvas.clientHeight) return
    stage = surfStage(canvas.clientWidth, canvas.clientHeight, window.devicePixelRatio)
    ;[canvas.width, canvas.height] = stage.pixels
    schedule()
  })
  const wasInert = workspace ? workspace.inert : false
  if (workspace) workspace.inert = true

  function finish(): void {
    if (stopped) return
    stopped = true
    observer.disconnect()
    resize.disconnect()
    if (frame !== null) {
      cancelAnimationFrame(frame)
      frame = null
    }
    clearTimeout(slow)
    if (workspace) workspace.inert = wasInert
    onFinish()
  }

  function schedule(): void {
    if (!stopped && frame === null) frame = requestAnimationFrame(tick)
  }

  function sync(): void {
    if (doc.documentElement.dataset.workLaunch === 'error') {
      // The page has already painted a failure and a retry action.
      finish()
      return
    }
    if (isHostPageReady(doc, 'work')) {
      readyAt ??= Math.max(0, performance.now() - start)
      retry.hidden = true
      status.hidden = view !== 'fallback'
    } else if (readyAt != null) {
      readyAt = null
      if (slowFired) showStatus(true)
      else resetSlow()
    }
    schedule()
  }

  function tick(): void {
    frame = null
    // Image decoding can delay the callback while the native runner keeps moving.
    const elapsed = Math.max(0, performance.now() - start)
    const pose = surfFrame(elapsed, readyAt, timings, reducedMotion)
    if (pose.finished) return finish()
    if (ctx && stage && decoded) {
      let didPaintFrame = false
      try {
        const hasBackdrop = Boolean(pose.closeUp ? art.reach : art.ocean)
        drawSurf(ctx, art, stage, pose, elapsed, reducedMotion)
        syncView(hasBackdrop ? 'painted' : fallbackView())
        didPaintFrame = !reducedMotion && !pose.closeUp && Boolean(art.ocean?.naturalWidth && art.stride?.naturalWidth)
      } catch {
        // An unavailable canvas must never block the native readiness gate.
        decoded = false
        syncView(fallbackView())
        showStatus(true)
      }
      if (didPaintFrame && !painted && !stopped) {
        painted = true
        onPainted?.()
      }
    }
    if (readyAt != null || (!reducedMotion && decoded)) schedule()
  }

  resetSlow()
  retry.onclick = () => {
    if (stopped || readyAt != null || status.hidden || retry.hidden) return
    status.hidden = view !== 'fallback'
    retry.hidden = true
    resetSlow()
    source?.dispatchEvent(new Event('retry'))
  }
  observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-work-launch'] })
  resize.observe(canvas)
  Promise.all(images.map(img => img.decode().then(
    () => { if (img === poster) onPosterLoad() },
    (error: unknown) => {
      if (img === poster) onPosterError()
      throw error
    },
  ))).then(() => {
    if (stopped) return
    if (ctx && !reducedMotion && art.ocean) {
      // Keep the original painting if the WebView cannot allocate the layers.
      try { art.layers = prepareOcean(doc, art.ocean) } catch { /* fallback to static ocean */ }
    }
    decoded = Boolean(ctx)
    schedule()
  }, () => showStatus(true))
  if (posterLoaded) syncView('poster')
  sync()
  if (!posterLoaded && view !== 'painted' && !stopped) {
    syncView('fallback')
    showStatus(!poster || posterFailed)
  }
  return finish
}
