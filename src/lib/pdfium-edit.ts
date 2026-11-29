import pdfiumWasmUrl from '@hyzyla/pdfium/pdfium.wasm?url'
import type { NativeTextSelection } from '../types'
import { expandWasmFunctionTable } from './wasm-table'
import { patchTextInContentStream, type TextPatchInfo } from './content-stream-edit'
import { DAMAGE_THRESHOLD, changedOutside, type NormRect, type UserRect } from './render-compare'

type PdfiumRuntime = {
  HEAPU8: Uint8Array
  wasmExports: {
    malloc: (size: number) => number
    free: (ptr: number) => void
    __indirect_function_table?: WebAssembly.Table
  }
  _FPDF_LoadPage: (document: number, pageIndex: number) => number
  _FPDF_ClosePage: (page: number) => void
  _FPDF_GetPageWidth: (page: number) => number
  _FPDF_GetPageHeight: (page: number) => number
  _FPDFPage_CountObjects: (page: number) => number
  _FPDFPage_GetObject: (page: number, index: number) => number
  _FPDFPage_RemoveObject: (page: number, object: number) => number
  _FPDFPageObj_Destroy: (object: number) => void
  _FPDFPageObj_GetType: (object: number) => number
  _FPDFPageObj_GetBounds: (object: number, left: number, bottom: number, right: number, top: number) => number
  _FPDFText_LoadPage: (page: number) => number
  _FPDFText_ClosePage: (textPage: number) => void
  _FPDFText_CountChars: (textPage: number) => number
  _FPDFText_GetTextObject: (textPage: number, index: number) => number
  _FPDFText_GetUnicode: (textPage: number, index: number) => number
  _FPDFTextObj_GetText: (object: number, textPage: number, buffer: number, length: number) => number
  _FPDFTextObj_GetFontSize?: (object: number) => number
  _FPDFText_SetText: (object: number, text: number) => number
  _FPDFPage_InsertObject: (page: number, object: number) => void
  _FPDFFormObj_CountObjects: (formObject: number) => number
  _FPDFFormObj_GetObject: (formObject: number, index: number) => number
  _FPDFPageObj_CreateTextObj: (document: number, font: number, fontSize: number) => number
  _FPDFTextObj_GetTextRenderMode: (object: number) => number
  _FPDFTextObj_SetTextRenderMode: (object: number, mode: number) => number
  _FPDFText_GetCharBox: (textPage: number, index: number, left: number, right: number, bottom: number, top: number) => number
  _FPDFText_GetCharOrigin: (textPage: number, index: number, x: number, y: number) => number
  _FPDFText_GetFontSize: (textPage: number, index: number) => number
  _FPDFText_GetCharAngle: (textPage: number, index: number) => number
  _FPDFText_IsGenerated: (textPage: number, index: number) => number
  _FPDFText_GetBoundedText: (textPage: number, left: number, top: number, right: number, bottom: number, buffer: number, length: number) => number
  _FPDFPageObj_NewTextObj: (document: number, font: number, fontSize: number) => number
  _FPDFPageObj_GetMatrix: (object: number, matrix: number) => number
  _FPDFPageObj_SetMatrix: (object: number, matrix: number) => number
  _FPDFPageObj_Transform: (object: number, a: number, b: number, c: number, d: number, e: number, f: number) => void
  _FPDFPageObj_GetFillColor: (object: number, r: number, g: number, b: number, a: number) => number
  _FPDFPageObj_SetFillColor: (object: number, r: number, g: number, b: number, a: number) => number
  _FPDFTextObj_GetFont: (object: number) => number
  _FPDFFont_GetBaseFontName: (font: number, buffer: number, length: number) => number
  _FPDFFont_GetFlags: (font: number) => number
  _FPDFFont_GetWeight: (font: number) => number
  _FPDFFont_GetItalicAngle: (font: number, angle: number) => number
  _FPDFPage_GenerateContent: (page: number) => number
  _FPDF_SaveAsCopy: (document: number, writer: number, flags: number) => number
}

type PdfiumDocumentUnsafe = { documentIdx: number; destroy: () => void }
type PdfiumLibraryUnsafe = {
  module: PdfiumRuntime
  loadDocument: (bytes: Uint8Array, password?: string) => Promise<PdfiumDocumentUnsafe>
}

type TextObjectInfo = {
  /** True for text inside a Form XObject (transparency group, template...), not directly on the page. */
  nested?: boolean
  objectIndex: number
  object: number
  text: string
  x: number
  y: number
  width: number
  height: number
  fontSize?: number
}

let libraryPromise: Promise<PdfiumLibraryUnsafe> | null = null

async function getPatchedPdfiumBinary() {
  const response = await fetch(pdfiumWasmUrl)
  if (!response.ok) throw new Error('Could not load the local PDFium editing engine.')
  return expandWasmFunctionTable(await response.arrayBuffer(), 8)
}

async function getLibrary(): Promise<PdfiumLibraryUnsafe> {
  if (!libraryPromise) {
    libraryPromise = Promise.all([import('@hyzyla/pdfium'), getPatchedPdfiumBinary()])
      .then(async ([{ PDFiumLibrary }, wasmBinary]) => {
        const library = await PDFiumLibrary.init({ wasmBinary })
        return library as unknown as PdfiumLibraryUnsafe
      })
      .catch((error) => { libraryPromise = null; throw error })
  }
  return libraryPromise
}

function decodeUtf16(module: PdfiumRuntime, ptr: number, byteLength: number) {
  const end = Math.max(ptr, ptr + byteLength - 2)
  return new TextDecoder('utf-16le').decode(module.HEAPU8.slice(ptr, end)).replace(/\0+$/g, '')
}

function encodeUtf16(module: PdfiumRuntime, value: string) {
  const byteLength = (value.length + 1) * 2
  const ptr = module.wasmExports.malloc(byteLength)
  const view = new DataView(module.HEAPU8.buffer)
  for (let i = 0; i < value.length; i++) view.setUint16(ptr + i * 2, value.charCodeAt(i), true)
  view.setUint16(ptr + value.length * 2, 0, true)
  return { ptr }
}

function readTextObject(module: PdfiumRuntime, object: number, textPage: number) {
  const byteLength = module._FPDFTextObj_GetText(object, textPage, 0, 0)
  if (!byteLength) return ''
  const ptr = module.wasmExports.malloc(byteLength)
  try {
    const written = module._FPDFTextObj_GetText(object, textPage, ptr, byteLength)
    return written ? decodeUtf16(module, ptr, written) : ''
  } finally {
    module.wasmExports.free(ptr)
  }
}

