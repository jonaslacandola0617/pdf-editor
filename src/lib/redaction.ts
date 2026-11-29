import * as rawPdfjs from 'pdfjs-dist'
import pdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, degrees, rgb } from 'pdf-lib'
import type { Annotation } from '../types'
import { redactPageContent, type PageRect } from './pdfium-edit'
import { rewritePdf } from './security'
import { DAMAGE_THRESHOLD, changedOutside, type NormRect } from './render-compare'

rawPdfjs.GlobalWorkerOptions.workerSrc = pdfWorker

export type RedactionReport = {
  /** Pages that were redacted by removing only the covered content (text stays real text). */
  precisePages: number[]
  /** Pages that had to be rasterized because covered content could not be removed precisely. */
  rasterizedPages: number[]
}

function canvasPng(canvas: HTMLCanvasElement) {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    canvas.toBlob(async (blob) => {
      if (!blob) return reject(new Error('Could not rasterize the redacted page.'))
      resolve(await blob.arrayBuffer())
    }, 'image/png')
  })
}

function rectsFor(page: rawPdfjs.PDFPageProxy, rotation: number | undefined, marks: Annotation[]): PageRect[] {
  const viewport = page.getViewport({ scale: 1, rotation: rotation === undefined ? page.rotate : rotation })
  return marks.map((mark) => {
    const x1 = mark.x * viewport.width
    const y1 = mark.y * viewport.height
    const x2 = (mark.x + Math.max(0.0005, mark.width || 0.1)) * viewport.width
    const y2 = (mark.y + Math.max(0.0005, mark.height || 0.04)) * viewport.height
    const a = viewport.convertToPdfPoint(x1, y1)
    const b = viewport.convertToPdfPoint(x2, y2)
    return { left: Math.min(a[0], b[0]), right: Math.max(a[0], b[0]), bottom: Math.min(a[1], b[1]), top: Math.max(a[1], b[1]) }
  })
}

/** A user-space rectangle as page fractions from the top-left of the unrotated page. */
function normalizedRect(page: rawPdfjs.PDFPageProxy, rect: PageRect): NormRect {
  const viewport = page.getViewport({ scale: 1, rotation: 0 })
  const [x1, y1] = viewport.convertToViewportPoint(rect.left, rect.bottom)
  const [x2, y2] = viewport.convertToViewportPoint(rect.right, rect.top)
  return { x: Math.min(x1, x2) / viewport.width, y: Math.min(y1, y2) / viewport.height, width: Math.abs(x2 - x1) / viewport.width, height: Math.abs(y2 - y1) / viewport.height }
}

function annotationRect(dict: PDFDict): PageRect | null {
  const raw = dict.lookup(PDFName.of('Rect'))
  if (!(raw instanceof PDFArray) || raw.size() < 4) return null
  const values = [0, 1, 2, 3].map((i) => {
    const item = raw.lookup(i)
    return item instanceof PDFNumber ? item.asNumber() : Number.NaN
  })
  if (values.some((value) => !Number.isFinite(value))) return null
  return { left: Math.min(values[0], values[2]), right: Math.max(values[0], values[2]), bottom: Math.min(values[1], values[3]), top: Math.max(values[1], values[3]) }
}

function overlaps(a: PageRect, b: PageRect) {
  return a.left < b.right && a.right > b.left && a.bottom < b.top && a.top > b.bottom
}

/** Remove annotations (comments, links, form widgets…) that sit under a redaction box. */
function removeCoveredAnnotations(pdf: PDFDocument, pageIndex: number, rects: PageRect[]) {
  const page = pdf.getPage(pageIndex)
  const annots = page.node.lookup(PDFName.of('Annots'))
  if (!(annots instanceof PDFArray)) return
  for (let i = annots.size() - 1; i >= 0; i--) {
    const entry = annots.lookup(i)
    if (!(entry instanceof PDFDict)) continue
    const rect = annotationRect(entry)
    if (rect && rects.some((candidate) => overlaps(rect, candidate))) annots.remove(i)
  }
}

async function rasterizePage(
  source: rawPdfjs.PDFDocumentProxy,
  pageNumber: number,
  rotation: number | undefined,
  rects: PageRect[],
  output: PDFDocument,
  insertAt: number,
) {
  const page = await source.getPage(pageNumber)
  const effective = rotation === undefined ? page.rotate : rotation
  const base = page.getViewport({ scale: 1, rotation: effective })
  const render = page.getViewport({ scale: 2.5, rotation: effective })
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.ceil(render.width))
  canvas.height = Math.max(1, Math.ceil(render.height))
  const context = canvas.getContext('2d', { alpha: false })
  if (!context) throw new Error('Could not create the secure redaction canvas.')
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvas, canvasContext: context, viewport: render }).promise
  context.fillStyle = '#000000'
  for (const rect of rects) {
    const [x1, y1] = render.convertToViewportPoint(rect.left, rect.bottom)
    const [x2, y2] = render.convertToViewportPoint(rect.right, rect.top)
    context.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.max(1, Math.abs(x2 - x1)), Math.max(1, Math.abs(y2 - y1)))
  }
  const png = await output.embedPng(await canvasPng(canvas))
  const outPage = output.insertPage(insertAt, [base.width, base.height])
  outPage.drawImage(png, { x: 0, y: 0, width: base.width, height: base.height })
  canvas.width = 1
  canvas.height = 1
}

