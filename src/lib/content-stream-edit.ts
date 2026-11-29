import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  StandardFonts,
  decodePDFRawStream,
  degrees,
  rgb,
} from 'pdf-lib'

/**
 * Surgical text editing for pages that PDFium cannot safely rewrite.
 *
 * PDFium regenerates the page's whole content stream on save and drops what it cannot express
 * (gradients, patterns, soft masks...). Here the original content stream is kept byte-for-byte:
 * only the text-showing operators of the edited line are removed, and the replacement text is
 * appended as new content (pdf-lib wraps the original in q/Q so the new text starts in a clean state).
 */

// ---------------------------------------------------------------- content stream scanner

export type ScannedOp = {
  name: string
  /** First byte of the operands that belong to this operator (end of the previous operator). */
  operandStart: number
  /** Byte range of the operator token itself. */
  start: number
  end: number
  /** Decoded byte length of each string operand (strings inside an array are summed). */
  stringBytes: number
  operandNames: string[]
  operandNumbers: number[]
}

const isSpace = (c: number) => c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32
const isDelimiter = (c: number) => c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25

/** Length in bytes of the literal string starting at `i` ('('), and the index after it. */
function readLiteralString(data: Uint8Array, i: number) {
  let depth = 0
  let bytes = 0
  let p = i
  while (p < data.length) {
    const c = data[p]
    if (c === 0x5c) { // backslash
      const next = data[p + 1]
      if (next >= 0x30 && next <= 0x37) { // \ddd
        let n = 1
        while (n < 3 && data[p + 1 + n] >= 0x30 && data[p + 1 + n] <= 0x37) n++
        p += 1 + n; bytes++
      } else if (next === 0x0d) { p += data[p + 2] === 0x0a ? 3 : 2 } // line continuation
      else if (next === 0x0a) { p += 2 }
      else { p += 2; bytes++ }
      continue
    }
    if (c === 0x28) { depth++; if (depth > 1) bytes++; p++; continue }
    if (c === 0x29) { depth--; p++; if (depth === 0) return { bytes, next: p }; bytes++; continue }
    bytes++; p++
  }
  return { bytes, next: p }
}

function readHexString(data: Uint8Array, i: number) {
  let digits = 0
  let p = i + 1
  while (p < data.length && data[p] !== 0x3e) { if (!isSpace(data[p])) digits++; p++ }
  return { bytes: Math.ceil(digits / 2), next: p + 1 }
}

export function scanContentStream(data: Uint8Array): ScannedOp[] {
  const ops: ScannedOp[] = []
  let operandStart = 0
  let stringBytes = 0
  let names: string[] = []
  let numbers: number[] = []
  const reset = (end: number) => { operandStart = end; stringBytes = 0; names = []; numbers = [] }
  const decoder = new TextDecoder('latin1')
  let i = 0
  while (i < data.length) {
    const c = data[i]
    if (isSpace(c)) { i++; continue }
    if (c === 0x25) { while (i < data.length && data[i] !== 0x0a && data[i] !== 0x0d) i++; continue } // comment
    if (c === 0x28) { const s = readLiteralString(data, i); stringBytes += s.bytes; i = s.next; continue }
    if (c === 0x3c && data[i + 1] === 0x3c) { // dictionary: skip as a single operand
      let depth = 0
      while (i < data.length) {
        if (data[i] === 0x3c && data[i + 1] === 0x3c) { depth++; i += 2 }
        else if (data[i] === 0x3e && data[i + 1] === 0x3e) { depth--; i += 2; if (depth === 0) break }
        else if (data[i] === 0x28) i = readLiteralString(data, i).next
        else i++
      }
      continue
    }
    if (c === 0x3c) { const s = readHexString(data, i); stringBytes += s.bytes; i = s.next; continue }
    if (c === 0x5b) { // array: strings inside count towards the operand
      let depth = 0
      while (i < data.length) {
        if (data[i] === 0x5b) { depth++; i++ }
        else if (data[i] === 0x5d) { depth--; i++; if (depth === 0) break }
        else if (data[i] === 0x28) { const s = readLiteralString(data, i); stringBytes += s.bytes; i = s.next }
        else if (data[i] === 0x3c && data[i + 1] !== 0x3c) { const s = readHexString(data, i); stringBytes += s.bytes; i = s.next }
        else i++
      }
      continue
    }
    if (c === 0x2f) { // name
      let j = i + 1
      while (j < data.length && !isSpace(data[j]) && !isDelimiter(data[j])) j++
      names.push(decoder.decode(data.subarray(i + 1, j)))
      i = j
      continue
    }
    if (c === 0x5d || c === 0x7b || c === 0x7d || c === 0x29 || c === 0x3e) { i++; continue }
    // number or operator
    let j = i
    while (j < data.length && !isSpace(data[j]) && !isDelimiter(data[j])) j++
    const token = decoder.decode(data.subarray(i, j))
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(token)) { numbers.push(Number(token)); i = j; continue }
    if (token === 'true' || token === 'false' || token === 'null') { i = j; continue }
    if (token === 'BI') { // inline image: skip to the end marker
      let k = j
      let found = -1
      while (k < data.length - 2) {
        if (isSpace(data[k]) && data[k + 1] === 0x45 && data[k + 2] === 0x49 && (k + 3 >= data.length || isSpace(data[k + 3]))) { found = k + 3; break }
        k++
      }
      const end = found === -1 ? data.length : found
      ops.push({ name: 'BI', operandStart, start: i, end, stringBytes: 0, operandNames: [], operandNumbers: [] })
      i = end
      reset(end)
      continue
    }
    ops.push({ name: token, operandStart, start: i, end: j, stringBytes, operandNames: names, operandNumbers: numbers })
    i = j
    reset(j)
  }
  return ops
}