function readBounds(module: PdfiumRuntime, object: number, pageWidth: number, pageHeight: number) {
  const ptr = module.wasmExports.malloc(16)
  try {
    const ok = module._FPDFPageObj_GetBounds(object, ptr, ptr + 4, ptr + 8, ptr + 12)
    if (!ok) return null
    const view = new DataView(module.HEAPU8.buffer)
    const left = view.getFloat32(ptr, true)
    const bottom = view.getFloat32(ptr + 4, true)
    const right = view.getFloat32(ptr + 8, true)
    const top = view.getFloat32(ptr + 12, true)
    if (![left, bottom, right, top].every(Number.isFinite) || pageWidth <= 0 || pageHeight <= 0) return null
    return {
      x: left / pageWidth,
      y: (pageHeight - top) / pageHeight,
      width: Math.max(0, (right - left) / pageWidth),
      height: Math.max(0, (top - bottom) / pageHeight),
    }
  } finally {
    module.wasmExports.free(ptr)
  }
}

function distanceToRect(x: number, y: number, rect: { x: number; y: number; width: number; height: number }) {
  const dx = x < rect.x ? rect.x - x : x > rect.x + rect.width ? x - (rect.x + rect.width) : 0
  const dy = y < rect.y ? rect.y - y : y > rect.y + rect.height ? y - (rect.y + rect.height) : 0
  return Math.hypot(dx, dy)
}

function normalizedText(value: string) {
  return value.replace(/\s+/g, ' ').trim().toLocaleLowerCase()
}

function textAffinity(objectText: string, hint: string) {
  const a = normalizedText(objectText)
  const b = normalizedText(hint)
  if (!a || !b) return 0
  if (a === b) return 4
  if (a.includes(b) || b.includes(a)) return 2
  const words = b.split(/\s+/).filter((word) => word.length > 2)
  return words.some((word) => a.includes(word)) ? 0.75 : 0
}

type FlatObject = { object: number; type: number; /** index of each enclosing form among the forms of its container */ path: number[] }

/**
 * Every page object in drawing order, including the contents of Form XObjects (transparency groups,
 * templates...) which many PDF producers wrap whole pages in. For a page without forms this list is
 * identical to the page's own object list, so indexes into it match FPDFPage_GetObject.
 */
function flattenObjects(module: PdfiumRuntime, page: number): FlatObject[] {
  const output: FlatObject[] = []
  const visit = (count: number, get: (index: number) => number, path: number[]) => {
    let formIndex = 0
    for (let i = 0; i < count; i++) {
      const object = get(i)
      if (!object) continue
      const type = module._FPDFPageObj_GetType(object)
      output.push({ object, type, path })
      if (type === OBJECT_FORM && module._FPDFFormObj_CountObjects) {
        visit(module._FPDFFormObj_CountObjects(object), (k) => module._FPDFFormObj_GetObject(object, k), [...path, formIndex])
        formIndex++
      }
    }
  }
  visit(module._FPDFPage_CountObjects(page), (i) => module._FPDFPage_GetObject(page, i), [])
  return output
}

/** Bounds (page fractions) of a text object from its own characters; valid for nested objects too. */
function boundsFromCharacters(module: PdfiumRuntime, textPage: number, object: number, pageWidth: number, pageHeight: number) {
  const scratch = module.wasmExports.malloc(32)
  try {
    const view = new DataView(module.HEAPU8.buffer)
    let left = Infinity; let right = -Infinity; let bottom = Infinity; let top = -Infinity
    const chars = module._FPDFText_CountChars(textPage)
    for (let i = 0; i < chars; i++) {
      if (module._FPDFText_GetTextObject(textPage, i) !== object || module._FPDFText_IsGenerated(textPage, i)) continue
      if (!module._FPDFText_GetCharBox(textPage, i, scratch, scratch + 8, scratch + 16, scratch + 24)) continue
      left = Math.min(left, view.getFloat64(scratch, true)); right = Math.max(right, view.getFloat64(scratch + 8, true))
      bottom = Math.min(bottom, view.getFloat64(scratch + 16, true)); top = Math.max(top, view.getFloat64(scratch + 24, true))
    }
    if (!Number.isFinite(left) || pageWidth <= 0 || pageHeight <= 0) return null
    return { x: left / pageWidth, y: (pageHeight - top) / pageHeight, width: Math.max(0, (right - left) / pageWidth), height: Math.max(0, (top - bottom) / pageHeight) }
  } finally { module.wasmExports.free(scratch) }
}

function collectTextObjects(module: PdfiumRuntime, page: number, textPage: number, pageWidth: number, pageHeight: number) {
  const output: TextObjectInfo[] = []
  const flat = flattenObjects(module, page)
  for (let objectIndex = 0; objectIndex < flat.length; objectIndex++) {
    const { object, type, path } = flat[objectIndex]
    if (type !== OBJECT_TEXT) continue
    const text = readTextObject(module, object, textPage)
    if (!text.trim()) continue
    const nested = path.length > 0
    // Object bounds are in the parent form's space for nested objects; their characters are in page space.
    const bounds = nested ? boundsFromCharacters(module, textPage, object, pageWidth, pageHeight) : readBounds(module, object, pageWidth, pageHeight)
    if (!bounds) continue
    output.push({
      objectIndex,
      object,
      nested,
      text,
      ...bounds,
      fontSize: module._FPDFTextObj_GetFontSize?.(object) || undefined,
    })
  }
  return output
}

function verticalOverlap(a: TextObjectInfo, b: TextObjectInfo) {
  return Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
}

function sameTextLine(a: TextObjectInfo, b: TextObjectInfo) {
  const minHeight = Math.max(0.0001, Math.min(a.height, b.height))
  const centers = Math.abs((a.y + a.height / 2) - (b.y + b.height / 2))
  return verticalOverlap(a, b) / minHeight >= 0.42 && centers <= Math.max(a.height, b.height) * 0.62
}

function horizontalGap(left: TextObjectInfo, right: TextObjectInfo) {
  return right.x - (left.x + left.width)
}

function connectionThreshold(a: TextObjectInfo, b: TextObjectInfo) {
  return Math.max(0.012, Math.min(0.034, Math.max(a.height, b.height) * 1.35))
}