/**
 * Apply redaction marks.
 *
 * Covered text is removed character by character and fully covered images are dropped, so the
 * rest of the page stays real, selectable, searchable PDF content. Only pages where covered
 * content cannot be removed precisely (e.g. a scan, a partly covered image) are rasterized.
 * The result is rewritten through QPDF so the original content of changed pages is not left
 * behind as unreferenced objects.
 */
export async function secureRedactPdfDetailed(
  bytes: ArrayBuffer,
  redactions: Annotation[],
  rotations: number[],
  onProgress?: (page: number, total: number) => void,
): Promise<{ bytes: ArrayBuffer; report: RedactionReport }> {
  const task = rawPdfjs.getDocument({ data: new Uint8Array(bytes.slice(0)) })
  const sourceJs = await task.promise
  try {
    const total = sourceJs.numPages
    const marksByPage = new Map<number, Annotation[]>()
    for (const mark of redactions) {
      if (mark.type !== 'redaction' || mark.page < 0 || mark.page >= total) continue
      marksByPage.set(mark.page, [...(marksByPage.get(mark.page) || []), mark])
    }
    const report: RedactionReport = { precisePages: [], rasterizedPages: [] }
    if (!marksByPage.size) {
      const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true })
      pdf.getPages().forEach((page, i) => { if (rotations[i] !== undefined) page.setRotation(degrees(rotations[i])) })
      return { bytes: (await pdf.save()).buffer as ArrayBuffer, report }
    }

    // User-space rectangles per page (accounts for page rotation and crop box).
    const rectsByPage = new Map<number, PageRect[]>()
    for (const [pageIndex, marks] of marksByPage) {
      onProgress?.(pageIndex + 1, total)
      rectsByPage.set(pageIndex, rectsFor(await sourceJs.getPage(pageIndex + 1), rotations[pageIndex], marks))
    }

    const { bytes: processed, unsafePages } = await redactPageContent(
      bytes,
      Array.from(rectsByPage, ([pageIndex, rects]) => ({ pageIndex, rects })),
    )
    const unsafe = new Set(unsafePages)
    // PDFium rewrites the whole page; if that damaged anything outside the redaction boxes (gradients,
    // patterns, soft masks), burn that page in as pixels instead of shipping a corrupted page.
    for (const [pageIndex, rects] of rectsByPage) {
      if (unsafe.has(pageIndex)) continue
      const page = await sourceJs.getPage(pageIndex + 1)
      const damage = await changedOutside(bytes, processed, pageIndex, rects.map((rect) => normalizedRect(page, rect)))
      if (damage > DAMAGE_THRESHOLD) unsafe.add(pageIndex)
    }

    const pdf = await PDFDocument.load(processed, { ignoreEncryption: true })
    const pages = pdf.getPages()
    for (const [pageIndex, rects] of rectsByPage) {
      onProgress?.(pageIndex + 1, total)
      if (unsafe.has(pageIndex)) {
        await rasterizePage(sourceJs, pageIndex + 1, rotations[pageIndex], rects, pdf, pageIndex)
        pdf.removePage(pageIndex + 1)
        report.rasterizedPages.push(pageIndex)
        continue
      }
      const page = pages[pageIndex]
      removeCoveredAnnotations(pdf, pageIndex, rects)
      for (const rect of rects) {
        page.drawRectangle({ x: rect.left, y: rect.bottom, width: rect.right - rect.left, height: rect.top - rect.bottom, color: rgb(0, 0, 0) })
      }
      report.precisePages.push(pageIndex)
    }
    pdf.getPages().forEach((page, i) => { if (rotations[i] !== undefined && !report.rasterizedPages.includes(i)) page.setRotation(degrees(rotations[i])) })

    const saved = (await pdf.save({ useObjectStreams: false })).buffer as ArrayBuffer
    // Drop unreferenced objects (original page content) so redacted data is not carried along.
    return { bytes: await rewritePdf(saved), report }
  } finally {
    await task.destroy()
  }
}

export async function secureRedactPdf(
  bytes: ArrayBuffer,
  redactions: Annotation[],
  rotations: number[],
  onProgress?: (page: number, total: number) => void,
) {
  return (await secureRedactPdfDetailed(bytes, redactions, rotations, onProgress)).bytes
}
