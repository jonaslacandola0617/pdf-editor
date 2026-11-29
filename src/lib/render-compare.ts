import { pdfjsLib } from './pdfjs'

/**
 * PDFium rewrites a page's whole content stream when it saves an edit, and it silently mangles
 * anything it cannot express (gradient/pattern fills, soft masks, some blend modes): shapes turn
 * black or disappear. Rather than trying to list every unsupported feature, we render the page
 * before and after and treat any change outside the area the user edited as damage.
 */

/** Rectangle in page fractions, origin top-left of the unrotated page (same as NativeTextSelection). */
export type NormRect = { x: number; y: number; width: number; height: number }

type Raster = { data: Uint8ClampedArray; width: number; height: number; toNorm?: (rect: UserRect) => NormRect }

/** Rectangle in PDF user space (points, origin bottom-left of the unrotated page). */
export type UserRect = { left: number; bottom: number; right: number; top: number }

const TARGET_WIDTH = 520

async function rasterize(bytes: ArrayBuffer, pageIndex: number): Promise<Raster> {
  const task = pdfjsLib.getDocument({ data: new Uint8Array(bytes.slice(0)) })
  try {
    const pdf = await task.promise
    const page = await pdf.getPage(pageIndex + 1)
    const base = page.getViewport({ scale: 1, rotation: 0 })
    const viewport = page.getViewport({ scale: TARGET_WIDTH / base.width, rotation: 0 })
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.ceil(viewport.width))
    canvas.height = Math.max(1, Math.ceil(viewport.height))
    const context = canvas.getContext('2d', { alpha: false, willReadFrequently: true })
    if (!context) throw new Error('Could not create a canvas to verify the edit.')
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    await page.render({ canvas, canvasContext: context, viewport }).promise
    const image = context.getImageData(0, 0, canvas.width, canvas.height)
    const toNorm = (rect: UserRect): NormRect => {
      const [x1, y1] = viewport.convertToViewportPoint(rect.left, rect.bottom)
      const [x2, y2] = viewport.convertToViewportPoint(rect.right, rect.top)
      return { x: Math.min(x1, x2) / viewport.width, y: Math.min(y1, y2) / viewport.height, width: Math.abs(x2 - x1) / viewport.width, height: Math.abs(y2 - y1) / viewport.height }
    }
    return { data: image.data, width: canvas.width, height: canvas.height, toNorm }
  } finally {
    await task.destroy()
  }
}

/**
 * Fraction of the page (0-1) that changed visibly between two versions of a page, ignoring the
 * given regions (padded). ~0 means the edit left the rest of the page alone.
 */
export async function changedOutside(
  before: ArrayBuffer,
  after: ArrayBuffer,
  pageIndex: number,
  ignore: Array<NormRect | UserRect>,
  padding = 0.012,
): Promise<number> {
  const [a, b] = await Promise.all([rasterize(before, pageIndex), rasterize(after, pageIndex)])
  if (a.width !== b.width || a.height !== b.height) return 1
  // User-space rectangles are converted with the same viewport used to render, so rotated and cropped pages line up.
  const regions: NormRect[] = ignore.map((rect) => ('left' in rect && a.toNorm ? a.toNorm(rect) : rect as NormRect))
  const skip = new Uint8Array(a.width * a.height)
  for (const rect of regions) {
    const x0 = Math.max(0, Math.floor((rect.x - padding) * a.width))
    const x1 = Math.min(a.width, Math.ceil((rect.x + rect.width + padding) * a.width))
    const y0 = Math.max(0, Math.floor((rect.y - padding) * a.height))
    const y1 = Math.min(a.height, Math.ceil((rect.y + rect.height + padding) * a.height))
    for (let y = y0; y < y1; y++) skip.fill(1, y * a.width + x0, y * a.width + x1)
  }
  let changed = 0
  for (let i = 0; i < skip.length; i++) {
    if (skip[i]) continue
    const o = i * 4
    if (Math.abs(a.data[o] - b.data[o]) > 48 || Math.abs(a.data[o + 1] - b.data[o + 1]) > 48 || Math.abs(a.data[o + 2] - b.data[o + 2]) > 48) changed++
  }
  return changed / skip.length
}

/** More than this much of the page changing outside the edit means the rewrite damaged the page. */
export const DAMAGE_THRESHOLD = 0.004

/** The page's built-in /Rotate (0, 90, 180, 270). */
export async function pageRotation(bytes: ArrayBuffer, pageIndex: number): Promise<number> {
  const task = pdfjsLib.getDocument({ data: new Uint8Array(bytes.slice(0)) })
  try { return (await (await task.promise).getPage(pageIndex + 1)).rotate } finally { await task.destroy() }
}