function buildTextLine(objects: TextObjectInfo[], anchor: TextObjectInfo) {
  const row = objects.filter((item) => sameTextLine(item, anchor)).sort((a, b) => a.x - b.x)
  const anchorPosition = row.findIndex((item) => item.objectIndex === anchor.objectIndex)
  if (anchorPosition < 0) return [anchor]

  let start = anchorPosition
  let end = anchorPosition
  while (start > 0) {
    const previous = row[start - 1]
    const current = row[start]
    if (horizontalGap(previous, current) > connectionThreshold(previous, current)) break
    start -= 1
  }
  while (end < row.length - 1) {
    const current = row[end]
    const next = row[end + 1]
    if (horizontalGap(current, next) > connectionThreshold(current, next)) break
    end += 1
  }
  return row.slice(start, end + 1)
}

function inferredLineText(items: TextObjectInfo[]) {
  let output = ''
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (index > 0) {
      const previous = items[index - 1]
      const gap = Math.max(0, horizontalGap(previous, item))
      const previousChars = Math.max(1, previous.text.replace(/\s/g, '').length)
      const currentChars = Math.max(1, item.text.replace(/\s/g, '').length)
      const averageCharacterWidth = ((previous.width / previousChars) + (item.width / currentChars)) / 2
      const explicitWhitespace = /\s$/.test(output) || /^\s/.test(item.text)
      if (!explicitWhitespace && gap > Math.max(0.0015, averageCharacterWidth * 0.3)) output += ' '
    }
    output += item.text
  }
  return output.replace(/[\t\r\n]+/g, ' ').replace(/ {2,}/g, ' ').trim()
}

function extractedLineText(module: PdfiumRuntime, textPage: number, line: TextObjectInfo[]) {
  const selected = new Set(line.map(item => item.object))
  const chars: Array<{ object: number; text: string }> = []
  let first = -1
  let last = -1
  for (let index = 0; index < module._FPDFText_CountChars(textPage); index++) {
    const object = module._FPDFText_GetTextObject(textPage, index)
    const unicode = module._FPDFText_GetUnicode(textPage, index)
    chars.push({ object, text: unicode > 0 && unicode <= 0x10ffff ? String.fromCodePoint(unicode) : '' })
    if (selected.has(object)) {
      if (first < 0) first = index
      last = index
    }
  }
  const range = chars.slice(first, last + 1)
  // Only use a contiguous extraction that contains exactly the selected content.
  // Generated spaces have no page object; unrelated column text must not enter it.
  if (first >= 0 && range.every(char => selected.has(char.object) || /^\s*$/.test(char.text))) {
    const text = range.map(char => char.text).join('').replace(/\s+/g, ' ').trim()
    if (text.replace(/\s/g, '') === line.map(item => item.text).join('').replace(/\s/g, '')) return text
  }
  return inferredLineText(line)
}

function selectionFromLine(pageIndex: number, line: TextObjectInfo[], text = inferredLineText(line)): NativeTextSelection {
  const left = Math.min(...line.map((item) => item.x))
  const top = Math.min(...line.map((item) => item.y))
  const right = Math.max(...line.map((item) => item.x + item.width))
  const bottom = Math.max(...line.map((item) => item.y + item.height))
  const anchor = line[0]
  return {
    page: pageIndex,
    objectIndex: anchor.objectIndex,
    objectIndexes: line.map((item) => item.objectIndex),
    objectTexts: line.map((item) => item.text),
    text,
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
    fontSize: anchor.fontSize,
  }
}

async function withDocument<T>(bytes: ArrayBuffer, run: (module: PdfiumRuntime, document: PdfiumDocumentUnsafe) => T | Promise<T>) {
  const library = await getLibrary()
  const document = await library.loadDocument(new Uint8Array(bytes.slice(0)))
  try { return await run(library.module, document) } finally { document.destroy() }
}

function findSelectedTextObjects(module: PdfiumRuntime, page: number, selection: NativeTextSelection) {
  const flat = flattenObjects(module, page)
  const requested = selection.objectIndexes?.length ? selection.objectIndexes : [selection.objectIndex]
  const byIndex = requested
    .filter((index) => index >= 0 && index < flat.length)
    .map((index) => flat[index])
    .filter((entry) => entry.type === OBJECT_TEXT)
    .map((entry) => entry.object)

  if (byIndex.length === requested.length && byIndex.length) return byIndex

  const textPage = module._FPDFText_LoadPage(page)
  if (!textPage) throw new Error('The page text could not be loaded.')
  try {
    for (const entry of flat) {
      if (entry.type !== OBJECT_TEXT) continue
      if (normalizedText(readTextObject(module, entry.object, textPage)) === normalizedText(selection.text)) return [entry.object]
    }
  } finally {
    module._FPDFText_ClosePage(textPage)
  }

  throw new Error('The selected text changed before it could be edited. Select the line again.')
}

export async function pickNativeTextObject(bytes: ArrayBuffer, pageIndex: number, point: { x: number; y: number }, hint = ''): Promise<NativeTextSelection | null> {
  return withDocument(bytes, (module, document) => {
    const page = module._FPDF_LoadPage(document.documentIdx, pageIndex)
    if (!page) return null
    const textPage = module._FPDFText_LoadPage(page)
    if (!textPage) { module._FPDF_ClosePage(page); return null }
    try {
      const pageWidth = module._FPDF_GetPageWidth(page)
      const pageHeight = module._FPDF_GetPageHeight(page)
      const objects = collectTextObjects(module, page, textPage, pageWidth, pageHeight)
      let best: { score: number; item: TextObjectInfo } | null = null

      for (const item of objects) {
        const distance = distanceToRect(point.x, point.y, item)
        const affinity = textAffinity(item.text, hint)
        if (distance > 0.045 && affinity === 0) continue
        const area = Math.max(0.000001, item.width * item.height)
        const score = affinity * 10 - distance * 150 - area * 0.04
        if (!best || score > best.score) best = { score, item }
      }

      if (!best) return null
      const line = buildTextLine(objects, best.item)
      return selectionFromLine(pageIndex, line, extractedLineText(module, textPage, line))
    } finally {
      module._FPDFText_ClosePage(textPage)
      module._FPDF_ClosePage(page)
    }
  })
}

function wrapJsFunctionForWasm(callback: (self: number, data: number, size: number) => number) {
  const typeSection = [1, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f]
  const importSection = [1, 1, 0x65, 1, 0x66, 0, 0]
  const exportSection = [1, 1, 0x66, 0, 0]
  const bytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    1, typeSection.length, ...typeSection,
    2, importSection.length, ...importSection,
    7, exportSection.length, ...exportSection,
  ])
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { e: { f: callback } })
  return instance.exports.f as CallableFunction
}