const SHOW = new Set(['Tj', 'TJ', "'", '"'])

/** The text-showing operators that PDFium turns into one text object each (empty strings make none). */
export function listShowOps(ops: ScannedOp[]) {
  const fontStack: Array<string | null> = []
  let font: string | null = null
  const shows: Array<{ index: number; font: string | null; stringBytes: number }> = []
  ops.forEach((op, index) => {
    if (op.name === 'q') fontStack.push(font)
    else if (op.name === 'Q') font = fontStack.pop() ?? font
    else if (op.name === 'Tf' && op.operandNames.length) font = op.operandNames[op.operandNames.length - 1]
    else if (SHOW.has(op.name) && op.stringBytes > 0) shows.push({ index, font, stringBytes: op.stringBytes })
  })
  return shows
}

// ---------------------------------------------------------------- applying the edit

export type TextPatchInfo = {
  /** Ordinal (0-based) of each selected text object among the page's top-level text objects. */
  ordinals: number[]
  /** Glyph codes PDFium counted in each selected object. */
  charCounts: number[]
  topLevelTextCount: number
  /** Which Form XObject holds the text: index among the forms of each container, outermost first. Empty = the page itself. */
  containerPath: number[]
  /** Baseline origin of the first character in PDF user space, rotation in degrees, effective size. */
  origin: { x: number; y: number }
  angle: number
  fontSize: number
  color: [number, number, number]
  /** Combined width of the removed text in user space (to keep following text in place). */
  width: number
  standardFont: string
  /** Union of the selected characters' boxes in PDF user space. */
  bounds: { left: number; bottom: number; right: number; top: number }
}

const STANDARD: Record<string, StandardFonts> = {
  'Times-Roman': StandardFonts.TimesRoman, 'Times-Bold': StandardFonts.TimesRomanBold, 'Times-Italic': StandardFonts.TimesRomanItalic, 'Times-BoldItalic': StandardFonts.TimesRomanBoldItalic,
  Helvetica: StandardFonts.Helvetica, 'Helvetica-Bold': StandardFonts.HelveticaBold, 'Helvetica-Oblique': StandardFonts.HelveticaOblique, 'Helvetica-BoldOblique': StandardFonts.HelveticaBoldOblique,
  Courier: StandardFonts.Courier, 'Courier-Bold': StandardFonts.CourierBold, 'Courier-Oblique': StandardFonts.CourierOblique, 'Courier-BoldOblique': StandardFonts.CourierBoldOblique,
}

