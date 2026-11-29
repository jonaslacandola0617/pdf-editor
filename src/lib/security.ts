import { createQpdfRunner } from 'qpdf-run'
import qpdfWorkerUrl from 'qpdf-run/worker?url'
import qpdfJsUrl from 'qpdf-run/qpdf.js?url'
import qpdfWasmUrl from 'qpdf-run/qpdf.wasm?url'

let runnerPromise: ReturnType<typeof createQpdfRunner> | null = null

async function getRunner() {
  if (!runnerPromise) {
    runnerPromise = createQpdfRunner({
      workerUrl: qpdfWorkerUrl,
      qpdfJsUrl,
      wasmUrl: qpdfWasmUrl,
      timeoutMs: 60000,
    })
  }
  return runnerPromise
}

/** Start the QPDF worker ahead of time so the first page operation is not slowed by WASM startup. */
export function warmUpQpdf() {
  void getRunner().catch(() => { runnerPromise = null })
}

async function runOne(bytes: ArrayBuffer, args: string[]) {
  const runner = await getRunner()
  const output = await runner.runOne({
    input: new Uint8Array(bytes.slice(0)),
    inputName: 'input.pdf',
    outputName: 'output.pdf',
    args,
  })
  return output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength) as ArrayBuffer
}

/**
 * Rewrite a PDF through QPDF so objects that are no longer reachable from the page tree
 * (for example the original content of an edited or redacted page) are not carried along.
 */
export async function rewritePdf(bytes: ArrayBuffer) {
  return runOne(bytes, ['--object-streams=generate', '--', 'input.pdf', 'output.pdf'])
}

/**
 * Build a document from the given pages (0-based, in order, repeats allowed) with QPDF.
 * Unlike copying pages into a new document, this keeps form fields, metadata, bookmarks and
 * page labels, and discards the content of pages that were left out.
 */
export async function selectPagesPdf(bytes: ArrayBuffer, order: number[]) {
  if (!order.length) throw new Error('Choose at least one page.')
  return runOne(bytes, ['input.pdf', '--pages', '.', order.map((index) => index + 1).join(','), '--', 'output.pdf'])
}

export async function optimizePdf(bytes: ArrayBuffer) {
  return runOne(bytes, [
    '--object-streams=generate',
    '--stream-data=compress',
    '--recompress-flate',
    '--compression-level=9',
    '--linearize',
    '--',
    'input.pdf',
    'output.pdf',
  ])
}

export async function encryptPdf(bytes: ArrayBuffer, userPassword: string, ownerPassword?: string) {
  if (!userPassword) throw new Error('Enter a password first.')
  const owner = ownerPassword || `${userPassword}-owner`
  return runOne(bytes, [
    '--encrypt',
    userPassword,
    owner,
    '256',
    '--',
    'input.pdf',
    'output.pdf',
  ])
}

export async function decryptPdf(bytes: ArrayBuffer, password: string) {
  return runOne(bytes, [
    `--password=${password}`,
    '--decrypt',
    '--',
    'input.pdf',
    'output.pdf',
  ])
}
