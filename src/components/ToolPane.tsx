import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Archive, Bookmark, Crop, FileInput, FilePlus2, FileSearch, FormInput, Highlighter, ImagePlus, Link2,
  Lock, PanelRightClose, PanelRightOpen, PenLine, Pencil, Printer, Scan, ScanLine, Search, ShieldCheck,
  Shapes, Signature, Split, Stamp, StickyNote, Type, Files, Hash, Sparkles,
} from 'lucide-react'
import '../tool-pane.css'

/**
 * Persistent "Tools" pane (Acrobat-style). Every entry drives the real implementation that already
 * exists in the workbench (workflow switch, toolbar tool, navigator panel or Document tools), so
 * nothing here is a second copy of a feature.
 */

const STATE_KEY = 'pdf-forge-tool-pane'
type Mode = 'Edit' | 'Review' | 'Sign' | 'Pages'
type PaneState = 'open' | 'rail'

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms))

function setMode(mode: Mode) {
  document.querySelector<HTMLButtonElement>(`.forge-editor-switch button[aria-label="${mode}"]`)?.click()
}

async function useTool(mode: Mode, title: string) {
  setMode(mode)
  await frame()
  document.querySelector<HTMLButtonElement>(`.editor-toolbar button[title="${title}"]`)?.click()
}

async function openPanel(title: string) {
  document.querySelector<HTMLButtonElement>(`.forge-navigator-tabs button[title="${title}"]`)?.click()
}

async function openDocumentTool(category: RegExp, tool: string) {
  document.querySelector<HTMLButtonElement>('.editor-toolbar button[title="Document tools"]')?.click()
  for (let attempt = 0; attempt < 40; attempt++) {
    const modal = document.querySelector<HTMLElement>('.advanced-modal')
    if (modal) {
      const categoryButton = Array.from(modal.querySelectorAll<HTMLButtonElement>('.advanced-category-rail button')).find((b) => category.test(b.textContent || ''))
      categoryButton?.click()
      await frame()
      Array.from(modal.querySelectorAll<HTMLButtonElement>('.advanced-tool-rail button')).find((b) => (b.textContent || '').trim().startsWith(tool))?.click()
      return
    }
    await wait(50)
  }
}

type Item = { label: string; icon: React.ComponentType<{ size?: number }>; run: () => void | Promise<void>; activeTool?: string; keywords?: string }
type Section = { title: string; items: Item[] }

const sections: Section[] = [
  { title: 'Edit', items: [
    { label: 'Edit text', icon: PenLine, run: () => useTool('Edit', 'Edit existing text'), activeTool: 'Edit existing text', keywords: 'change modify' },
    { label: 'Add text', icon: Type, run: () => useTool('Edit', 'Add text'), activeTool: 'Add text' },
    { label: 'Add image', icon: ImagePlus, run: () => openDocumentTool(/pages/i, 'Insert image'), keywords: 'picture png jpg' },
    { label: 'Watermark & stamps', icon: Stamp, run: () => openDocumentTool(/pages/i, 'Watermark') },
    { label: 'Header, footer & numbers', icon: Hash, run: () => openDocumentTool(/pages/i, 'Header') },
  ] },
  { title: 'Comment', items: [
    { label: 'Sticky note', icon: StickyNote, run: () => useTool('Review', 'Sticky note'), activeTool: 'Sticky note' },
    { label: 'Highlight', icon: Highlighter, run: () => useTool('Review', 'Highlight'), activeTool: 'Highlight' },
    { label: 'Shape', icon: Shapes, run: () => useTool('Review', 'Rectangle'), activeTool: 'Rectangle', keywords: 'rectangle' },
    { label: 'Draw', icon: Pencil, run: () => useTool('Review', 'Draw'), activeTool: 'Draw', keywords: 'ink pen' },
  ] },
  { title: 'Fill & Sign', items: [
    { label: 'Fill form fields', icon: FormInput, run: () => openPanel('Form fields'), keywords: 'acroform' },
    { label: 'Sign', icon: Signature, run: () => useTool('Sign', 'Signature'), activeTool: 'Signature', keywords: 'signature' },
    { label: 'Create form field', icon: FormInput, run: () => openDocumentTool(/forms/i, 'Create form field'), keywords: 'prepare form' },
  ] },
  { title: 'Organize', items: [
    { label: 'Organize pages', icon: Files, run: () => { setMode('Pages'); void openPanel('Pages') }, keywords: 'reorder rotate delete duplicate' },
    { label: 'Insert pages', icon: FilePlus2, run: () => openDocumentTool(/pages/i, 'Pages'), keywords: 'blank replace' },
    { label: 'Crop pages', icon: Crop, run: () => openDocumentTool(/pages/i, 'Crop') },
    { label: 'Merge files', icon: FileInput, run: () => useTool('Pages', 'Merge'), keywords: 'combine' },
    { label: 'Extract pages', icon: Split, run: () => useTool('Pages', 'Extract'), keywords: 'split' },
  ] },
  { title: 'Protect', items: [
    { label: 'Redact', icon: ScanLine, run: () => useTool('Review', 'Redact'), activeTool: 'Redact', keywords: 'blackout' },
    { label: 'Apply redactions', icon: Scan, run: () => openDocumentTool(/security/i, 'Secure redaction') },
    { label: 'Password protect', icon: Lock, run: () => openDocumentTool(/output/i, 'Password') },
    { label: 'Remove private data', icon: ShieldCheck, run: () => openDocumentTool(/security/i, 'Privacy'), keywords: 'metadata sanitize' },
  ] },
  { title: 'Optimize & export', items: [
    { label: 'Compress', icon: Archive, run: () => openDocumentTool(/output/i, 'Lossless'), keywords: 'optimize size' },
    { label: 'Strong compression', icon: Sparkles, run: () => openDocumentTool(/output/i, 'Strong') },
    { label: 'Make searchable (OCR)', icon: FileSearch, run: () => openDocumentTool(/output/i, 'OCR'), keywords: 'scan' },
    { label: 'Print', icon: Printer, run: () => openDocumentTool(/output/i, 'Print') },
  ] },
  { title: 'Links & navigation', items: [
    { label: 'Add web link', icon: Link2, run: () => openDocumentTool(/forms/i, 'Add web link') },
    { label: 'Bookmark page', icon: Bookmark, run: () => openDocumentTool(/forms/i, 'Bookmark') },
    { label: 'Bates numbering', icon: Hash, run: () => openDocumentTool(/forms/i, 'Bates') },
  ] },
]

