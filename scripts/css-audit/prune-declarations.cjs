#!/usr/bin/env node
/*
 * Remove declarations that matched elements but never won the cascade (always overridden).
 * Custom properties and fallback pairs inside one rule are left alone; declarations that were never
 * observed on any element are left alone.
 *
 *   node scripts/css-audit/prune-declarations.cjs --winners FILE [--apply]
 */
const fs = require('node:fs')
const path = require('node:path')
const postcss = require('postcss')
const { srcDir, sourceFiles, parseArgs } = require('./common.cjs')

const { values, flags } = parseArgs(process.argv.slice(2))
const apply = flags.has('apply')
if (!values.winners) { console.error('usage: prune-declarations.cjs --winners FILE [--apply]'); process.exit(2) }

const { files, byText } = sourceFiles()
const info = new Map()
for (const sheet of JSON.parse(fs.readFileSync(values.winners[0], 'utf8'))) {
  const file = byText.get(sheet.text)
  if (file) info.set(file, { won: new Set(sheet.won), seen: new Set(sheet.seen) })
}
console.log(`stylesheets analysed: ${info.size} of ${files.length}`)

let before = 0
let after = 0
const rows = []
for (const file of files) {
  const fullPath = path.join(srcDir, file)
  const text = fs.readFileSync(fullPath, 'utf8')
  before += text.length
  const data = info.get(file)
  if (!data) { after += text.length; continue }
  const tree = postcss.parse(text, { from: file })
  let removed = 0
  let bytes = 0
  let total = 0
  tree.walkRules((rule) => {
    if (rule.parent && rule.parent.type === 'atrule' && /keyframes|font-face/i.test(rule.parent.name || '')) return
    const counts = new Map()
    rule.each((node) => { if (node.type === 'decl') counts.set(node.prop, (counts.get(node.prop) || 0) + 1) })
    const doomed = []
    rule.each((node) => {
      if (node.type !== 'decl') return
      total++
      if (node.prop.startsWith('--') || counts.get(node.prop) > 1) return
      const offset = node.source.start.offset
      if (data.seen.has(offset) && !data.won.has(offset)) doomed.push(node)
    })
    for (const node of doomed) { removed++; bytes += node.source.end.offset - node.source.start.offset + 1; if (apply) node.remove() }
    if (apply && !rule.nodes.some((n) => ['decl', 'rule', 'atrule'].includes(n.type))) rule.remove()
  })
  if (apply && removed) fs.writeFileSync(fullPath, tree.toString())
  after += text.length - bytes
  rows.push([file, removed, bytes, total])
}
for (const [file, removed, bytes, total] of rows.filter((r) => r[1]).sort((a, b) => b[2] - a[2]).slice(0, 15)) {
  console.log(`${String(bytes).padStart(7)} bytes  ${file.padEnd(36)} ${removed} of ${total} declarations`)
}
console.log(`TOTAL ${before} -> ${after} bytes (${apply ? 'applied' : 'dry run; pass --apply to write'})`)
