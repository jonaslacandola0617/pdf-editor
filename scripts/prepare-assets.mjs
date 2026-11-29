import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'

const source = resolve('node_modules/pdfjs-dist/standard_fonts')
const destination = resolve('public/pdfjs-standard-fonts')

if (!existsSync(source)) {
  throw new Error('PDF.js standard font assets are missing. Run npm install first.')
}

rmSync(destination, { recursive: true, force: true })
mkdirSync(destination, { recursive: true })
cpSync(source, destination, { recursive: true })

// Self-host the OCR runtime so the app never needs a third-party CDN.
const ocrDestination = resolve('public/ocr')
rmSync(ocrDestination, { recursive: true, force: true })
mkdirSync(ocrDestination, { recursive: true })
const ocrFiles = [
  ['node_modules/tesseract.js/dist/worker.min.js', 'worker.min.js'],
  ['node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', 'eng.traineddata.gz'],
]
for (const [from, to] of ocrFiles) {
  if (!existsSync(resolve(from))) throw new Error(`OCR asset missing: ${from}. Run npm install first.`)
  cpSync(resolve(from), resolve(ocrDestination, to))
}
const coreDir = resolve('node_modules/tesseract.js-core')
for (const name of ['tesseract-core-lstm', 'tesseract-core-simd-lstm', 'tesseract-core-relaxedsimd-lstm']) {
  for (const ext of ['.wasm.js']) {
    const file = resolve(coreDir, name + ext)
    if (existsSync(file)) cpSync(file, resolve(ocrDestination, name + ext))
  }
}