function initialState(): PaneState {
  try {
    const saved = localStorage.getItem(STATE_KEY)
    if (saved === 'open' || saved === 'rail') return saved
  } catch { /* storage unavailable */ }
  return window.innerWidth >= 1400 ? 'open' : 'rail'
}

export function ToolPane() {
  const [host, setHost] = useState<HTMLElement | null>(null)
  const [state, setState] = useState<PaneState>(initialState)
  const [query, setQuery] = useState('')
  const [activeTool, setActiveTool] = useState('')
  const frameRef = useRef(0)

  // Find (and keep following) the editor workbench.
  useEffect(() => {
    const find = () => {
      frameRef.current = 0
      const next = document.querySelector<HTMLElement>('.forge-editor-workbench')
      setHost((current) => current === next ? current : next)
      setActiveTool(document.querySelector<HTMLElement>('.editor-toolbar .tool-group button.active')?.getAttribute('title') || '')
    }
    const schedule = () => { if (!frameRef.current) frameRef.current = requestAnimationFrame(find) }
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
    schedule()
    return () => { observer.disconnect(); if (frameRef.current) cancelAnimationFrame(frameRef.current); frameRef.current = 0 }
  }, [])

  useEffect(() => {
    if (!host) return
    host.dataset.toolPane = state
    return () => { delete host.dataset.toolPane }
  }, [host, state])

  const toggle = () => setState((current) => {
    const next: PaneState = current === 'open' ? 'rail' : 'open'
    try { localStorage.setItem(STATE_KEY, next) } catch { /* storage unavailable */ }
    return next
  })

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return sections
    return sections
      .map((section) => ({ ...section, items: section.items.filter((item) => `${item.label} ${item.keywords || ''} ${section.title}`.toLowerCase().includes(needle)) }))
      .filter((section) => section.items.length)
  }, [query])

  if (!host) return null
  const open = state === 'open'
  return createPortal(
    <aside className={`tool-pane ${open ? 'is-open' : 'is-rail'}`} aria-label="Tools">
      <div className="tool-pane-head">
        {open && <strong>Tools</strong>}
        <button type="button" className="tool-pane-toggle" onClick={toggle} aria-label={open ? 'Collapse tools pane' : 'Expand tools pane'} data-tip={open ? 'Collapse' : 'Tools'}>
          {open ? <PanelRightClose size={17} /> : <PanelRightOpen size={17} />}
        </button>
      </div>
      {open && (
        <label className="tool-pane-search">
          <Search size={14} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search tools" aria-label="Search tools" />
        </label>
      )}
      <div className="tool-pane-scroll" role="menu" aria-label="Tools">
        {filtered.map((section) => (
          <section key={section.title} className="tool-pane-section">
            {open ? <h3>{section.title}</h3> : <hr />}
            {section.items.map((item) => {
              const Icon = item.icon
              const active = Boolean(item.activeTool) && item.activeTool === activeTool
              return (
                <button key={item.label} type="button" role="menuitem" aria-label={item.label} className={`tool-pane-item ${active ? 'active' : ''}`} aria-current={active ? 'true' : undefined} data-tip={item.label} onClick={() => { void item.run() }}>
                  <Icon size={16} />
                  {open && <span>{item.label}</span>}
                </button>
              )
            })}
          </section>
        ))}
        {!filtered.length && <p className="tool-pane-empty">No tools match “{query}”.</p>}
      </div>
    </aside>,
    host,
  )
}
