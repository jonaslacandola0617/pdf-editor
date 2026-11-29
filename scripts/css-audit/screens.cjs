#!/usr/bin/env node
/*
 * Capture reference screenshots of the main UI states (dark + light) and, optionally, CSS usage data.
 *
 *   node scripts/css-audit/screens.cjs --out DIR [--base-url URL] [--themes dark,light]
 *                                      [--usage FILE] [--winners FILE]
 *
 *   --out       directory for the PNGs
 *   --base-url  app to drive (default http://127.0.0.1:4181, i.e. `vite preview` of a production build)
 *   --usage     also write rule-usage data (use the DEV server: Vite injects styles inline there)
 *   --winners   also write cascade-winner data (DEV server; slow: inspects every element in every state)
 *
 * Animations are frozen and transient toasts hidden so two captures of the same build are comparable.
 */
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require('playwright-core')
const { startUsage, stopUsage, WinnerAnalyzer } = require('./cdp.cjs')

const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback }
const out = opt('out')
if (!out) { console.error('usage: screens.cjs --out DIR [--base-url URL] [--themes dark,light] [--usage FILE] [--winners FILE]'); process.exit(2) }
const baseUrl = opt('base-url', 'http://127.0.0.1:4181')
const themes = opt('themes', 'dark,light').split(',')
const usageFile = opt('usage')
const winnersFile = opt('winners')
fs.mkdirSync(out, { recursive: true })

const root = path.resolve(__dirname, '..', '..')
const DOC = path.join(root, 'tests/assets/subset-font.pdf') // two pages, real text, subset fonts
const FORM = path.join(root, 'tests/assets/acroform.pdf') // text, checkbox and dropdown fields

const FREEZE = `*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}
.stage-top-hint,.ocr-activity,[class*="ocr-toast"],[class*="ocr-activity"]{display:none!important}`
const failures = []
const analyzer = winnersFile ? new WinnerAnalyzer() : null
const usageTrackers = []
const usageSheets = []

async function openApp(context, file, width = 1440, height = 900) {
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  if (usageFile) usageTrackers.push(await startUsage(page))
  await page.setViewportSize({ width, height })
  await page.goto(`${baseUrl}/`)
  await page.addStyleTag({ content: FREEZE })
  await page.waitForTimeout(500)
  if (file) {
    await (await page.$('input[type=file]')).setInputFiles(file)
    await page.waitForTimeout(2500)
  }
  return page
}

async function shot(page, name) {
  if (analyzer) await analyzer.analyze(page).catch((e) => failures.push(`analyze ${name}: ${e.message.split('\n')[0]}`))
  await page.waitForTimeout(name.includes('mobile') ? 1800 : 350)
  await page.screenshot({ path: path.join(out, `${name}.png`) })
}

async function step(name, fn) {
  try { await fn() } catch (e) { failures.push(`${name}: ${e.message.split('\n')[0]}`) }
}

async function closeContext(context) {
  for (const tracker of usageTrackers.splice(0)) { try { usageSheets.push(...await stopUsage(tracker)) } catch { /* page gone */ } }
  await context.close()
}

const mode = (page, name) => page.locator('.forge-editor-switch').getByRole('button', { name, exact: true }).click()
const toolbar = (page, title) => page.locator(`.editor-toolbar button[title="${title}"]`)
const pageBox = (page) => page.locator('.pdf-page').first().boundingBox()
const dragOnPage = async (page, [x1, y1], [x2, y2], steps = 4) => {
  const box = await pageBox(page)
  await page.mouse.move(box.x + box.width * x1, box.y + box.height * y1)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps })
  await page.mouse.up()
}
const clickOnPage = async (page, fx, fy, options) => {
  const box = await pageBox(page)
  await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy, options)
}

