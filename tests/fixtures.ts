import { test as base, expect } from '@playwright/test'
import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
export * from '@playwright/test'

// Optional CSS audit: CSS_COV_DIR=<dir> records which rules applied during each test
// (see scripts/css-audit/README.md). Off unless the variable is set.
const cssAudit = process.env.CSS_COV_DIR ? createRequire(import.meta.url)('../scripts/css-audit/cdp.cjs') : null

// Every browser scenario enforces these cross-cutting product contracts.
export const test = base.extend<{ runtimeGuard: void }>({
  runtimeGuard: [async ({ page }, use, testInfo) => {
    const exceptions: string[] = []
    const consoleErrors: string[] = []
    const outboundWrites: string[] = []
    const failedRequests: string[] = []
    page.on('pageerror', error => exceptions.push(error.message))
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
    page.on('requestfailed', request => {
      const error = request.failure()?.errorText || 'failed'
      if (error.includes('ERR_ABORTED') || !['document', 'script', 'stylesheet', 'worker'].includes(request.resourceType())) return
      failedRequests.push(`${request.method()} ${request.url()} — ${error}`)
    })
    page.on('request', request => {
      const url = new URL(request.url())
      if (['http:', 'https:'].includes(url.protocol) &&
          !['127.0.0.1', 'localhost'].includes(url.hostname) &&
          !['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
        outboundWrites.push(`${request.method()} ${url.origin}${url.pathname}`)
      }
    })
    const usage = cssAudit ? await cssAudit.startUsage(page) : null
    await use()
    if (usage && cssAudit) {
      try {
        mkdirSync(process.env.CSS_COV_DIR!, { recursive: true })
        writeFileSync(`${process.env.CSS_COV_DIR}/${testInfo.testId}.json`, JSON.stringify(await cssAudit.stopUsage(usage)))
      } catch { /* page already closed */ }
    }
    await testInfo.attach('runtime-and-privacy', {
      body: JSON.stringify({ exceptions, consoleErrors, outboundWrites, failedRequests }, null, 2), contentType: 'application/json',
    })
    expect(exceptions, 'Uncaught browser exceptions').toEqual([])
    // Tests that deliberately trigger a handled failure (the app logs it) declare it with an annotation.
    if (!testInfo.annotations.some((annotation) => annotation.type === 'expect-console-errors')) {
      expect(consoleErrors, 'Unexpected browser console errors').toEqual([])
    }
    expect(outboundWrites, 'Core editing must not upload document data').toEqual([])
    expect(failedRequests, 'Browser requests failed').toEqual([])
  }, { auto: true }],
})
