import { test, expect } from './fixtures'
import { PDFDocument } from 'pdf-lib'
import { readFile } from 'node:fs/promises'

// Acrobat-style filling: click a field on the page and type. The fixture was produced by a
// different tool (reportlab) so this covers real-world field dictionaries, not our own output.
test('fills text, checkbox and dropdown fields directly on the page and exports real form values', async ({ page }, testInfo) => {
  await page.goto('/')
  await page.locator('input[type="file"]').first().setInputFiles('tests/assets/acroform.pdf')
  await expect(page.locator('.pdf-page canvas').first()).toBeVisible({ timeout: 20_000 })
  await expect(page.locator('.form-fill-widget')).toHaveCount(4, { timeout: 20_000 })

  const name = page.getByRole('textbox', { name: 'full_name' })
  await name.click()
  await page.keyboard.type('Jonas L')
  await page.keyboard.press('Enter')
  await expect(page.locator('.stage-top-hint')).toContainText('Form field updated')

  const email = page.getByRole('textbox', { name: 'email' })
  await email.click()
  await page.keyboard.type('jonas@example.com')
  await email.blur()

  await page.getByRole('checkbox', { name: 'subscribe' }).click()
  await expect(page.getByRole('checkbox', { name: 'subscribe' })).toHaveAttribute('aria-checked', 'true')
  await page.getByLabel('country').selectOption('Philippines')
  await expect(page.getByLabel('country')).toHaveValue('Philippines')

  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export PDF' }).click()
  const exported = testInfo.outputPath('filled-form.pdf')
  await (await download).saveAs(exported)

  const form = (await PDFDocument.load(await readFile(exported))).getForm()
  expect(form.getTextField('full_name').getText()).toBe('Jonas L')
  expect(form.getTextField('email').getText()).toBe('jonas@example.com')
  expect(form.getCheckBox('subscribe').isChecked()).toBe(true)
  expect(form.getDropdown('country').getSelected()).toEqual(['Philippines'])
})