function installWriteCallback(module: PdfiumRuntime, callback: (self: number, data: number, size: number) => number) {
  const table = module.wasmExports.__indirect_function_table
  if (!table) throw new Error('PDFium did not expose its WebAssembly function table.')
  let ptr = -1
  for (let i = table.length - 1; i >= 1; i--) {
    if (table.get(i) === null) { ptr = i; break }
  }
  if (ptr === -1) {
    try { const previousLength = table.length; table.grow(1); ptr = previousLength }
    catch { throw new Error('PDFium has no free callback slot for saving this edit.') }
  }
  const previous = table.get(ptr)
  table.set(ptr, wrapJsFunctionForWasm(callback))
  return { ptr, cleanup: () => { try { table.set(ptr, previous) } catch { /* best effort */ } } }
}

function savePdfiumDocument(module: PdfiumRuntime, documentIdx: number) {
  const chunks: Uint8Array[] = []
  const callback = installWriteCallback(module, (_self, data, size) => {
    if (!data || size < 0) return 0
    chunks.push(module.HEAPU8.slice(data, data + size))
    return 1
  })
  const writerPtr = module.wasmExports.malloc(8)
  try {
    const view = new DataView(module.HEAPU8.buffer)
    view.setInt32(writerPtr, 1, true)
    view.setInt32(writerPtr + 4, callback.ptr, true)
    if (!module._FPDF_SaveAsCopy(documentIdx, writerPtr, 2)) throw new Error('PDFium could not save the edited PDF.')
  } finally {
    module.wasmExports.free(writerPtr)
    callback.cleanup()
  }
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  if (!length) throw new Error('PDFium saved no bytes for the edited document.')
  const output = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length }
  return output.buffer
}

export type NativeTextReplaceResult = { bytes: ArrayBuffer; notice?: string }

function writeAscii(module: PdfiumRuntime, value: string) {
  const ptr = module.wasmExports.malloc(value.length + 1)
  for (let i = 0; i < value.length; i++) module.HEAPU8[ptr + i] = value.charCodeAt(i) & 0x7f
  module.HEAPU8[ptr + value.length] = 0
  return ptr
}

function readFontBaseName(module: PdfiumRuntime, font: number) {
  const length = module._FPDFFont_GetBaseFontName(font, 0, 0)
  if (!length || length > 512) return ''
  const ptr = module.wasmExports.malloc(length)
  try {
    const written = module._FPDFFont_GetBaseFontName(font, ptr, length)
    return written ? new TextDecoder('latin1').decode(module.HEAPU8.slice(ptr, ptr + Math.max(0, written - 1))) : ''
  } finally { module.wasmExports.free(ptr) }
}

/** Pick the closest built-in PDF font (Times / Helvetica / Courier, with weight and slant). */
export function chooseStandardFont(baseName: string, flags: number, weight: number, italicAngle: number) {
  const name = baseName.replace(/^[A-Z]{6}\+/, '')
  const mono = (flags & 1) !== 0 || /mono|courier|consolas|menlo|typewriter/i.test(name)
  const sans = /sans|arial|helvet|calibri|verdana|tahoma|inter|roboto|gothic|segoe/i.test(name)
  const serif = !mono && (!sans && ((flags & 2) !== 0 || /serif|times|georgia|garamond|roman|minion|cambria|palatino|book/i.test(name)))
  const bold = weight >= 600 || (flags & 0x40000) !== 0 || /bold|black|heavy|semibold|demi/i.test(name)
  const italic = (flags & 64) !== 0 || Math.abs(italicAngle) > 1 || /italic|oblique/i.test(name)
  if (mono) return `Courier${bold || italic ? '-' : ''}${bold ? 'Bold' : ''}${italic ? 'Oblique' : ''}`
  if (serif) return bold && italic ? 'Times-BoldItalic' : bold ? 'Times-Bold' : italic ? 'Times-Italic' : 'Times-Roman'
  return `Helvetica${bold || italic ? '-' : ''}${bold ? 'Bold' : ''}${italic ? 'Oblique' : ''}`
}

function readCharsOfObject(module: PdfiumRuntime, page: number, object: number) {
  const textPage = module._FPDFText_LoadPage(page)
  if (!textPage) return ''
  try { return readTextObject(module, object, textPage) } finally { module._FPDFText_ClosePage(textPage) }
}

function sameText(a: string, b: string) {
  return a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()
}

/**
 * Replace an existing text line.
 *
 * Embedded fonts are usually subsets that only contain the glyphs the original
 * document used, and PDFium silently drops characters it cannot encode. We read
 * the edited line back; if anything was lost we redo the edit with the closest
 * built-in font (same position, size, colour and transform) so what the user typed
 * is exactly what is written, and we tell them the font was substituted.
 */