function pageContentStreams(pdf: PDFDocument, pageIndex: number) {
  const page = pdf.getPage(pageIndex)
  const contents = page.node.Contents()
  const streams: PDFStream[] = []
  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) { const s = contents.lookup(i); if (s instanceof PDFStream) streams.push(s) }
  } else if (contents instanceof PDFStream) streams.push(contents)
  return streams
}

function pageResources(pdf: PDFDocument, pageIndex: number): PDFDict | undefined {
  let node: PDFDict | undefined = pdf.getPage(pageIndex).node
  for (let depth = 0; node && depth < 16; depth++) {
    const found = pdf.context.lookupMaybe(node.get(PDFName.of('Resources')), PDFDict)
    if (found) return found
    node = pdf.context.lookupMaybe(node.get(PDFName.of('Parent')), PDFDict)
  }
  return undefined
}

type FormTarget = { ref: PDFRef | null; stream: PDFStream; resources: PDFDict | undefined }

/** The Form XObject reached by following `path` (k-th form drawn by `Do` at each level). */
function resolveForm(pdf: PDFDocument, pageIndex: number, path: number[]): FormTarget {
  const unusual = 'This text is inside a page element that could not be located safely.'
  let bytes: Uint8Array = (() => {
    const chunks = pageContentStreams(pdf, pageIndex).map((s) => decodeStream(s))
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length + 1, 0))
    let at = 0
    for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; out[at++] = 0x0a }
    return out
  })()
  let resources = pageResources(pdf, pageIndex)
  let target: FormTarget | null = null
  for (const wanted of path) {
    const xobjects = resources && pdf.context.lookupMaybe(resources.get(PDFName.of('XObject')), PDFDict)
    if (!xobjects) throw new Error(unusual)
    const forms: Array<{ name: string; ref: PDFRef | null; stream: PDFStream }> = []
    for (const op of scanContentStream(bytes)) {
      if (op.name !== 'Do' || !op.operandNames.length) continue
      const name = op.operandNames[op.operandNames.length - 1]
      const raw = xobjects.get(PDFName.of(name))
      const stream = pdf.context.lookupMaybe(raw, PDFStream)
      if (stream && stream.dict.get(PDFName.of('Subtype'))?.toString() === '/Form') forms.push({ name, ref: raw instanceof PDFRef ? raw : null, stream })
    }
    const chosen = forms[wanted]
    if (!chosen) throw new Error(unusual)
    if (forms.filter((form) => form.name === chosen.name).length > 1) throw new Error('This text is in a graphic that is reused on the page, so editing it would change every copy.')
    bytes = decodeStream(chosen.stream)
    resources = pdf.context.lookupMaybe(chosen.stream.dict.get(PDFName.of('Resources')), PDFDict) ?? resources
    target = { ref: chosen.ref, stream: chosen.stream, resources }
  }
  if (!target) throw new Error(unusual)
  return target
}

function decodeStream(stream: PDFStream) {
  return stream instanceof PDFRawStream ? decodePDFRawStream(stream).decode() : stream.getContents()
}

function fontIsTwoByte(pdf: PDFDocument, resources: PDFDict | undefined, fontName: string | null) {
  if (!fontName) return false
  const fonts = resources && pdf.context.lookupMaybe(resources.get(PDFName.of('Font')), PDFDict)
  const font = fonts && pdf.context.lookupMaybe(fonts.get(PDFName.of(fontName)), PDFDict)
  return font?.get(PDFName.of('Subtype'))?.toString() === '/Type0'
}

/**
 * Remove the selected text objects' operators from the content stream (keeping everything else
 * byte-for-byte) and, when `nextText` is given, draw it in the closest built-in font.
 * Throws a user-readable Error if the page cannot be patched with confidence.
 */
