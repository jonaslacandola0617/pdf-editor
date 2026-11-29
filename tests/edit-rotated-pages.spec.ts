import { test, expect } from './fixtures'
import { readFile } from 'node:fs/promises'

// The render-fidelity guard compares a page before and after an edit. On pages with a built-in /Rotate it once
// looked at the wrong area and refused valid edits ("could not be edited without changing other content").
for (const rotation of [90, 180, 270]) {
  test(`editing text works on a page rotated ${rotation} degrees`, async ({ page }, testInfo) => {
    await page.goto('/')
    await page.locator('input[type="file"]').first().setInputFiles(`tests/assets/rotated-${rotation}.pdf`)
    await expect(page.locator('.pdf-page canvas').first()).toBeVisible({ timeout: 20_000 })
    await page.getByTitle('Edit existing text').click()
    const span = page.locator('.pdf-text-layer span').filter({ hasText: 'Revenue grew' }).first()
    await expect(span).toBeAttached({ timeout: 20_000 })
    await span.click()
    const editor = page.getByRole('textbox', { name: 'Edit selected PDF text directly on page' })
    await expect(editor).toBeVisible({ timeout: 20_000 })
    await editor.fill(`ROTATED EDIT ${rotation}`)
    await page.locator('.stage-top-hint').click()
    await expect(editor).toHaveCount(0, { timeout: 60_000 })
    await expect(page.getByRole('alert')).toHaveCount(0)

    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: 'Export PDF' }).click()
    const exported = testInfo.outputPath(`rotated-${rotation}.pdf`)
    await (await download).saveAs(exported)
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = pdfjs.getDocument({ data: new Uint8Array(await readFile(exported)) })
    try {
      const content = await (await (await task.promise).getPage(1)).getTextContent()
      const text = content.items.map((item) => ('str' in item ? item.str : '')).join('')
      expect(text.replace(/\s+/g, '')).toContain(`ROTATEDEDIT${rotation}`)
      expect(text).not.toContain('Revenue grew by twelve percent')
    } finally { await task.destroy() }
  })
}