async function replaceNativeTextObjectUnchecked(bytes: ArrayBuffer, selection: NativeTextSelection, nextText: string): Promise<NativeTextReplaceResult> {
  if (!nextText.length) throw new Error('Use Delete text line to remove this text completely.')

  const direct = await withDocument(bytes, (module, document) => {
    const page = module._FPDF_LoadPage(document.documentIdx, selection.page)
    if (!page) throw new Error('The selected PDF page could not be loaded.')
    const removed: number[] = []
    try {
      const objects = findSelectedTextObjects(module, page, selection)
      const anchor = objects[0]
      const encoded = encodeUtf16(module, nextText)
      try {
        if (!module._FPDFText_SetText(anchor, encoded.ptr)) throw new Error('PDFium rejected this text replacement.')
      } finally { module.wasmExports.free(encoded.ptr) }

      for (const object of objects.slice(1)) {
        if (!module._FPDFPage_RemoveObject(page, object)) throw new Error('PDFium could not consolidate this fragmented text line.')
        removed.push(object)
      }

      if (!module._FPDFPage_GenerateContent(page)) throw new Error('PDFium could not regenerate this page after the text edit.')
      const complete = sameText(readCharsOfObject(module, page, anchor), nextText)
      const saved = savePdfiumDocument(module, document.documentIdx)
      for (const object of removed) module._FPDFPageObj_Destroy(object)
      removed.length = 0
      return { saved, complete }
    } finally {
      for (const object of removed) module._FPDFPageObj_Destroy(object)
      module._FPDF_ClosePage(page)
    }
  })
  if (direct.complete) return { bytes: direct.saved }

  // Fallback: rebuild the line in a built-in font.
  return withDocument(bytes, (module, document) => {
    const page = module._FPDF_LoadPage(document.documentIdx, selection.page)
    if (!page) throw new Error('The selected PDF page could not be loaded.')
    const scratch = module.wasmExports.malloc(64)
    let fontNamePtr = 0
    const oldObjects: number[] = []
    try {
      const objects = findSelectedTextObjects(module, page, selection)
      const anchor = objects[0]
      const font = module._FPDFTextObj_GetFont(anchor)
      const view = () => new DataView(module.HEAPU8.buffer)
      let angle = 0
      if (font && module._FPDFFont_GetItalicAngle(font, scratch)) angle = view().getInt32(scratch, true)
      const standard = chooseStandardFont(
        font ? readFontBaseName(module, font) : '',
        font ? module._FPDFFont_GetFlags(font) : 0,
        font ? module._FPDFFont_GetWeight(font) : 400,
        angle,
      )
      const fontSize = module._FPDFTextObj_GetFontSize?.(anchor) || 12

      // Capture the original geometry and colour before touching anything.
      const original = { left: 0, bottom: 0, right: 0, top: 0 }
      if (!module._FPDFPageObj_GetBounds(anchor, scratch, scratch + 4, scratch + 8, scratch + 12)) throw new Error('Could not read the position of this text.')
      original.left = view().getFloat32(scratch, true)
      original.bottom = view().getFloat32(scratch + 4, true)
      original.right = view().getFloat32(scratch + 8, true)
      original.top = view().getFloat32(scratch + 12, true)
      const matrix = [1, 0, 0, 1, 0, 0]
      if (module._FPDFPageObj_GetMatrix(anchor, scratch + 16)) for (let i = 0; i < 6; i++) matrix[i] = view().getFloat32(scratch + 16 + i * 4, true)
      let color: [number, number, number, number] = [0, 0, 0, 255]
      if (module._FPDFPageObj_GetFillColor(anchor, scratch + 48, scratch + 52, scratch + 56, scratch + 60)) {
        color = [view().getUint32(scratch + 48, true), view().getUint32(scratch + 52, true), view().getUint32(scratch + 56, true), view().getUint32(scratch + 60, true)]
      }

      fontNamePtr = writeAscii(module, standard)
      const replacement = module._FPDFPageObj_NewTextObj(document.documentIdx, fontNamePtr, fontSize)
      if (!replacement) throw new Error('Could not create replacement text.')
      const encoded = encodeUtf16(module, nextText)
      try {
        if (!module._FPDFText_SetText(replacement, encoded.ptr)) throw new Error('PDFium rejected this text replacement.')
      } finally { module.wasmExports.free(encoded.ptr) }
      module._FPDFPageObj_SetFillColor(replacement, color[0], color[1], color[2], color[3])
      if (matrix.every(Number.isFinite) && (matrix[0] !== 1 || matrix[3] !== 1 || matrix[1] !== 0 || matrix[2] !== 0)) {
        const m = scratch + 16
        for (let i = 0; i < 6; i++) view().setFloat32(m + i * 4, matrix[i], true)
        module._FPDFPageObj_SetMatrix(replacement, m)
      }
      // Built-in fonts are often narrower than the embedded one; match the original's average
      // character width so the line keeps its visual weight (clamped to stay subtle).
      if (module._FPDFPageObj_GetBounds(replacement, scratch, scratch + 4, scratch + 8, scratch + 12)) {
        const width = view().getFloat32(scratch + 8, true) - view().getFloat32(scratch, true)
        const originalWidth = original.right - original.left
        const originalLength = Math.max(1, selection.text.replace(/\s+/g, ' ').trim().length)
        const nextLength = Math.max(1, nextText.replace(/\s+/g, ' ').trim().length)
        if (width > 0 && originalWidth > 0) {
          const scale = Math.min(1.25, Math.max(0.9, (originalWidth / originalLength) / (width / nextLength)))
          if (Math.abs(scale - 1) > 0.02) module._FPDFPageObj_Transform(replacement, scale, 0, 0, scale, 0, 0)
        }
      }
      // Align the new line's baseline-left with the original (robust to matrix conventions).
      if (module._FPDFPageObj_GetBounds(replacement, scratch, scratch + 4, scratch + 8, scratch + 12)) {
        const left = view().getFloat32(scratch, true)
        const bottom = view().getFloat32(scratch + 4, true)
        module._FPDFPageObj_Transform(replacement, 1, 0, 0, 1, original.left - left, original.bottom - bottom)
      }
      module._FPDFPage_InsertObject(page, replacement)

      if (!sameText(readCharsOfObject(module, page, replacement), nextText)) {
        const got = readCharsOfObject(module, page, replacement)
        const lost = Array.from(new Set(Array.from(nextText).filter((c) => c.trim() && !got.includes(c)))).slice(0, 8).join(' ')
        throw new Error(`These characters can't be written in this document's fonts${lost ? `: ${lost}` : ''}. Remove them or edit with a different line.`)
      }
      for (const object of objects) {
        if (!module._FPDFPage_RemoveObject(page, object)) throw new Error('PDFium could not replace the original text line.')
        oldObjects.push(object)
      }
      if (!module._FPDFPage_GenerateContent(page)) throw new Error('PDFium could not regenerate this page after the text edit.')
      const saved = savePdfiumDocument(module, document.documentIdx)
      for (const object of oldObjects) module._FPDFPageObj_Destroy(object)
      oldObjects.length = 0
      return { bytes: saved, notice: `Text updated. This font doesn't contain every character you typed, so the line now uses ${standard.replace('-', ' ')}.` }
    } finally {
      for (const object of oldObjects) module._FPDFPageObj_Destroy(object)
      if (fontNamePtr) module.wasmExports.free(fontNamePtr)
      module.wasmExports.free(scratch)
      module._FPDF_ClosePage(page)
    }
  })
}

export async function replaceNativeTextObject(bytes: ArrayBuffer, selection: NativeTextSelection, nextText: string): Promise<ArrayBuffer> {
  return (await replaceNativeTextObjectDetailed(bytes, selection, nextText)).bytes
}

async function deleteNativeTextObjectUnchecked(bytes: ArrayBuffer, selection: NativeTextSelection): Promise<ArrayBuffer> {
  return withDocument(bytes, (module, document) => {
    const page = module._FPDF_LoadPage(document.documentIdx, selection.page)
    if (!page) throw new Error('The selected PDF page could not be loaded.')
    const removed: number[] = []
    try {
      const objects = findSelectedTextObjects(module, page, selection)
      for (const object of objects) {
        if (!module._FPDFPage_RemoveObject(page, object)) throw new Error('PDFium could not remove this text line.')
        removed.push(object)
      }
      if (!module._FPDFPage_GenerateContent(page)) throw new Error('PDFium could not regenerate the page after deleting text.')
      const saved = savePdfiumDocument(module, document.documentIdx)
      for (const object of removed) module._FPDFPageObj_Destroy(object)
      removed.length = 0
      return saved
    } finally {
      for (const object of removed) module._FPDFPageObj_Destroy(object)
      module._FPDF_ClosePage(page)
    }
  })
}


