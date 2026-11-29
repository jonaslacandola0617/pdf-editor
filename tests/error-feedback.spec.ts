import { test, expect } from './fixtures'

// Failures must be visible wherever the user is: the status line is hidden on the home screen and in Edit mode.
test('opening an unreadable file tells the user instead of doing nothing', { annotation: { type: 'expect-console-errors', description: 'the handled failure is logged' } }, async ({ page }) => {
  await page.goto('/')
  await page.locator('input[type="file"]').first().setInputFiles('tests/assets/not-a-pdf.pdf')
  await expect(page.getByRole('alert')).toContainText(/does not look like a valid PDF/i, { timeout: 15_000 })
  await page.getByRole('button', { name: 'Dismiss message' }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('a rejected text edit explains why while in Edit mode', { annotation: { type: 'expect-console-errors', description: 'the handled failure is logged' } }, async ({ page }) => {
  await page.goto('/')
  await page.locator('input[type="file"]').first().setInputFiles('tests/assets/subset-font.pdf')
  await expect(page.locator('.pdf-page canvas').first()).toBeVisible({ timeout: 20_000 })
  await page.getByTitle('Edit existing text').click()
  const span = page.locator('.pdf-text-layer span').filter({ hasText: 'Revenue grew' }).first()
  await expect(span).toBeAttached({ timeout: 20_000 })
  await span.click()
  const editor = page.getByRole('textbox', { name: 'Edit selected PDF text directly on page' })
  await expect(editor).toBeVisible({ timeout: 20_000 })
  await editor.fill('Ωmega 日本語 sample')
  await page.locator('.stage-top-hint').click()
  await expect(page.getByRole('alert')).toContainText(/can.t be written|could not/i, { timeout: 30_000 })
})
