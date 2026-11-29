import { test, expect, type Page } from './fixtures'
import { readFile } from 'node:fs/promises'

// Many producers (PowerPoint, Canva, Figma, Chrome with blend modes) wrap page content in Form XObjects
// (transparency groups). Text inside them must be editable, and the rest of the page must stay untouched.
const fixture = 'tests/assets/transparency-group.pdf'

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

test('text inside a transparency group can be edited without disturbing the rest of the page', async ({ page }, testInfo) => {
  await page.goto('/')
  await page.locator('input[type="file"]').first().setInputFiles(fixture)
  await expect(page.locator('.pdf-page canvas').first()).toBeVisible({ timeout: 20_000 })
  await page.waitForTimeout(1500)
  const before = await darkPercent(page)

  await page.getByTitle('Edit existing text').click()
  const span = page.locator('.pdf-text-layer span').filter({ hasText: 'Paragraph line one' }).first()
  await expect(span).toBeAttached({ timeout: 20_000 })
  await span.click()
  const editor = page.getByRole('textbox', { name: 'Edit selected PDF text directly on page' })
  await expect(editor).toBeVisible({ timeout: 30_000 })
  await editor.fill('EDITED paragraph 9921')
  await page.locator('.stage-top-hint').click()
  await expect(editor).toHaveCount(0, { timeout: 60_000 })
  await page.waitForTimeout(1500)
  expect(await darkPercent(page)).toBeLessThan(before + 1)

  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export PDF' }).click()
  const exported = testInfo.outputPath('group-edited.pdf')
  await (await download).saveAs(exported)
  const text = await pageText(exported)
  expect(text).toContain('EDITED paragraph 9921')
  expect(text).not.toContain('Paragraph line one that can be edited safely')
  for (const kept of ['Gradient hero banner', 'Multiply blended note', 'Translucent dark panel', 'Final plain paragraph']) {
    expect(text).toContain(kept)
  }
})
