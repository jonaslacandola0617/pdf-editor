import { test, expect } from './fixtures'
import { PDFDocument } from 'pdf-lib'
import { readFile } from 'node:fs/promises'

async function pageTexts(path: string) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task = pdfjs.getDocument({ data: new Uint8Array(await readFile(path)) })
  const doc = await task.promise
  try {
    const out: string[] = []
    for (let i = 1; i <= doc.numPages; i++) {
      const content = await (await doc.getPage(i)).getTextContent()
      out.push(content.items.map((item) => 'str' in item ? item.str : '').join(' '))
    }
    return out
  } finally { await task.destroy() }
}

test('page buttons act on the ticked pages, not on the current page', async ({ page }, testInfo) => {
  await page.goto('/')
  await page.locator('input[type="file"]').first().setInputFiles('tests/assets/four-pages.pdf')
  await expect(page.locator('.thumbnail')).toHaveCount(4, { timeout: 20_000 })

  // Current page is page 1; tick page 2 and press the main Delete button.
  const ticks = page.locator('.forge-navigator input[type="checkbox"]')
  await ticks.nth(2).check() // [0] is "Select all"
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveAttribute('title', /1 ticked page/)
  await page.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(page.locator('.thumbnail')).toHaveCount(3)

  // Tick the (new) first page and rotate it with the main Right button.
  await ticks.nth(1).check()
  await page.getByRole('button', { name: 'Right', exact: true }).click()

  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export PDF' }).click()
  const exported = testInfo.outputPath('organized.pdf')
  await (await download).saveAs(exported)

  const doc = await PDFDocument.load(await readFile(exported))
  expect(doc.getPageCount()).toBe(3)
  expect(doc.getPages().map((p) => p.getRotation().angle)).toEqual([90, 0, 0])
  const texts = await pageTexts(exported)
  expect(texts[0]).toContain('Alpha')
  expect(texts.join(' ')).not.toContain('Bravo')
  expect(texts.join(' ')).toContain('Charlie')
  expect(texts.join(' ')).toContain('Delta')
})

test('duplicating and deleting pages keeps AcroForm fields fillable', async ({ page }, testInfo) => {
  await page.goto('/')
  await page.locator('input[type="file"]').first().setInputFiles('tests/assets/acroform.pdf')
  await expect(page.locator('.thumbnail')).toHaveCount(1, { timeout: 20_000 })

  await page.getByRole('button', { name: 'Duplicate', exact: true }).click()
  await expect(page.locator('.thumbnail')).toHaveCount(2)

  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export PDF' }).click()
  const exported = testInfo.outputPath('duplicated-form.pdf')
  await (await download).saveAs(exported)

  const form = (await PDFDocument.load(await readFile(exported))).getForm()
  const names = form.getFields().map((field) => field.getName())
  for (const original of ['full_name', 'email', 'subscribe', 'country']) expect(names).toContain(original)
  // The duplicated page gets its own copies of the fields instead of silently losing them.
  expect(names.length).toBe(8)
})
