import { test, expect, type Page } from './fixtures'
import { readFile } from 'node:fs/promises'

// Regression: editing text on a page with gradient fills, shadows and transparency used to turn those
// shapes black (PDFium rewrites the whole page content and cannot write pattern fills). The fixture is a
// Chrome "Save as PDF" page with a gradient heading, an SVG gradient box and a translucent callout.
const fixture = 'tests/assets/gradient-page.pdf'

/** Percentage of near-black pixels on the first rendered page. */
async function darkPercent(page: Page) {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('.pdf-page canvas')!
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data
    let dark = 0
    let total = 0
    for (let i = 0; i < data.length; i += 16) { total++; if (data[i] < 40 && data[i + 1] < 40 && data[i + 2] < 40) dark++ }
    return (100 * dark) / total
  })
}

async function pageText(path: string) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task = pdfjs.getDocument({ data: new Uint8Array(await readFile(path)) })
  try {
    const doc = await task.promise
    const content = await (await doc.getPage(1)).getTextContent()
    return content.items.map((item) => ('str' in item ? item.str : '')).join(' ')
  } finally { await task.destroy() }
}

test('editing text keeps gradients and transparency intact and changes only the chosen line', async ({ page }, testInfo) => {
  await page.goto('/')
  await page.locator('input[type="file"]').first().setInputFiles(fixture)
  await expect(page.locator('.pdf-page canvas').first()).toBeVisible({ timeout: 20_000 })
  await page.waitForTimeout(1500)
  const before = await darkPercent(page)
  expect(before).toBeLessThan(1)

  await page.getByTitle('Edit existing text').click()
  const span = page.locator('.pdf-text-layer span').filter({ hasText: 'Revenue grew' }).first()
  await expect(span).toBeAttached({ timeout: 20_000 })
  await span.click()
  const editor = page.getByRole('textbox', { name: 'Edit selected PDF text directly on page' })
  await expect(editor).toBeVisible({ timeout: 20_000 })
  await editor.fill('EDITED headline sentence 4471')
  await page.locator('.stage-top-hint').click()
  await expect(editor).toHaveCount(0, { timeout: 60_000 })
  await page.waitForTimeout(1500)

  // Nothing turned black.
  expect(await darkPercent(page)).toBeLessThan(before + 1)
  await expect(page.locator('.stage-top-hint')).toContainText(/updated/i)

  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export PDF' }).click()
  const exported = testInfo.outputPath('gradient-edited.pdf')
  await (await download).saveAs(exported)

  const text = await pageText(exported)
  expect(text).toContain('EDITED headline sentence 4471')
  expect(text).not.toContain('Revenue grew by twelve percent')
  // Every other line survived.
  expect(text).toContain('Quarterly Business Review')
  expect(text).toContain('Second paragraph with')
  expect(text).toContain('Colored large text line to edit.')
  expect(text).toContain('SVG text on gradient')
})
