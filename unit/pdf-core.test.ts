import assert from 'node:assert/strict'
import test from 'node:test'
import { PDFDocument, PDFName, PDFString, degrees } from 'pdf-lib'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import {
  addHeaderFooter,
  addImageToPage,
  addWatermark,
  cropPage,
  duplicatePage,
  fileSize,
  getPageCount,
  insertBlankPage,
  parsePageRange,
  reorderPdf,
  rotatePdfPages,
} from '../src/lib/pdf.ts'

async function makeSizedPdf() {
  const pdf = await PDFDocument.create()
  pdf.addPage([400, 500])
  pdf.addPage([500, 600])
  pdf.addPage([600, 700])
  const bytes = await pdf.save()
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

test('fileSize presents bytes, kilobytes and megabytes predictably', () => {
  assert.equal(fileSize(800), '800 B')
  assert.equal(fileSize(1536), '1.5 KB')
  assert.equal(fileSize(2 * 1024 * 1024), '2.0 MB')
})

test('parsePageRange normalizes, deduplicates, sorts and clamps page selections', () => {
  assert.deepEqual(parsePageRange('5, 2-4, 3, 9-12, bad, 0', 10), [1, 2, 3, 4, 8, 9])
  assert.deepEqual(parsePageRange('4-2', 5), [1, 2, 3])
  assert.deepEqual(parsePageRange('', 5), [])
})

test('duplicatePage inserts a copy immediately after the selected page', async () => {
  const input = await makeSizedPdf()
  const output = await duplicatePage(input, 1)
  const pdf = await PDFDocument.load(output)

  assert.equal(pdf.getPageCount(), 4)
  assert.deepEqual(pdf.getPages().map((page) => page.getWidth()), [400, 500, 500, 600])
})

test('reorderPdf follows the requested page order and applies output rotations', async () => {
  const input = await makeSizedPdf()
  const output = await reorderPdf(input, [2, 0], [90, 180])
  const pdf = await PDFDocument.load(output)

  assert.equal(pdf.getPageCount(), 2)
  assert.deepEqual(pdf.getPages().map((page) => page.getWidth()), [600, 400])
  assert.deepEqual(pdf.getPages().map((page) => page.getRotation().angle), [90, 180])
})

test('rotatePdfPages preserves document structures while applying page rotations', async () => {
  const pdf = await PDFDocument.create()
  const page = pdf.addPage([400, 500])
  const field = pdf.getForm().createTextField('preserved')
  field.setText('value')
  field.addToPage(page, { x: 20, y: 30, width: 120, height: 24 })
  pdf.catalog.set(PDFName.of('CustomCatalogKey'), PDFString.of('keep'))
  const raw = await pdf.save()
  const input = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer

  const output = await rotatePdfPages(input, [270])
  const reopened = await PDFDocument.load(output)
  assert.equal(reopened.getPage(0).getRotation().angle, 270)
  assert.equal(reopened.getForm().getTextField('preserved').getText(), 'value')
  assert.equal(reopened.catalog.lookup(PDFName.of('CustomCatalogKey'), PDFString).decodeText(), 'keep')
})

test('insertBlankPage clamps the index and matches the adjacent page dimensions', async () => {
  const input = await makeSizedPdf()
  const output = await insertBlankPage(input, 99, 'match')
  const pdf = await PDFDocument.load(output)

  assert.equal(await getPageCount(output), 4)
  const inserted = pdf.getPage(3)
  assert.equal(inserted.getWidth(), 600)
  assert.equal(inserted.getHeight(), 700)
})

test('cropPage applies proportional crop margins while preserving the underlying page', async () => {
  const input = await makeSizedPdf()
  const output = await cropPage(input, 0, { left: 0.1, right: 0.2, top: 0.1, bottom: 0.1 })
  const pdf = await PDFDocument.load(output)
  const page = pdf.getPage(0)
  const box = page.getCropBox()

  assert.equal(page.getWidth(), 400)
  assert.equal(page.getHeight(), 500)
  assert.equal(box.x, 40)
  assert.equal(box.y, 50)
  assert.equal(box.width, 280)
  assert.equal(box.height, 400)
})

type PlacedText = { str: string; x: number; y: number; upright: boolean }

async function placedText(bytes: ArrayBuffer) {
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), standardFontDataUrl: 'node_modules/pdfjs-dist/standard_fonts/' })
  const doc = await task.promise
  try {
    const page = await doc.getPage(1)
    const viewport = page.getViewport({ scale: 1 })
    const items: PlacedText[] = []
    for (const item of (await page.getTextContent()).items as Array<{ str: string; transform: number[] }>) {
      if (!item.str.trim()) continue
      const t = pdfjs.Util.transform(viewport.transform, item.transform)
      items.push({ str: item.str, x: t[4], y: t[5], upright: Math.abs(t[1]) < 0.01 && t[0] > 0 })
    }
    return { width: viewport.width, height: viewport.height, items }
  } finally { await task.destroy() }
}

