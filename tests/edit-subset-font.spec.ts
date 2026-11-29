import { test, expect } from './fixtures'
import { execFileSync } from 'node:child_process'
import { PDFDocument } from 'pdf-lib'
import { readFile } from 'node:fs/promises'

// Embedded fonts are usually subsets. Characters whose glyphs are not embedded used to be
// silently dropped on edit ("FIFTEEN" became "EEN"). The editor must now keep every character,
// substituting a built-in font for the edited line and telling the user.
// LibreOffice-generated PDF whose DejaVu Serif font is an embedded subset (no F/I/T capitals).
const fixture = 'tests/assets/subset-font.pdf'

function pdftotext(path: string) {
  try { return execFileSync('pdftotext', ['-layout', path, '-'], { encoding: 'utf8' }) } catch { return null }
}

test('editing a subset-font line keeps characters that are missing from the embedded font', async ({ page }, testInfo) => {
  await page.goto('/')
  await page.locator('input[type="file"]').first().setInputFiles(fixture)
  await expect(page.locator('.pdf-page canvas').first()).toBeVisible({ timeout: 20_000 })

  await page.getByTitle('Edit existing text').click()
  const span = page.locator('.pdf-text-layer span').filter({ hasText: 'Revenue grew' }).first()
  await expect(span).toBeAttached({ timeout: 20_000 })
  await span.click()
  const editor = page.getByRole('textbox', { name: 'Edit selected PDF text directly on page' })
  await expect(editor).toBeVisible({ timeout: 20_000 })
  await editor.fill('Revenue grew by FIFTEEN percent.')
  await page.locator('.stage-top-hint').click()
  await expect(editor).toHaveCount(0, { timeout: 30_000 })
  await expect(page.locator('.stage-top-hint')).toContainText(/Times Roman/i)

  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export PDF' }).click()
  const exported = testInfo.outputPath('subset-edited.pdf')
  await (await download).saveAs(exported)

  // The exported file must be a valid PDF and keep the neighbouring text.
  const doc = await PDFDocument.load(await readFile(exported))
  expect(doc.getPageCount()).toBe(2)
  const text = pdftotext(exported)
  if (text !== null) {
    expect(text).toContain('FIFTEEN')
    expect(text).toContain('Contact: jane.doe@example.com')
    expect(text).not.toContain('twelve percent')
  }

  // And the edit must be visible when the exported file is reopened in the app.
  await page.getByTitle('Close document').click()
  await page.locator('input[type="file"]').first().setInputFiles(exported)
  await expect(page.locator('.pdf-page canvas').first()).toBeVisible({ timeout: 20_000 })
  await page.getByTitle('Select').click()
  const search = page.getByPlaceholder('Find in document')
  await search.fill('FIFTEEN')
  await search.press('Enter')
  await expect(page.locator('.stage-top-hint')).toContainText('1 matching page', { timeout: 20_000 })
})