async function main() {
  const browser = await chromium.launch()
  for (const theme of themes) {
    const T = (name) => `${theme}-${name}`
    const newContext = (width = 1440, height = 900) => browser.newContext({ viewport: { width, height }, locale: 'en-US', timezoneId: 'UTC' })
      .then(async (context) => {
        await context.addInitScript((t) => { localStorage.setItem('pdf-forge-theme', t); localStorage.setItem('pdf-forge-tool-pane', 'open') }, theme)
        return context
      })

    // Home
    let context = await newContext()
    let page = await openApp(context, null)
    await shot(page, T('home'))
    await step(T('home-palette'), async () => { await page.keyboard.press('Control+k'); await shot(page, T('home-palette')); await page.keyboard.press('Escape') })
    await step(T('home-alltools'), async () => { await page.getByRole('button', { name: /All tools/i }).first().click(); await shot(page, T('home-alltools')) })
    await closeContext(context)

    // Workbench with a text document
    context = await newContext()
    page = await openApp(context, DOC)
    await shot(page, T('wb-edit'))
    await step(T('edit-text'), async () => {
      await page.getByTitle('Edit existing text').click(); await page.waitForTimeout(800)
      await clickOnPage(page, 0.3, 0.075); await page.waitForTimeout(1200)
      await shot(page, T('wb-edit-text'))
      await page.keyboard.press('Escape'); await toolbar(page, 'Select').click()
    })
    await step(T('review'), async () => { await mode(page, 'Review'); await shot(page, T('wb-review')) })
    await step(T('rect'), async () => { await page.getByTitle('Rectangle').click(); await dragOnPage(page, [0.2, 0.3], [0.5, 0.36]); await shot(page, T('wb-review-selected')) })
    await step(T('note'), async () => { await page.getByTitle('Sticky note').click(); await clickOnPage(page, 0.7, 0.5); await page.waitForTimeout(400); await shot(page, T('wb-note')) })
    await step(T('ctx'), async () => { await toolbar(page, 'Select').click(); await clickOnPage(page, 0.35, 0.33, { button: 'right' }); await shot(page, T('wb-contextmenu')); await page.keyboard.press('Escape') })
    await step(T('sign'), async () => { await mode(page, 'Sign'); await shot(page, T('wb-sign')) })
    await step(T('pages'), async () => { await mode(page, 'Pages'); await shot(page, T('wb-pages')) })
    for (const [title, name] of [['Comments', 'comments'], ['Library', 'library'], ['Document info', 'info']]) {
      await step(T(name), async () => { await page.locator(`.forge-navigator-tabs button[title="${title}"]`).click(); await shot(page, T(`panel-${name}`)) })
    }
    await step(T('bookmarks'), async () => { await page.locator('.forge-navigator-tabs .nav-extras-launcher').click(); await shot(page, T('panel-bookmarks')) })
    await step(T('doctools'), async () => {
      await page.keyboard.press('Escape'); await mode(page, 'Edit')
      await toolbar(page, 'Document tools').click({ force: true })
      await page.locator('.advanced-modal').waitFor()
      for (const [i, category] of ['pages', 'forms', 'security', 'output'].entries()) {
        await page.locator('.advanced-category-rail > button').nth(i).click()
        await shot(page, T(`doctools-${category}`))
        const tools = page.locator('.advanced-tool-rail button')
        const count = await tools.count()
        for (let k = 1; k < Math.min(count, 3); k++) { await tools.nth(k).click(); await shot(page, T(`doctools-${category}-${k}`)) }
      }
      await page.locator('.advanced-modal > header .icon-btn').click()
    })
    await step(T('objects'), async () => {
      await page.keyboard.press('Escape'); await mode(page, 'Edit')
      await toolbar(page, 'Embedded PDF objects').click({ force: true })
      await page.locator('[class*="object-focus-modal"], .native-object-modal, .advanced-modal').first().waitFor()
      await shot(page, T('objects')); await page.keyboard.press('Escape')
    })
    await step(T('palette'), async () => { await page.keyboard.press('Escape'); await page.keyboard.press('Control+k'); await shot(page, T('wb-palette')); await page.keyboard.press('Escape') })
    await step(T('ticked'), async () => {
      await mode(page, 'Pages')
      await page.locator('.forge-navigator input[type=checkbox]').nth(1).check()
      await shot(page, T('wb-ticked'))
      await page.locator('.forge-navigator input[type=checkbox]').nth(1).uncheck()
    })
    await step(T('extract'), async () => {
      // The toolbar is hidden in Pages mode; the extract dialog is reached through the command palette.
      await page.keyboard.press('Control+k')
      const palette = page.getByRole('dialog', { name: 'Quick Actions' })
      await palette.getByPlaceholder('Name the task…').fill('extract')
      await palette.getByRole('button', { name: /Extract/ }).first().click()
      await page.waitForTimeout(500)
      await shot(page, T('wb-extract'))
      await page.keyboard.press('Escape')
    })
    await step(T('textprompt'), async () => {
      await mode(page, 'Edit'); await toolbar(page, 'Add text').click(); await clickOnPage(page, 0.4, 0.6)
      await shot(page, T('wb-textprompt')); await page.keyboard.press('Escape'); await toolbar(page, 'Select').click()
    })
    await step(T('search'), async () => {
      const find = page.getByPlaceholder('Find in document')
      await find.fill('Revenue'); await find.press('Enter'); await page.waitForTimeout(800)
      await shot(page, T('wb-search'))
    })
    await step(T('twopage'), async () => { await page.locator('button[title="Two-page view"]').click(); await shot(page, T('wb-twopage')); await page.locator('button[title="Continuous view"]').click() })
    for (const [width, height] of [[1100, 800], [1280, 800], [1920, 1080]]) {
      await step(T(`w${width}`), async () => {
        await page.setViewportSize({ width, height }); await page.waitForTimeout(400)
        await shot(page, T(`wb-w${width}`))
        await mode(page, 'Review'); await toolbar(page, 'Rectangle').click()
        await dragOnPage(page, [0.2, 0.3], [0.5, 0.36], 3)
        await shot(page, T(`wb-w${width}-sel`))
        await page.keyboard.press('Delete'); await mode(page, 'Edit')
      })
    }
    await page.setViewportSize({ width: 1440, height: 900 }) // undo the width sweep above
    await step(T('pane-rail'), async () => { await page.getByRole('button', { name: 'Collapse tools pane' }).click(); await shot(page, T('wb-pane-rail')) })
    await closeContext(context)

    // Form document
    context = await newContext()
    page = await openApp(context, FORM)
    await step(T('forms'), async () => {
      await shot(page, T('form-onpage'))
      await page.locator('.forge-navigator-tabs button[title="Form fields"]').click(); await shot(page, T('panel-forms'))
      await page.getByRole('button', { name: /Prepare form on page/ }).click(); await shot(page, T('form-prepare'))
    })
    await closeContext(context)

    // Tablet and mobile
    context = await newContext(820, 1100)
    page = await openApp(context, DOC, 820, 1100)
    await shot(page, T('tablet-wb'))
    await closeContext(context)

    context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true, isMobile: true })
    await context.addInitScript((t) => localStorage.setItem('pdf-forge-theme', t), theme)
    page = await openApp(context, null, 390, 844); await shot(page, T('mobile-home'))
    page = await openApp(context, DOC, 390, 844); await shot(page, T('mobile-wb'))
    await step(T('mobile-panels'), async () => { await page.getByRole('button', { name: /Panels/i }).click(); await shot(page, T('mobile-panels')) })
    await closeContext(context)
  }
  await browser.close()

  if (usageFile) { fs.mkdirSync(path.dirname(usageFile), { recursive: true }); fs.writeFileSync(usageFile, JSON.stringify(usageSheets)) }
  if (winnersFile) { fs.mkdirSync(path.dirname(winnersFile), { recursive: true }); fs.writeFileSync(winnersFile, JSON.stringify(analyzer.toJSON())) }
  if (failures.length) console.log(`STEP FAILURES:\n${failures.join('\n')}`)
  console.log(`captured ${fs.readdirSync(out).filter((f) => f.endsWith('.png')).length} images in ${out}`)
}

main().catch((error) => { console.error(error); process.exit(1) })
