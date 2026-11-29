import { test, expect, type Page } from './fixtures'
import { readFile } from 'node:fs/promises'

// Redacting on a page with gradients/transparency must not corrupt the rest of the page. Pages that PDFium
// cannot rewrite faithfully fall back to a rendered image, so the covered text is still gone and nothing turns black.
const fixture = 'tests/assets/gradient-page.pdf'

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

test('redacting on a gradient page removes the text and leaves the gradients intact', async ({ page }, testInfo) => {
  test.setTimeout(180_000)
  await page.goto('/')
  await page.locator('input[type="file"]').first().setInputFiles(fixture)
  await expect(page.locator('.pdf-page canvas').first()).toBeVisible({ timeout: 20_000 })
  await page.waitForTimeout(1500)
  const before = await darkPercent(page)

  await page.locator('.forge-editor-switch').getByRole('button', { name: 'Review', exact: true }).click()
  await page.getByTitle('Redact').click()
  const span = page.locator('.pdf-text-layer span').filter({ hasText: 'Revenue grew' }).first()
  await expect(span).toBeAttached({ timeout: 20_000 })
  const box = await span.boundingBox()
  if (!box) throw new Error('text line has no box')
  await page.mouse.move(box.x - 2, box.y - 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width + 2, box.y + box.height + 2, { steps: 8 })
  await page.mouse.up()
  await expect(page.locator('.box-annotation.redaction')).toHaveCount(1)

  await page.getByTitle('Document tools').click()
  const tools = page.locator('.advanced-modal')
  await tools.locator('.advanced-category-rail').getByRole('button', { name: /Security & privacy/i }).click()
  await tools.locator('.advanced-tool-rail').getByRole('button', { name: 'Secure redaction', exact: true }).click()
  await tools.getByRole('button', { name: 'Apply marked redactions' }).click()
  await expect(page.locator('.stage-top-hint')).toContainText('Applying secure redactions complete', { timeout: 90_000 })
  await page.locator('.advanced-modal > header .icon-btn').click()
  await page.waitForTimeout(1500)

  // Only the black redaction box may add dark pixels; the gradients must not.
  expect(await darkPercent(page)).toBeLessThan(before + 4)

  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export PDF' }).click()
  const exported = testInfo.outputPath('gradient-redacted.pdf')
  await (await download).saveAs(exported)
  expect(await pageText(exported)).not.toContain('Revenue grew by twelve percent')
})