/** Page area (fractions) the edit is allowed to change: the old line, widened for longer text. */
function editedRegion(selection: NativeTextSelection, newLength: number): NormRect {
  const grow = Math.max(1, newLength / Math.max(1, selection.text.length)) * 1.25
  return { x: selection.x, y: selection.y, width: Math.min(1 - selection.x, selection.width * grow), height: selection.height }
}

/** The area an edit may change, in user space: the old line plus room for longer replacement text. */
function editedUserRegion(info: TextPatchInfo, oldLength: number, newLength: number): UserRect {
  const grow = Math.max(1, newLength / Math.max(1, oldLength)) * 1.25
  const { left, bottom, right, top } = info.bounds
  const extra = Math.max(right - left, top - bottom) * (grow - 1)
  return { left: left - 2, bottom: bottom - 2, right: right + 2 + extra, top: top + 2 + extra }
}

/**
 * Everything the content-stream patcher needs to know about the selected line, read from PDFium:
 * which top-level text objects it is (by order on the page), how many glyph codes each has, and
 * where/how the replacement should be drawn.
 */
async function inspectTextForPatch(bytes: ArrayBuffer, selection: NativeTextSelection): Promise<TextPatchInfo> {
  return withDocument(bytes, (module, document) => {
    const page = module._FPDF_LoadPage(document.documentIdx, selection.page)
    if (!page) throw new Error('The selected PDF page could not be loaded.')
    const scratch = module.wasmExports.malloc(96)
    try {
      const objects = findSelectedTextObjects(module, page, selection)
      const flat = flattenObjects(module, page)
      const entryOf = new Map(flat.map((entry) => [entry.object, entry]))
      const containerPath = entryOf.get(objects[0])?.path ?? []
      const samePath = (a: number[], b: number[]) => a.length === b.length && a.every((value, i) => value === b[i])
      if (objects.some((object) => !samePath(entryOf.get(object)?.path ?? [], containerPath))) {
        throw new Error('This line is made of text from different page elements and cannot be edited safely.')
      }
      // Ordinal of each text object among the text objects of its own container (the page or one form).
      const ordinalOf = new Map<number, number>()
      let ordinal = 0
      for (const entry of flat) {
        if (entry.type === OBJECT_TEXT && samePath(entry.path, containerPath)) ordinalOf.set(entry.object, ordinal++)
      }
      const textPage = module._FPDFText_LoadPage(page)
      if (!textPage) throw new Error('The page text could not be loaded.')
      const counts = new Map<number, number>()
      const firstChar = new Map<number, number>()
      const boxes = new Map<number, { l: number; r: number; b: number; t: number }>()
      try {
        const chars = module._FPDFText_CountChars(textPage)
        for (let i = 0; i < chars; i++) {
          if (module._FPDFText_IsGenerated(textPage, i)) continue
          const owner = module._FPDFText_GetTextObject(textPage, i)
          if (!owner) continue
          counts.set(owner, (counts.get(owner) || 0) + 1)
          if (!firstChar.has(owner)) firstChar.set(owner, i)
          if (module._FPDFText_GetCharBox(textPage, i, scratch + 48, scratch + 56, scratch + 64, scratch + 72)) {
            const l = new DataView(module.HEAPU8.buffer).getFloat64(scratch + 48, true)
            const r = new DataView(module.HEAPU8.buffer).getFloat64(scratch + 56, true)
            const b = new DataView(module.HEAPU8.buffer).getFloat64(scratch + 64, true)
            const t = new DataView(module.HEAPU8.buffer).getFloat64(scratch + 72, true)
            const prev = boxes.get(owner)
            boxes.set(owner, prev ? { l: Math.min(prev.l, l), r: Math.max(prev.r, r), b: Math.min(prev.b, b), t: Math.max(prev.t, t) } : { l, r, b, t })
          }
        }
        const view = () => new DataView(module.HEAPU8.buffer)
        const anchor = objects[0]
        const first = firstChar.get(anchor)
        if (first === undefined) throw new Error('The selected text could not be located.')
        module._FPDFText_GetCharOrigin(textPage, first, scratch, scratch + 8)
        const origin = { x: view().getFloat64(scratch, true), y: view().getFloat64(scratch + 8, true) }
        const fontSize = module._FPDFText_GetFontSize(textPage, first) || module._FPDFTextObj_GetFontSize?.(anchor) || 12
        const angle = (module._FPDFText_GetCharAngle(textPage, first) * 180) / Math.PI
        let color: [number, number, number] = [0, 0, 0]
        if (module._FPDFPageObj_GetFillColor(anchor, scratch + 16, scratch + 20, scratch + 24, scratch + 28)) {
          color = [view().getUint32(scratch + 16, true), view().getUint32(scratch + 20, true), view().getUint32(scratch + 24, true)]
        }
        let width = 0
        for (const object of objects) {
          if (module._FPDFPageObj_GetBounds(object, scratch + 32, scratch + 36, scratch + 40, scratch + 44)) {
            width += Math.hypot(view().getFloat32(scratch + 40, true) - view().getFloat32(scratch + 32, true), Math.abs(angle) > 1 ? view().getFloat32(scratch + 44, true) - view().getFloat32(scratch + 36, true) : 0)
          }
        }
        // Inside a Form XObject, font size and object bounds are in the form's own units; the characters'
        // on-page boxes are in page units, so derive size and width from those instead.
        let measuredSize = fontSize
        if (containerPath.length) {
          const anchorBox = boxes.get(anchor)
          if (anchorBox) measuredSize = (anchorBox.t - anchorBox.b) / 0.98
          width = objects.reduce((sum, object) => { const box = boxes.get(object); return sum + (box ? box.r - box.l : 0) }, 0)
        }
        const font = module._FPDFTextObj_GetFont(anchor)
        const standardFont = chooseStandardFont(
          font ? readFontBaseName(module, font) : '',
          font ? module._FPDFFont_GetFlags(font) : 0,
          font ? module._FPDFFont_GetWeight(font) : 400,
          0,
        )
        const ordinals = objects.map((object) => ordinalOf.get(object))
        if (ordinals.some((value) => value === undefined)) throw new Error('The selected text could not be matched to the page content.')
        const union = objects.reduce((acc, object) => {
          const box = boxes.get(object)
          return box ? { left: Math.min(acc.left, box.l), bottom: Math.min(acc.bottom, box.b), right: Math.max(acc.right, box.r), top: Math.max(acc.top, box.t) } : acc
        }, { left: Infinity, bottom: Infinity, right: -Infinity, top: -Infinity })
        return {
          bounds: union,
          ordinals: ordinals as number[],
          charCounts: objects.map((object) => counts.get(object) || 0),
          topLevelTextCount: ordinal,
          containerPath,
          origin, angle, fontSize: measuredSize, color, width, standardFont,
        }
      } finally { module._FPDFText_ClosePage(textPage) }
    } finally {
      module.wasmExports.free(scratch)
      module._FPDF_ClosePage(page)
    }
  })
}

