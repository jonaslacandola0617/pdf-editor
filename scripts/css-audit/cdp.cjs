// Chrome DevTools Protocol helpers shared by the CSS audit scripts.
//  - usage tracking:  which rules applied at least once (works for Vite's inline dev <style> tags)
//  - winner analysis: for every element, which declarations actually win the cascade
const crypto = require('node:crypto')

const hash = (text) => crypto.createHash('sha1').update(text).digest('hex')

/** Rule usage tracking. Usage: const t = await startUsage(page); ...; const sheets = await stopUsage(t) */
async function startUsage(page) {
  const cdp = await page.context().newCDPSession(page)
  const sheets = new Map()
  cdp.on('CSS.styleSheetAdded', (event) => sheets.set(event.header.styleSheetId, event.header))
  await cdp.send('DOM.enable')
  await cdp.send('CSS.enable')
  await cdp.send('CSS.startRuleUsageTracking')
  return { cdp, sheets }
}

async function stopUsage({ cdp, sheets }) {
  const { ruleUsage } = await cdp.send('CSS.stopRuleUsageTracking')
  const out = []
  for (const [id] of sheets) {
    let text
    try { text = (await cdp.send('CSS.getStyleSheetText', { styleSheetId: id })).text } catch { continue }
    const used = ruleUsage.filter((rule) => rule.styleSheetId === id && rule.used).map((rule) => [rule.startOffset, rule.endOffset])
    out.push({ text, used })
  }
  return out
}

/**
 * Winner analysis. Call `analyze(page)` while a UI state is on screen; it records, per stylesheet
 * (keyed by content hash) which declaration offsets matched an element ("seen") and which of those
 * won the cascade for that element ("won"). A declaration that is seen but never won is dead.
 */
class WinnerAnalyzer {
  constructor() { this.merged = new Map() }

  async #session(page) {
    if (page.__auditCdp) return page.__auditCdp
    const cdp = await page.context().newCDPSession(page)
    page.__auditCdp = { cdp, sheets: new Map() }
    cdp.on('CSS.styleSheetAdded', (event) => page.__auditCdp.sheets.set(event.header.styleSheetId, { id: event.header.styleSheetId }))
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    return page.__auditCdp
  }

  async #sheet(session, id) {
    const sheet = session.sheets.get(id) || { id }
    if (sheet.hash) return sheet
    const { text } = await session.cdp.send('CSS.getStyleSheetText', { styleSheetId: id })
    sheet.text = text
    sheet.hash = hash(text)
    sheet.lineStarts = [0]
    for (let i = 0; i < text.length; i++) if (text[i] === '\n') sheet.lineStarts.push(i + 1)
    session.sheets.set(id, sheet)
    return sheet
  }

  async analyze(page) {
    const session = await this.#session(page)
    const { cdp } = session
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true })
    const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '*' })
    for (const nodeId of nodeIds) {
      let styles
      try { styles = await cdp.send('CSS.getMatchedStylesForNode', { nodeId }) } catch { continue }
      const lists = [styles.matchedCSSRules || [], ...(styles.pseudoElements || []).map((pseudo) => pseudo.matches || [])]
      const inline = new Set(((styles.inlineStyle && styles.inlineStyle.cssProperties) || []).map((p) => p.name))
      for (const list of lists) await this.#record(session, list, inline)
    }
  }

  async #record(session, rules, inline) {
    const winner = new Map()
    const seen = []
    // CDP lists matched rules from lowest to highest cascade priority.
    for (const match of rules) {
      const style = match.rule.style
      if (match.rule.origin !== 'regular' || !style.styleSheetId) continue
      for (const prop of style.cssProperties || []) {
        if (!prop.range || prop.parsedOk === false || prop.disabled) continue
        const where = { sid: style.styleSheetId, line: prop.range.startLine, col: prop.range.startColumn }
        seen.push([where, prop.name])
        const current = winner.get(prop.name)
        if (!current || prop.important || !current.important) winner.set(prop.name, { where, important: !!prop.important })
      }
    }
    for (const [where, name] of seen) {
      const sheet = await this.#sheet(session, where.sid)
      if (!sheet.text) continue
      const offset = sheet.lineStarts[where.line] + where.col
      let entry = this.merged.get(sheet.hash)
      if (!entry) { entry = { text: sheet.text, won: new Set(), seen: new Set() }; this.merged.set(sheet.hash, entry) }
      entry.seen.add(offset)
      const w = winner.get(name)
      const same = w && w.where.sid === where.sid && w.where.line === where.line && w.where.col === where.col
      if (same && !(inline.has(name) && !w.important)) entry.won.add(offset)
    }
  }

  toJSON() {
    return [...this.merged.entries()].map(([sheetHash, e]) => ({ hash: sheetHash, text: e.text, won: [...e.won], seen: [...e.seen] }))
  }
}

module.exports = { startUsage, stopUsage, WinnerAnalyzer, hash }