test('header, footer and watermark follow the visible page on rotated, cropped pages', async () => {
  for (const rotation of [0, 90, 180, 270]) {
    const pdf = await PDFDocument.create()
    const page = pdf.addPage([600, 800])
    page.setCropBox(40, 30, 500, 700)
    page.setRotation(degrees(rotation))
    let bytes = (await pdf.save()).buffer.slice(0) as ArrayBuffer
    bytes = await addHeaderFooter(bytes, { header: 'HEADER', footer: 'FOOTER' })
    bytes = await addWatermark(bytes, { text: 'MARK', angle: 0 })

    const { width, height, items } = await placedText(bytes)
    const find = (text: string) => items.find((item) => item.str === text)!
    const header = find('HEADER')
    const footer = find('FOOTER')
    const mark = find('MARK')
    assert.ok(header && footer && mark, `rotation ${rotation}: all text is present`)
    assert.ok(header.upright && footer.upright && mark.upright, `rotation ${rotation}: text is upright for the reader`)
    assert.ok(header.x < 60 && header.y < 40, `rotation ${rotation}: header sits in the visible top-left (${header.x}, ${header.y})`)
    assert.ok(footer.y > height - 40, `rotation ${rotation}: footer sits at the visible bottom (${footer.y} of ${height})`)
    assert.ok(Math.abs(footer.x + 15 - width / 2) < 60, `rotation ${rotation}: footer is centred (${footer.x} of ${width})`)
    assert.ok(Math.abs(mark.x + 40 - width / 2) < 70 && Math.abs(mark.y - height / 2) < 40, `rotation ${rotation}: watermark is centred (${mark.x}, ${mark.y})`)
  }
})

test('inserted images land where the reader asked on rotated pages', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAAB/qH1jAAAAFElEQVR4nGP8z8Dwn4EIwESMolGFZAEAL5kBD5xZ1ZEAAAAASUVORK5CYII=', 'base64')
  const multiply = (a: number[], b: number[]) => [
    a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
  ]
  for (const rotation of [0, 90, 180, 270]) {
    const pdf = await PDFDocument.create()
    pdf.addPage([600, 800]).setRotation(degrees(rotation))
    const source = (await pdf.save()).buffer.slice(0) as ArrayBuffer
    const bytes = await addImageToPage(source, 0, new File([png], 'dot.png', { type: 'image/png' }), { widthPercent: 0.2, xPercent: 0.25, yPercent: 0.25 })
    const task = pdfjs.getDocument({ data: new Uint8Array(bytes), standardFontDataUrl: 'node_modules/pdfjs-dist/standard_fonts/' })
    try {
      const page = await (await task.promise).getPage(1)
      const viewport = page.getViewport({ scale: 1 })
      const ops = await page.getOperatorList()
      let ctm = [1, 0, 0, 1, 0, 0]
      const stack: number[][] = []
      let centre: { x: number; y: number } | null = null
      ops.fnArray.forEach((fn, index) => {
        if (fn === pdfjs.OPS.save) stack.push(ctm)
        else if (fn === pdfjs.OPS.restore) ctm = stack.pop() || ctm
        else if (fn === pdfjs.OPS.transform) ctm = multiply(ops.argsArray[index] as number[], ctm)
        else if (fn === pdfjs.OPS.paintImageXObject) {
          const m = multiply(ctm, viewport.transform)
          centre = { x: (m[0] * 0.5 + m[2] * 0.5 + m[4]) / viewport.width, y: (m[1] * 0.5 + m[3] * 0.5 + m[5]) / viewport.height }
        }
      })
      assert.ok(centre, `rotation ${rotation}: image was drawn`)
      const found = centre as { x: number; y: number }
      assert.ok(Math.abs(found.x - 0.25) < 0.01 && Math.abs(found.y - 0.25) < 0.01, `rotation ${rotation}: centre at ${found.x.toFixed(3)}, ${found.y.toFixed(3)}`)
    } finally { await task.destroy() }
  }
})