/**
 * Replace a text line. PDFium rewrites the whole page when saving, which silently damages pages with
 * gradients, patterns or soft masks. The result is therefore compared with the original render; if
 * anything outside the edited line changed, the original content stream is patched instead.
 */
export async function replaceNativeTextObjectDetailed(bytes: ArrayBuffer, selection: NativeTextSelection, nextText: string): Promise<NativeTextReplaceResult> {
  const region = editedRegion(selection, nextText.length)
  // Text inside a Form XObject cannot be saved by PDFium's page rewrite; patch the stream directly.
  const first = await inspectTextForPatch(bytes, selection).catch(() => null)
  const guardRegion: Array<NormRect | UserRect> = [first ? editedUserRegion(first, selection.text.length, nextText.length) : region]
  if (!first || first.containerPath.length === 0) {
    const direct = await replaceNativeTextObjectUnchecked(bytes, selection, nextText)
    if (await changedOutside(bytes, direct.bytes, selection.page, guardRegion) <= DAMAGE_THRESHOLD) return direct
  }

  const info = first ?? await inspectTextForPatch(bytes, selection)
  const patched = await patchTextInContentStream(bytes, selection.page, info, nextText)
  if (await changedOutside(bytes, patched, selection.page, [editedUserRegion(info, selection.text.length, nextText.length)]) > DAMAGE_THRESHOLD) {
    throw new Error('This page could not be edited without changing other content, so nothing was changed.')
  }
  return { bytes: patched, notice: `Text updated. This page has gradients or transparency, so the line was rewritten in ${info.standardFont.replace('-', ' ')} to keep everything else exactly as it was.` }
}

export async function deleteNativeTextObject(bytes: ArrayBuffer, selection: NativeTextSelection): Promise<ArrayBuffer> {
  const region = editedRegion(selection, selection.text.length)
  const first = await inspectTextForPatch(bytes, selection).catch(() => null)
  const guardRegion: Array<NormRect | UserRect> = [first ? editedUserRegion(first, selection.text.length, selection.text.length) : region]
  if (!first || first.containerPath.length === 0) {
    const direct = await deleteNativeTextObjectUnchecked(bytes, selection)
    if (await changedOutside(bytes, direct, selection.page, guardRegion) <= DAMAGE_THRESHOLD) return direct
  }

  const info = first ?? await inspectTextForPatch(bytes, selection)
  const patched = await patchTextInContentStream(bytes, selection.page, info, null)
  if (await changedOutside(bytes, patched, selection.page, [editedUserRegion(info, selection.text.length, selection.text.length)]) > DAMAGE_THRESHOLD) {
    throw new Error('This page could not be edited without changing other content, so nothing was changed.')
  }
  return patched
}

export type PageRect = { left: number; bottom: number; right: number; top: number }
export type RedactionJob = { pageIndex: number; rects: PageRect[] }
export type PageRedactionResult = { bytes: ArrayBuffer; unsafePages: number[] }

const OBJECT_TEXT = 1
const OBJECT_IMAGE = 3
const OBJECT_SHADING = 4
const OBJECT_FORM = 5

function rectsOverlap(a: PageRect, b: PageRect) {
  return a.left < b.right && a.right > b.left && a.bottom < b.top && a.top > b.bottom
}

function overlapFraction(box: PageRect, rects: PageRect[]) {
  const area = Math.max(0, box.right - box.left) * Math.max(0, box.top - box.bottom)
  let best = 0
  for (const rect of rects) {
    if (!rectsOverlap(box, rect)) continue
    if (area <= 0) { best = 1; continue }
    const width = Math.min(box.right, rect.right) - Math.max(box.left, rect.left)
    const height = Math.min(box.top, rect.top) - Math.max(box.bottom, rect.bottom)
    best = Math.max(best, (Math.max(0, width) * Math.max(0, height)) / area)
  }
  return best
}

type RedactChar = { index: number; code: number; box: PageRect; ox: number; oy: number; hit: boolean }

/**
 * Remove the content under redaction rectangles while keeping the rest of each page as real
 * PDF content. Text under a box is removed character by character; images that are fully
 * covered are removed. A page is reported as unsafe (and left untouched) when anything under
 * a box cannot be removed precisely (partially covered images, shadings, nested forms, text
 * that could not be rebuilt) so the caller can rasterize just that page.
 */
