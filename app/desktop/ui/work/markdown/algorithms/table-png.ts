// Adapted from T3 Code's tablePng.ts (MIT). Paint existing layout, not a cloned
// HTML document. No network requests and no foreignObject canvas taint.
declare const __TABLE_IMAGE_LIMIT__: number

function drawCell(ctx: CanvasRenderingContext2D, range: Range, cell: HTMLTableCellElement): void {
  const rect = cell.getBoundingClientRect()
  const style = getComputedStyle(cell)
  ctx.fillStyle = style.borderBottomColor
  ctx.fillRect(rect.left, rect.bottom - 1, rect.width, 1)
  const nodes = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT)
  let lastOwner: HTMLElement | null = null
  let lastSkip = false
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    const text = node as Text
    const owner = text.parentElement
    if (!owner || !text.data.trim()) continue
    if (owner !== lastOwner) {
      lastOwner = owner
      lastSkip = owner.closest('svg,button,[hidden],[aria-hidden="true"]') !== null
      if (!lastSkip) {
        const font = getComputedStyle(owner)
        ctx.font = font.fontStyle + ' ' + font.fontWeight + ' ' + font.fontSize + ' ' + font.fontFamily
        ctx.fillStyle = font.color
        ctx.direction = font.direction === 'rtl' ? 'rtl' : font.direction === 'ltr' ? 'ltr' : 'inherit'
      }
    }
    if (lastSkip) continue
    // Split wrapped text only at line boundaries, preserving shaping within a line.
    const paint = (start: number, end: number): void => {
      range.setStart(text, start)
      range.setEnd(text, end)
      const boxes = range.getClientRects()
      if (!boxes.length) return
      if (boxes.length > 1 && end - start > 1) {
        let mid = (start + end) >>> 1
        const code = text.data.charCodeAt(mid)
        if (code >= 0xDC00 && code <= 0xDFFF) mid++
        if (mid < end) { paint(start, mid); paint(mid, end); return }
      }
      const box = boxes[0]
      if (box.width) ctx.fillText(text.data.slice(start, end), box.left, box.top + box.height / 2, box.width)
    }
    paint(0, text.length)
  }
  for (const image of cell.querySelectorAll('img')) {
    if (!image.src.startsWith('data:') || !image.complete || !image.naturalWidth) continue
    const box = image.getBoundingClientRect()
    ctx.drawImage(image, box.left, box.top, box.width, box.height)
  }
}

async function drawMath(ctx: CanvasRenderingContext2D, svg: SVGSVGElement, scale: number): Promise<void> {
  const rect = svg.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  // Only the renderer's sanitized formula SVGs are eligible, never arbitrary HTML.
  const clone = svg.cloneNode(true)
  if (!(clone instanceof SVGSVGElement)) return
  clone.setAttribute('width', String(Math.min(__TABLE_IMAGE_LIMIT__, rect.width * scale)))
  clone.setAttribute('height', String(Math.min(__TABLE_IMAGE_LIMIT__, rect.height * scale)))
  clone.style.color = getComputedStyle(svg).color
  const image = new Image()
  image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(clone))
  await image.decode()
  ctx.drawImage(image, rect.left, rect.top, rect.width, rect.height)
}

export async function tablePng(table: HTMLTableElement): Promise<Blob> {
  const box = table.getBoundingClientRect()
  const width = box.width + 32, height = box.height + 32
  const scale = Math.min(3, __TABLE_IMAGE_LIMIT__ / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.min(__TABLE_IMAGE_LIMIT__, Math.ceil(width * scale))
  canvas.height = Math.min(__TABLE_IMAGE_LIMIT__, Math.ceil(height * scale))
  try {
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法生成表格图片')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.scale(scale, scale)
    ctx.translate(16 - box.left, 16 - box.top)
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'
    const range = document.createRange()
    for (const tr of table.rows) for (const cell of tr.cells) drawCell(ctx, range, cell)
    const formulas = Array.from(table.querySelectorAll('[data-markdown-math] > svg')).filter(
      (node): node is SVGSVGElement => node instanceof SVGSVGElement,
    )
    await Promise.all(formulas.map(svg => drawMath(ctx, svg, scale)))
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('无法生成表格图片')), 'image/png'))
  } finally { canvas.width = canvas.height = 0 }
}
