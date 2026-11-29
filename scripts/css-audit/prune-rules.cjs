#!/usr/bin/env node
/*
 * Remove CSS rules that are provably dead. A top-level rule is removed only when BOTH hold:
 *   1. it never applied in any recorded session (browser tests and/or screenshot flows), and
 *   2. at least one class/id in every one of its selectors appears nowhere in src/ or index.html
 *      (so it cannot belong to a state that simply was not exercised).
 * Rules with state pseudo-classes (:hover, :focus, ...) are never touched.
 *
 *   node scripts/css-audit/prune-rules.cjs --usage FILE_OR_DIR [--usage ...] [--apply]
 */
const fs = require('node:fs')
const path = require('node:path')
const postcss = require('postcss')
const { root, srcDir, sourceFiles, parseArgs } = require('./common.cjs')
const { hash } = require('./cdp.cjs')

const { values, flags } = parseArgs(process.argv.slice(2))
const apply = flags.has('apply')
if (!values.usage) { console.error('usage: prune-rules.cjs --usage FILE_OR_DIR [--usage ...] [--apply]'); process.exit(2) }

// Merge usage data from every session.
const merged = new Map()
const load = (target) => {
  const stat = fs.statSync(target)
  if (stat.isDirectory()) { for (const name of fs.readdirSync(target)) if (name.endsWith('.json')) load(path.join(target, name)); return }
  for (const sheet of JSON.parse(fs.readFileSync(target, 'utf8'))) {
    const key = hash(sheet.text)
    const entry = merged.get(key) || { text: sheet.text, used: [] }
    entry.used.push(...sheet.used)
    merged.set(key, entry)
  }
}
values.usage.forEach(load)

const { files, byText } = sourceFiles()
const usageByFile = new Map()
for (const entry of merged.values()) { const file = byText.get(entry.text); if (file) usageByFile.set(file, entry) }

// Everything the app can name: all source text.
const sourceText = []
;(function walk(dir) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name)
    if (fs.statSync(full).isDirectory()) walk(full)
    else if (/\.(tsx?|html)$/.test(name)) sourceText.push(fs.readFileSync(full, 'utf8'))
  }
})(srcDir)
sourceText.push(fs.readFileSync(path.join(root, 'index.html'), 'utf8'))
const source = sourceText.join('\n')

// A name is "alive" if it appears literally, or as the stem of a dynamically built class (`view-${mode}`).
const alive = (token) => {
  if (source.includes(token)) return true
  for (let i = token.indexOf('-'); i >= 0; i = token.indexOf('-', i + 1)) {
    const stem = token.slice(0, i + 1)
    if ([`${stem}\${`, `${stem}' +`, `${stem}" +`, `${stem}'+`].some((needle) => source.includes(needle))) return true
  }
  return false
}
const STATE = /:(hover|focus|focus-visible|focus-within|active|disabled|checked|invalid|valid|target|indeterminate|fullscreen|read-only|placeholder-shown|enabled)\b|::(placeholder|selection|-webkit|-moz)/
const selectorIsDead = (selector) => [...selector.matchAll(/(?:^|[^\w-])[.#]([A-Za-z_][\w-]*)/g)].some((m) => !alive(m[1]))
const overlaps = (ranges, a, b) => ranges.some(([s, e]) => s < b && e > a)

let before = 0
let after = 0
const rows = []
for (const file of files) {
  const fullPath = path.join(srcDir, file)
  const text = fs.readFileSync(fullPath, 'utf8')
  before += text.length
  const usage = usageByFile.get(file)
  if (!usage) { after += text.length; rows.push([file, 0, 0, 'no usage data']); continue }
  const tree = postcss.parse(text, { from: file })
  const dead = []
  tree.each((node) => {
    if (node.type !== 'rule' || STATE.test(node.selector)) return
    if (overlaps(usage.used, node.source.start.offset, node.source.end.offset + 1)) return
    if (node.selector.split(',').every(selectorIsDead)) dead.push(node)
  })
  let bytes = 0
  for (const node of dead) { bytes += node.source.end.offset - node.source.start.offset + 1; if (apply) node.remove() }
  if (apply && dead.length) fs.writeFileSync(fullPath, tree.toString())
  after += text.length - bytes
  rows.push([file, dead.length, bytes, ''])
}
for (const [file, count, bytes, note] of rows.filter((r) => r[1] || r[3]).sort((a, b) => b[2] - a[2])) {
  console.log(`${String(bytes).padStart(7)} bytes  ${file.padEnd(36)} ${note || `${count} rules`}`)
}
console.log(`TOTAL ${before} -> ${after} bytes (${apply ? 'applied' : 'dry run; pass --apply to write'})`)
