import { test, expect } from './fixtures'

async function open(page: import('@playwright/test').Page) {
  await page.goto('/')
  await page.locator('input[type="file"]').first().setInputFiles('tests/assets/four-pages.pdf')
  await expect(page.locator('.thumbnail')).toHaveCount(4, { timeout: 20_000 })
}

test('the tools pane drives real tools, shows the active one, filters and remembers collapse', async ({ page }) => {
  await page.setViewportSize({ width: 1500, height: 900 })
  // Start from the default once; a reload later in the test must keep the saved choice.
  await page.addInitScript(() => {
    if (sessionStorage.getItem('tool-pane-test-seeded')) return
    sessionStorage.setItem('tool-pane-test-seeded', '1')
    localStorage.removeItem('pdf-forge-tool-pane')
  })
  await open(page)
  const pane = page.getByRole('complementary', { name: 'Tools' })
  await expect(pane).toBeVisible()
  await expect(pane.getByRole('menuitem', { name: 'Edit text' })).toBeVisible()

  // A comment tool switches to Review and becomes the active tool.
  await pane.getByRole('menuitem', { name: 'Highlight' }).click()
  await expect(page.locator('.editor-toolbar .tool-group button.active')).toHaveAttribute('title', 'Highlight')
  await expect(pane.getByRole('menuitem', { name: 'Highlight' })).toHaveAttribute('aria-current', 'true')

  // Document tools open directly on the requested tool.
  await pane.getByRole('menuitem', { name: 'Password protect' }).click()
  await expect(page.locator('.advanced-modal')).toBeVisible()
  await expect(page.locator('.advanced-modal').getByLabel('Open password')).toBeVisible()
  await page.locator('.advanced-modal > header .icon-btn').click()

  // Search narrows the list.
  await pane.getByLabel('Search tools').fill('redact')
  await expect(pane.getByRole('menuitem')).toHaveCount(2)
  await pane.getByLabel('Search tools').fill('')

  // Collapse to the rail; the choice survives a reload.
  await page.getByRole('button', { name: 'Collapse tools pane' }).click()
  await expect(page.locator('.forge-editor-workbench')).toHaveAttribute('data-tool-pane', 'rail')
  await page.reload()
  await page.locator('input[type="file"]').first().setInputFiles('tests/assets/four-pages.pdf')
  await expect(page.locator('.forge-editor-workbench')).toHaveAttribute('data-tool-pane', 'rail', { timeout: 20_000 })
})

test('the tools pane never covers the page canvas or toolbar at common desktop widths', async ({ page }) => {
  for (const width of [1100, 1280, 1920]) {
    await page.setViewportSize({ width, height: 900 })
    await open(page)
    const [paneBox, canvasBox, barBox] = await Promise.all([
      page.getByRole('complementary', { name: 'Tools' }).boundingBox(),
      page.locator('.document-stage').boundingBox(),
      page.locator('.editor-toolbar').boundingBox(),
    ])
    expect(paneBox && canvasBox && barBox, `layout boxes at ${width}`).toBeTruthy()
    expect(canvasBox!.x + canvasBox!.width, `canvas ends before the pane at ${width}`).toBeLessThanOrEqual(paneBox!.x + 1)
    expect(barBox!.x + barBox!.width, `toolbar ends before the pane at ${width}`).toBeLessThanOrEqual(paneBox!.x + 1)
  }
})