export async function redactPageContent(bytes: ArrayBuffer, jobs: RedactionJob[]): Promise<PageRedactionResult> {
  return withDocument(bytes, (module, document) => {
    const unsafePages: number[] = []
    const scratch = module.wasmExports.malloc(256)
    const view = () => new DataView(module.HEAPU8.buffer)
    const destroyAfterSave: number[] = []

    try {
      for (const job of jobs) {
        const page = module._FPDF_LoadPage(document.documentIdx, job.pageIndex)
        if (!page) { unsafePages.push(job.pageIndex); continue }
        const removedHere: number[] = []
        let commit = false
        try {
          const count = module._FPDFPage_CountObjects(page)
          const toRemove = new Set<number>()
          let unsafe = false

          // 1. Non-text content under a box.
          for (let i = 0; i < count && !unsafe; i++) {
            const object = module._FPDFPage_GetObject(page, i)
            const type = module._FPDFPageObj_GetType(object)
            if (type === OBJECT_TEXT) continue
            if (!module._FPDFPageObj_GetBounds(object, scratch, scratch + 4, scratch + 8, scratch + 12)) continue
            const bounds: PageRect = {
              left: view().getFloat32(scratch, true), bottom: view().getFloat32(scratch + 4, true),
              right: view().getFloat32(scratch + 8, true), top: view().getFloat32(scratch + 12, true),
            }
            if (!job.rects.some((rect) => rectsOverlap(bounds, rect))) continue
            if (type === OBJECT_IMAGE) {
              const covered = job.rects.some((rect) => bounds.left >= rect.left && bounds.right <= rect.right && bounds.bottom >= rect.bottom && bounds.top <= rect.top)
              if (covered) toRemove.add(object); else unsafe = true
            } else if (type === OBJECT_SHADING || type === OBJECT_FORM) {
              unsafe = true
            }
            // Plain vector paths are only covered, never carrying text content.
          }
          if (unsafe) { unsafePages.push(job.pageIndex); continue }

          // 2. Text under a box, character by character.
          const textPage = module._FPDFText_LoadPage(page)
          if (!textPage) { unsafePages.push(job.pageIndex); continue }
          const byObject = new Map<number, RedactChar[]>()
          try {
            const chars = module._FPDFText_CountChars(textPage)
            for (let i = 0; i < chars; i++) {
              if (module._FPDFText_IsGenerated(textPage, i)) continue
              const owner = module._FPDFText_GetTextObject(textPage, i)
              if (!owner) continue
              if (!module._FPDFText_GetCharBox(textPage, i, scratch, scratch + 8, scratch + 16, scratch + 24)) continue
              const box: PageRect = {
                left: view().getFloat64(scratch, true), right: view().getFloat64(scratch + 8, true),
                bottom: view().getFloat64(scratch + 16, true), top: view().getFloat64(scratch + 24, true),
              }
              module._FPDFText_GetCharOrigin(textPage, i, scratch + 32, scratch + 40)
              const list = byObject.get(owner) || []
              list.push({
                index: i, code: module._FPDFText_GetUnicode(textPage, i), box,
                ox: view().getFloat64(scratch + 32, true), oy: view().getFloat64(scratch + 40, true),
                hit: overlapFraction(box, job.rects) >= 0.2,
              })
              byObject.set(owner, list)
            }
          } finally { module._FPDFText_ClosePage(textPage) }

          for (const [object, list] of byObject) {
            if (!list.some((item) => item.hit)) continue
            if (list.every((item) => item.hit)) { toRemove.add(object); continue }

            const font = module._FPDFTextObj_GetFont(object)
            const fontSize = module._FPDFTextObj_GetFontSize?.(object) || 12
            const matrix = [1, 0, 0, 1, 0, 0]
            if (module._FPDFPageObj_GetMatrix(object, scratch + 64)) for (let m = 0; m < 6; m++) matrix[m] = view().getFloat32(scratch + 64 + m * 4, true)
            let color: [number, number, number, number] = [0, 0, 0, 255]
            if (module._FPDFPageObj_GetFillColor(object, scratch + 96, scratch + 100, scratch + 104, scratch + 108)) {
              color = [view().getUint32(scratch + 96, true), view().getUint32(scratch + 100, true), view().getUint32(scratch + 104, true), view().getUint32(scratch + 108, true)]
            }
            const renderMode = module._FPDFTextObj_GetTextRenderMode(object)
            if (!font) { unsafe = true; break }

            const segments: RedactChar[][] = []
            let current: RedactChar[] = []
            for (const item of list) {
              if (item.hit) { if (current.length) segments.push(current); current = [] } else current.push(item)
            }
            if (current.length) segments.push(current)

            const created: number[] = []
            for (const segment of segments) {
              const text = segment.map((item) => String.fromCodePoint(item.code > 0 && item.code <= 0x10ffff ? item.code : 32)).join('')
              const rebuilt = module._FPDFPageObj_CreateTextObj(document.documentIdx, font, fontSize)
              if (!rebuilt) { unsafe = true; break }
              const encoded = encodeUtf16(module, text)
              try {
                if (!module._FPDFText_SetText(rebuilt, encoded.ptr)) { unsafe = true; break }
              } finally { module.wasmExports.free(encoded.ptr) }
              const m = scratch + 128
              for (let k = 0; k < 6; k++) view().setFloat32(m + k * 4, matrix[k], true)
              module._FPDFPageObj_SetMatrix(rebuilt, m)
              module._FPDFPageObj_SetFillColor(rebuilt, color[0], color[1], color[2], color[3])
              if (renderMode >= 0) module._FPDFTextObj_SetTextRenderMode(rebuilt, renderMode)
              module._FPDFPage_InsertObject(page, rebuilt)
              created.push(rebuilt)
              const dx = segment[0].ox - list[0].ox
              const dy = segment[0].oy - list[0].oy
              if (Math.abs(dx) > 1e-4 || Math.abs(dy) > 1e-4) module._FPDFPageObj_Transform(rebuilt, 1, 0, 0, 1, dx, dy)
            }
            if (unsafe) break
            toRemove.add(object)
          }
          if (unsafe) { unsafePages.push(job.pageIndex); continue }

          for (const object of toRemove) {
            if (!module._FPDFPage_RemoveObject(page, object)) { unsafe = true; break }
            removedHere.push(object)
          }
          if (unsafe) { unsafePages.push(job.pageIndex); continue }

          // 3. Verify nothing readable remains under any box (also catches text nested in forms).
          const verifyPage = module._FPDFText_LoadPage(page)
          if (verifyPage) {
            try {
              const bufferBytes = 8192 * 2
              const buffer = module.wasmExports.malloc(bufferBytes)
              try {
                for (const rect of job.rects) {
                  // Shrink slightly so only characters genuinely inside the box are tested.
                  const padX = (rect.right - rect.left) * 0.02
                  const padY = (rect.top - rect.bottom) * 0.05
                  const written = module._FPDFText_GetBoundedText(verifyPage, rect.left + padX, rect.top - padY, rect.right - padX, rect.bottom + padY, buffer, 8192)
                  if (written > 0 && /\S/.test(decodeUtf16(module, buffer, written * 2 + 2))) { unsafe = true; break }
                }
              } finally { module.wasmExports.free(buffer) }
            } finally { module._FPDFText_ClosePage(verifyPage) }
          }
          if (unsafe) { unsafePages.push(job.pageIndex); continue }

          if (!module._FPDFPage_GenerateContent(page)) throw new Error('PDFium could not regenerate a redacted page.')
          commit = true
        } finally {
          // Objects removed from the page are ours to free, whether or not we kept the change.
          if (commit) destroyAfterSave.push(...removedHere); else for (const object of removedHere) module._FPDFPageObj_Destroy(object)
          module._FPDF_ClosePage(page)
        }
      }

      const saved = savePdfiumDocument(module, document.documentIdx)
      for (const object of destroyAfterSave) module._FPDFPageObj_Destroy(object)
      return { bytes: saved, unsafePages }
    } finally {
      module.wasmExports.free(scratch)
    }
  })
}
