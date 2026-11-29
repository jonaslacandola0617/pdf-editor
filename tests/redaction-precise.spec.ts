import { test, expect, type Page } from './fixtures'
import { readFile } from 'node:fs/promises'

// Secure redaction must remove only what is under the box. It used to replace every page that
// contained a mark with a 144-dpi image, destroying the text layer of everything else on it.
const fixture = 'tests/assets/subset-font.pdf'

async function textFromPdf(path: string) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task = pdfjs.getDocument({ data: new Uint8Array(await readFile(path)) })
  const doc = await task.promise
  try {
    const pages: string[] = []
    for (let i = 1; i <= doc.numPages; i++) {
      const content = await (await doc.getPage(i)).getTextContent()
      pages.push(content.items.map((item) => 'str' in item ? item.str : '').join(' '))
    }
    return pages
  } finally { await task.destroy() }
}

async function dragOnPdf(page: Page, fromX: number, fromY: number, toX: number, toY: number) {
  const box = await page.locator('.pdf-page').first().boundingBox()
  if (!box) throw new Error('PDF page has no bounding box')
  await page.mouse.move(box.x + box.width * fromX, box.y + box.height * fromY)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * toX, box.y + box.height * toY, { steps: 12 })
  await page.mouse.up()
}

test('secure redaction removes only the covered text and keeps the rest of the page as real text', async ({ page }, testInfo) => {
  test.setTimeout(180_000)
  await page.goto('/')
  await page.locator('input[type="file"]').first().setInputFiles(fixture)
  await expect(page.locator('.pdf-page canvas').first()).toBeVisible({ timeout: 20_000 })

  await page.locator('.forge-editor-switch').getByRole('button', { name: 'Review', exact: true }).click()
  await page.getByTitle('Redact').click()
  await dragOnPdf(page, 0.455, 0.136, 0.655, 0.168) // "SSN 123-45-6789"
  await expect(page.locator('.box-annotation.redaction')).toHaveCount(1)

  await page.getByTitle('Document tools').click()
  const tools = page.locator('.advanced-modal')
  await expect(tools).toBeVisible()
  await tools.locator('.advanced-category-rail').getByRole('button', { name: /Security & privacy/i }).click()
  await tools.locator('.advanced-tool-rail').getByRole('button', { name: 'Secure redaction', exact: true }).click()
  await tools.getByRole('button', { name: 'Apply marked redactions' }).click()
  await expect(page.locator('.stage-top-hint')).toContainText('Applying secure redactions complete', { timeout: 90_000 })
  await page.locator('.advanced-modal > header .icon-btn').click()

  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export PDF' }).click()
  const exported = testInfo.outputPath('redacted-precise.pdf')
  await (await download).saveAs(exported)

  const [first, second] = await textFromPdf(exported)
  expect(first).not.toContain('123-45-6789')
  expect(first).not.toContain('SSN')
  // Everything else on the redacted page is still real, selectable text (page was not rasterized).
  expect(first).toContain('Annual Report 2026')
  expect(first).toContain('jane.doe@example.com')
  expect(first).toContain('Revenue grew by twelve percent')
  expect(second).toContain('Second page body text')
})
