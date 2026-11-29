import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const index = readFileSync('index.html', 'utf8')
const robots = readFileSync('public/robots.txt', 'utf8')
const sitemap = readFileSync('public/sitemap.xml', 'utf8')
const vercel = JSON.parse(readFileSync('vercel.json', 'utf8')) as {
  headers: Array<{ headers: Array<{ key: string; value: string }> }>
}

function header(name: string) {
  return vercel.headers.flatMap((rule) => rule.headers).find((item) => item.key.toLowerCase() === name.toLowerCase())?.value || ''
}

test('publishes canonical SEO metadata and crawler files', () => {
  assert.match(index, /<link rel="canonical" href="https:\/\/pdfforge\.jonasl\.online\/"/)
  assert.match(index, /<meta name="description" content="[^"]+"/)
  assert.match(index, /<meta property="og:title"/)
  assert.match(index, /<script type="application\/ld\+json">/)
  assert.match(robots, /Sitemap: https:\/\/pdfforge\.jonasl\.online\/sitemap\.xml/)
  assert.match(sitemap, /<loc>https:\/\/pdfforge\.jonasl\.online\/<\/loc>/)
})

test('production headers block framing and MIME sniffing', () => {
  // Framing is governed by CSP frame-ancestors (allow-listed portfolio embeds only).
  assert.equal(header('X-Frame-Options'), '')
  assert.equal(header('X-Content-Type-Options'), 'nosniff')
  assert.equal(header('Referrer-Policy'), 'strict-origin-when-cross-origin')
})

test('content security policy blocks plugins and inline executable scripts', () => {
  const csp = header('Content-Security-Policy')
  const scriptPolicy = csp.match(/script-src[^;]+/)?.[0] || ''
  assert.match(csp, /object-src 'none'/)
  const frameAncestors = csp.match(/frame-ancestors[^;]+/)?.[0] || ''
  assert.match(frameAncestors, /^frame-ancestors 'self'/)
  assert.doesNotMatch(frameAncestors, /\*|'none'| https?:\/?\/?\s|data:/)
  assert.ok(frameAncestors.split(' ').slice(1).every((v) => v === "'self'" || /^https:\/\/[a-z0-9.-]+$/.test(v)), 'frame-ancestors must list explicit https origins only')
  assert.doesNotMatch(csp, /cdn\.jsdelivr\.net|projectnaptha/, 'OCR assets must be self-hosted')
  assert.match(csp, /base-uri 'self'/)
  assert.match(scriptPolicy, /script-src 'self'/)
  assert.match(scriptPolicy, /'wasm-unsafe-eval'/)
  assert.match(scriptPolicy, /'sha256-[^']+'/)
  assert.doesNotMatch(scriptPolicy, /'unsafe-inline'/)
  assert.doesNotMatch(scriptPolicy.replace(/'wasm-unsafe-eval'/g, ''), /'unsafe-eval'/)
})

test('every inline executable script in index.html is allowed by the CSP hash', () => {
  // A stale hash makes the browser block the script ("Executing inline script violates the Content Security Policy").
  const csp = header('Content-Security-Policy')
  const scriptPolicy = csp.match(/script-src[^;]+/)?.[0] || ''
  const inline = [...index.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*application\/ld\+json)[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1])
  assert.ok(inline.length > 0, 'expected at least one inline script to check')
  for (const body of inline) {
    const hash = `'sha256-${createHash('sha256').update(body).digest('base64')}'`
    assert.ok(scriptPolicy.includes(hash), `CSP script-src is missing ${hash} for the inline script starting: ${body.trim().slice(0, 60)}`)
  }
})