export async function patchTextInContentStream(bytes: ArrayBuffer, pageIndex: number, info: TextPatchInfo, nextText: string | null): Promise<ArrayBuffer> {
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true })
  const form = info.containerPath.length ? resolveForm(pdf, pageIndex, info.containerPath) : null
  const streams = form ? [form.stream] : pageContentStreams(pdf, pageIndex)
  if (!streams.length) throw new Error('This page has no content stream to edit.')
  const resources = form ? form.resources : pageResources(pdf, pageIndex)
  const chunks = streams.map(decodeStream)
  const total = chunks.reduce((sum, chunk) => sum + chunk.length + 1, 0)
  const data = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; data[offset++] = 0x0a }

  const ops = scanContentStream(data)
  const shows = listShowOps(ops)
  const unsure = 'This text could not be edited safely because the page structure is unusual. Use Add text and cover the old text, or redact it.'
  if (shows.length !== info.topLevelTextCount) throw new Error(unsure)
  const targets = info.ordinals.map((ordinal, n) => ({ show: shows[ordinal], expected: info.charCounts[n] }))
  for (const { show, expected } of targets) {
    if (!show) throw new Error(unsure)
    const codes = fontIsTwoByte(pdf, resources, show.font) ? show.stringBytes / 2 : show.stringBytes
    if (codes !== expected) throw new Error(unsure)
  }

  // Remove the shows from the end so offsets stay valid. A removed show that is followed by another
  // show before any repositioning leaves a kerning-only TJ so the following text does not shift.
  const POSITION = new Set(['Tm', 'Td', 'TD', 'T*', 'ET', 'BT'])
  const edits = targets.map(({ show }) => show.index).sort((a, b) => b - a)
  const patched: number[] = []
  let output: Uint8Array = data
  for (const opIndex of edits) {
    const op = ops[opIndex]
    let followedByShow = false
    for (let k = opIndex + 1; k < ops.length; k++) {
      if (POSITION.has(ops[k].name)) break
      if (SHOW.has(ops[k].name) && ops[k].stringBytes > 0) { followedByShow = true; break }
    }
    const advance = followedByShow && info.fontSize > 0 ? Math.round((info.width / info.fontSize) * 1000 / Math.max(1, edits.length)) : 0
    const replacement = advance ? new TextEncoder().encode(`[${-advance}] TJ`) : new Uint8Array(0)
    const merged = new Uint8Array(output.length - (op.end - op.operandStart) + replacement.length)
    merged.set(output.subarray(0, op.operandStart), 0)
    merged.set(replacement, op.operandStart)
    merged.set(output.subarray(op.end), op.operandStart + replacement.length)
    output = merged
    patched.push(opIndex)
  }

  const page = pdf.getPage(pageIndex)
  if (form) {
    // Rewrite the group's own stream in place (same dictionary, uncompressed) so the page layout is untouched.
    const dict = form.stream.dict.clone()
    dict.delete(PDFName.of('Filter'))
    dict.delete(PDFName.of('DecodeParms'))
    dict.set(PDFName.of('Length'), PDFNumber.of(output.length))
    if (!form.ref) throw new Error('This text is in an embedded graphic that cannot be edited safely.')
    pdf.context.assign(form.ref, PDFRawStream.of(dict, output))
  } else {
    page.node.set(PDFName.of('Contents'), pdf.context.register(pdf.context.flateStream(output)))
  }

  if (nextText !== null) {
    const fontKey = STANDARD[info.standardFont] || StandardFonts.Helvetica
    const font = await pdf.embedFont(fontKey)
    let size = info.fontSize
    try {
      font.widthOfTextAtSize(nextText, size) // throws for characters outside WinAnsi
    } catch {
      const lost = Array.from(new Set(Array.from(nextText).filter((ch) => { try { font.widthOfTextAtSize(ch, 10); return false } catch { return true } }))).slice(0, 8).join(' ')
      throw new Error(`These characters can't be written on this page${lost ? `: ${lost}` : ''}. Remove them or edit with a different line.`)
    }
    // Keep the line's visual weight: match the original average character width within a sane range.
    const originalLength = Math.max(1, info.charCounts.reduce((a, b) => a + b, 0))
    const newWidth = font.widthOfTextAtSize(nextText, size)
    if (newWidth > 0 && info.width > 0) {
      const scale = Math.min(1.25, Math.max(0.9, (info.width / originalLength) / (newWidth / Math.max(1, nextText.length))))
      size = size * scale
    }
    page.drawText(nextText, {
      x: info.origin.x,
      y: info.origin.y,
      size,
      font,
      color: rgb(info.color[0] / 255, info.color[1] / 255, info.color[2] / 255),
      rotate: degrees(info.angle),
    })
  }
  return (await pdf.save()).buffer as ArrayBuffer
}
