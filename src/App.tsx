import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  FileInput,
  FileOutput,
  Files,
  FormInput,
  Highlighter,
  Info,
  Library,
  Menu,
  Minus,
  MousePointer2,
  PenLine,
  Plus,
  Redo2,
  RotateCcw,
  RotateCw,
  Save,
  ScanLine,
  Search,
  Shapes, Split, StickyNote, Trash2, Type,
  Undo2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { AdvancedTools } from './components/AdvancedTools'
import { LazyPdfPage } from './components/LazyPdfPage'
import { PdfPageCanvas } from './components/PdfPageCanvas'
import { Thumbnail } from './components/Thumbnail'
import {
  createPdfFromFiles,
  downloadBytes,
  duplicatePage,
  extractPages,
  fileSize,
  flattenAnnotations,
  getPageCount,
  mergePdfs,
  parsePageRange,
  readFormFields,
  readMetadata,
  reorderPdf,
  rotatePdfPages,
  updateFormField,
} from './lib/pdf'
import { deleteNativeTextObject, pickNativeTextObject, replaceNativeTextObjectDetailed } from './lib/pdfium-edit'
import { pdfjsLib, retirePdfDocument, type PDFDocumentProxy } from './lib/pdfjs'
import { secureRedactPdf } from './lib/redaction'
import { embedNativeNotes } from './lib/pdf-notes'
import { annotationFromPreset, loadSignaturePresets, presetFromAnnotation, storeSignaturePresets, type SignaturePreset } from './lib/signature-presets'
import { decryptPdf } from './lib/security'
import { deleteDocument, listDocuments, saveDocument } from './lib/storage'
import {
  duplicateFormWidgets,
  listAdvancedFormFields,
  updateFormWidgetGeometries,
  type AdvancedFormFieldInfo,
  type FormWidgetGeometry,
  type FormWidgetTarget,
} from './lib/advanced-forms'
import { formWidgetKey } from './components/FormWidgetOverlay'
import type {
  Annotation,
  FormFieldState,
  LibraryDocument,
  NativeTextSelection,
  PdfMetadata,
  Point,
  Tool,
} from './types'
import './styles.css'
import './native-edit.css'

type Panel = 'pages' | 'library' | 'forms' | 'comments' | 'info'
type ViewMode = 'single' | 'continuous' | 'spread'
type TextPromptRequest = {
  kind: 'password' | 'signature'
  title: string
  description: string
  label: string
  action: string
  annotation?: Annotation
  resolve?: (value: string | null) => void
}

type HistorySnapshot = {
  bytes: ArrayBuffer
  annotations: Annotation[]
  rotations: number[]
  metadata: PdfMetadata
}

type AdvancedApplyOptions = {
  page?: number
  rotations?: number[]
  annotations?: Annotation[]
  metadata?: PdfMetadata
  status?: string
}

const EMPTY_META: PdfMetadata = { title: '', author: '', subject: '', keywords: '' }
const COLORS = [
  '#111111', '#ef4444', '#f59e0b', '#facc15', '#22c55e',
  '#06b6d4', '#3b82f6', '#8b5cf6', '#ec4899',
]

function cloneSnapshot(snapshot: HistorySnapshot): HistorySnapshot {
  return {
    bytes: snapshot.bytes.slice(0),
    annotations: structuredClone(snapshot.annotations),
    rotations: [...snapshot.rotations],
    metadata: { ...snapshot.metadata },
  }
}

/** Status messages that are failures and must not go unnoticed. */
const ERROR_STATUS = /could not|couldn't|unable to|failed|can.?t be|cannot|rejected|nothing was changed|not supported|must keep at least/i

function remapAnnotations(annotations: Annotation[], order: number[]) {
  const map = new Map(order.map((oldIndex, newIndex) => [oldIndex, newIndex]))
  return annotations
    .filter((annotation) => map.has(annotation.page))
    .map((annotation) => ({ ...annotation, page: map.get(annotation.page)! }))
}

function inverseRotatePoint(x: number, y: number, rotation: number) {
  const normalized = ((rotation % 360) + 360) % 360
  if (normalized === 90) return { x: y, y: 1 - x }
  if (normalized === 180) return { x: 1 - x, y: 1 - y }
  if (normalized === 270) return { x: 1 - y, y: x }
  return { x, y }
}

function annotationsForExport(annotations: Annotation[], rotations: number[]) {
  return annotations.map((annotation) => {
    const rotation = rotations[annotation.page] || 0
    if (!rotation) return annotation

    if (annotation.points) {
      return {
        ...annotation,
        points: annotation.points.map((point) => inverseRotatePoint(point.x, point.y, rotation)),
      }
    }

    if (annotation.width && annotation.height) {
      const corners = [
        inverseRotatePoint(annotation.x, annotation.y, rotation),
        inverseRotatePoint(annotation.x + annotation.width, annotation.y, rotation),
        inverseRotatePoint(annotation.x, annotation.y + annotation.height, rotation),
        inverseRotatePoint(annotation.x + annotation.width, annotation.y + annotation.height, rotation),
      ]
      const xs = corners.map((point) => point.x)
      const ys = corners.map((point) => point.y)
      return {
        ...annotation,
        x: Math.min(...xs),
        y: Math.min(...ys),
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys),
      }
    }

    const point = inverseRotatePoint(annotation.x, annotation.y, rotation)
    return { ...annotation, x: point.x, y: point.y }
  })
}

function arrayBufferFrom(bytes: Uint8Array) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

export default function App() {
  const [documents, setDocuments] = useState<LibraryDocument[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [name, setName] = useState('Untitled.pdf')
  const [bytes, setBytes] = useState<ArrayBuffer | null>(null)
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [currentPage, setCurrentPage] = useState(0)
  const [selectedPages, setSelectedPages] = useState<Set<number>>(new Set())
  const [signaturePresets, setSignaturePresets] = useState<SignaturePreset[]>(() => loadSignaturePresets())
  const [rotations, setRotations] = useState<number[]>([])
  const [annotations, setAnnotations] = useState<Annotation[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [nativeSelection, setNativeSelection] = useState<NativeTextSelection | null>(null)
  const [nativeNotice, setNativeNotice] = useState('')
  const [nativeDraft, setNativeDraft] = useState('')
  const [nativeBusy, setNativeBusy] = useState(false)
  const [tool, setTool] = useState<Tool>('select')
  const [color, setColor] = useState('#111111')
  const [strokeWidth, setStrokeWidth] = useState(2)
  const [fontSize, setFontSize] = useState(18)
  const [zoom, setZoom] = useState(1.05)
  const [viewMode, setViewMode] = useState<ViewMode>('single')
  const [panel, setPanel] = useState<Panel>('pages')
  const [navigatorOpen, setNavigatorOpen] = useState(() => window.innerWidth > 1000)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [metadata, setMetadata] = useState<PdfMetadata>(EMPTY_META)
  const [formFields, setFormFields] = useState<FormFieldState[]>([])
  const [advancedFormFields, setAdvancedFormFields] = useState<AdvancedFormFieldInfo[]>([])
  const [prepareForms, setPrepareForms] = useState(false)
  const [selectedFormWidgets, setSelectedFormWidgets] = useState<Set<string>>(new Set())
  const [formCopyPage, setFormCopyPage] = useState(1)
  const [searchText, setSearchText] = useState('')
  const [searchMatches, setSearchMatches] = useState<number[]>([])
  const [searchMatchIndex, setSearchMatchIndex] = useState(0)
  const [history, setHistory] = useState<HistorySnapshot[]>([])
  const [future, setFuture] = useState<HistorySnapshot[]>([])
  const [extractOpen, setExtractOpen] = useState(false)
  const [extractRange, setExtractRange] = useState('1')
  const [status, setStatus] = useState('Ready')
  // Errors are also shown as an alert: the status line is not visible on the home screen or in Edit mode.
  const [errorAlert, setErrorAlert] = useState('')
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'changed'>('saved')
  const [dragPage, setDragPage] = useState<number | null>(null)
  const [textPrompt, setTextPrompt] = useState<TextPromptRequest | null>(null)
  const [textPromptValue, setTextPromptValue] = useState('')

  const fileInput = useRef<HTMLInputElement | null>(null)
  const mergeInput = useRef<HTMLInputElement | null>(null)

  const refreshLibrary = useCallback(async () => {
    setDocuments(await listDocuments())
  }, [])

  useEffect(() => {
    if (!ERROR_STATUS.test(status)) return
    setErrorAlert(status)
    const timer = window.setTimeout(() => setErrorAlert(''), 10000)
    return () => window.clearTimeout(timer)
  }, [status])

  useEffect(() => {
    if (!nativeNotice) return
    const timer = window.setTimeout(() => setNativeNotice(''), 7000)
    return () => window.clearTimeout(timer)
  }, [nativeNotice])

  useEffect(() => {
    void refreshLibrary()
  }, [refreshLibrary])

  useEffect(() => {
    // Widgets are needed for the Forms panel and for filling fields directly on the page.
    if (!bytes || (panel !== 'forms' && !formFields.length)) { setAdvancedFormFields([]); return }
    let cancelled = false
    void listAdvancedFormFields(bytes).then(fields => {
      if (!cancelled) setAdvancedFormFields(fields)
    }).catch(() => {
      if (!cancelled) setAdvancedFormFields([])
    })
    return () => { cancelled = true }
  }, [bytes, panel, formFields.length])

  useEffect(() => {
    if (panel !== 'forms') {
      setPrepareForms(false)
      setSelectedFormWidgets(new Set())
    }
  }, [panel])

  useEffect(() => {
    if (selectedId || (tool !== 'select' && tool !== 'editText')) setInspectorOpen(true)
  }, [selectedId, tool])

  useEffect(() => {
    const adaptWorkbench = () => {
      if (window.innerWidth <= 760) {
        setNavigatorOpen(false)
        setInspectorOpen(false)
      }
    }
    window.addEventListener('resize', adaptWorkbench)
    return () => window.removeEventListener('resize', adaptWorkbench)
  }, [])

  useEffect(() => {
    if (!bytes) {
      setPdf(null)
      setPageCount(0)
      return
    }

    let cancelled = false
    let loadedDocument: PDFDocumentProxy | null = null
    const task = pdfjsLib.getDocument({ data: new Uint8Array(bytes.slice(0)) })
    task.promise
      .then((document) => {
        loadedDocument = document
        if (cancelled) { retirePdfDocument(document); return }
        setPdf(document)
        setPageCount(document.numPages)
        setCurrentPage((page) => Math.min(page, document.numPages - 1))
        setRotations((previous) => Array.from(
          { length: document.numPages },
          (_, index) => previous[index] || 0,
        ))
        setSelectedPages((previous) => new Set([...previous].filter((index) => index < document.numPages)))
      })
      .catch((error) => {
        if (cancelled) return
        const name = error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name) : ''
        if (name === 'AbortException' || name === 'WorkerTransportDestroyedException') return
        console.error(error)
        setStatus('Could not open this PDF. It may be encrypted or damaged.')
      })

    return () => {
      cancelled = true
      if (loadedDocument) retirePdfDocument(loadedDocument)
      // Let page and text-layer effects cancel before tearing down the shared
      // worker transport. React cleans parent effects before some descendants.
      window.setTimeout(() => { void task.destroy() }, 0)
    }
  }, [bytes])

  useEffect(() => {
    if (!bytes || !activeId) return
    setSaveState('changed')
    const timer = window.setTimeout(async () => {
      setSaveState('saving')
      await saveDocument({
        id: activeId,
        name,
        bytes: bytes.slice(0),
        pageCount,
        size: bytes.byteLength,
        updatedAt: Date.now(),
        annotations,
        rotations,
        metadata,
      })
      await refreshLibrary()
      setSaveState('saved')
    }, 500)
    return () => window.clearTimeout(timer)
  }, [activeId, annotations, bytes, metadata, name, pageCount, refreshLibrary, rotations])

  useEffect(() => {
    setNativeSelection(null)
    setNativeDraft('')
  }, [currentPage])

  useEffect(() => {
    if (viewMode === 'single') return
    window.setTimeout(() => {
      document
        .querySelector<HTMLElement>(`.page-view[data-page="${currentPage}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }, 30)
  }, [currentPage, viewMode])

  const snapshot = useCallback((): HistorySnapshot | null => {
    if (!bytes) return null
    return {
      bytes: bytes.slice(0),
      annotations: structuredClone(annotations),
      rotations: [...rotations],
      metadata: { ...metadata },
    }
  }, [annotations, bytes, metadata, rotations])

  const pushHistory = useCallback(() => {
    const current = snapshot()
    if (!current) return
    setHistory((items) => [...items.slice(-24), current])
    setFuture([])
  }, [snapshot])

  const restore = (state: HistorySnapshot) => {
    setBytes(state.bytes.slice(0))
    setAnnotations(structuredClone(state.annotations))
    setRotations([...state.rotations])
    setMetadata({ ...state.metadata })
    setSelectedId(null)
    setSelectedPages(new Set())
    setNativeSelection(null)
    setNativeDraft('')
  }

  const undo = useCallback(() => {
    if (!history.length) return
    const current = snapshot()
    const previous = history[history.length - 1]
    if (current) setFuture((items) => [cloneSnapshot(current), ...items].slice(0, 25))
    setHistory((items) => items.slice(0, -1))
    restore(previous)
  }, [history, snapshot])

  const redo = useCallback(() => {
    if (!future.length) return
    const current = snapshot()
    const next = future[0]
    if (current) setHistory((items) => [...items.slice(-24), cloneSnapshot(current)])
    setFuture((items) => items.slice(1))
    restore(next)
  }, [future, snapshot])

  const chooseTool = (next: Tool) => {
    setTool(next)
    if (next === 'editText') setSelectedId(null)
    if (next !== 'editText') {
      setNativeSelection(null)
      setNativeDraft('')
    }
  }

  const decryptInputPdf = async (file: File) => {
    const raw = await file.arrayBuffer()
    const task = pdfjsLib.getDocument({ data: new Uint8Array(raw.slice(0)) })
    try {
      await task.promise
      return raw
    } catch (error) {
      const message = error instanceof Error ? `${error.name} ${error.message}` : String(error)
      if (!/password/i.test(message)) throw error
      const password = await new Promise<string | null>((resolve) => {
        setTextPromptValue('')
        setTextPrompt({
          kind: 'password',
          title: 'Unlock this PDF',
          description: `${file.name} is password protected. Enter its document password to open it locally.`,
          label: 'Document password',
          action: 'Unlock PDF',
          resolve,
        })
      })
      if (password === null) throw new Error('Password-protected PDF was not opened.')
      setStatus('Decrypting PDF locally…')
      return decryptPdf(raw, password)
    } finally {
      void task.destroy().catch(() => undefined)
    }
  }

  const preparedFiles = async (files: File[]) => Promise.all(files.map(async (file) => {
    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')
    if (!isPdf) return file
    const raw = await decryptInputPdf(file)
    return new File([raw], file.name, { type: 'application/pdf', lastModified: file.lastModified })
  }))

  const loadNewDocument = async (
    documentName: string,
    raw: ArrayBuffer,
    existing?: LibraryDocument,
  ) => {
    const id = existing?.id || crypto.randomUUID()
    let nextMetadata = existing?.metadata || EMPTY_META
    try {
      if (!existing?.metadata) nextMetadata = await readMetadata(raw)
    } catch {
      // Metadata is optional.
    }

    setActiveId(id)
    setName(documentName)
    setBytes(raw.slice(0))
    setAnnotations(existing?.annotations || [])
    setRotations(existing?.rotations || [])
    setMetadata(nextMetadata)
    setCurrentPage(0)
    setSelectedPages(new Set())
    setSelectedId(null)
    setNativeSelection(null)
    setNativeDraft('')
    setHistory([])
    setFuture([])
    setPanel('pages')
    setSearchText('')
    setSearchMatches([])
    setViewMode('single')

    try {
      setFormFields(await readFormFields(raw))
    } catch {
      setFormFields([])
    }

    try {
      const task = pdfjsLib.getDocument({ data: new Uint8Array(raw.slice(0)) })
      const document = await task.promise
      const count = document.numPages
      const embeddedRotations = await Promise.all(Array.from({ length: count }, async (_, index) => (await document.getPage(index + 1)).rotate))
      const initialRotations = existing?.rotations?.length === count ? existing.rotations : embeddedRotations
      setRotations([...initialRotations])
      await task.destroy()
      await saveDocument({
        id,
        name: documentName,
        bytes: raw.slice(0),
        pageCount: count,
        size: raw.byteLength,
        updatedAt: Date.now(),
        annotations: existing?.annotations || [],
        rotations: [...initialRotations],
        metadata: nextMetadata,
      })
      await refreshLibrary()
    } catch {
      // The viewer effect reports load failures.
    }
  }

  const importFiles = async (files: FileList | File[]) => {
    const selectedFiles = Array.from(files)
    if (!selectedFiles.length) return
    setStatus('Opening document…')

    try {
      let raw: ArrayBuffer
      let documentName: string
      if (
        selectedFiles.length === 1 &&
        (selectedFiles[0].type === 'application/pdf' || selectedFiles[0].name.toLowerCase().endsWith('.pdf'))
      ) {
        raw = await decryptInputPdf(selectedFiles[0])
        documentName = selectedFiles[0].name
      } else {
        const prepared = await preparedFiles(selectedFiles)
        raw = await createPdfFromFiles(prepared)
        documentName = selectedFiles.length === 1
          ? `${selectedFiles[0].name.replace(/\.[^.]+$/, '')}.pdf`
          : 'Combined document.pdf'
      }
      await loadNewDocument(documentName, raw)
      setStatus('Document loaded')
    } catch (error) {
      console.error(error)
      const detail = error instanceof Error ? error.message : ''
      if (/password/i.test(detail)) setStatus(detail)
      else if (/invalid|corrupt|structure|header|parse|not a pdf|no pdf/i.test(detail) || !detail) setStatus('Could not open this file: it does not look like a valid PDF.')
      else setStatus(`Could not open this file: ${detail}`)
    }
  }

  const openLibraryDoc = async (document: LibraryDocument) => {
    await loadNewDocument(document.name, document.bytes, document)
    setStatus('Opened from local library')
  }

  useEffect(() => {
    const openById = (event: Event) => {
      const id: unknown = (event as CustomEvent).detail
      if (typeof id !== 'string') return
      void listDocuments().then(async documents => {
        const document = documents.find(item => item.id === id)
        if (document) await openLibraryDoc(document)
      }).catch(() => setStatus('Could not open this local document.'))
    }
    window.addEventListener('pdf-forge:open-document', openById)
    return () => window.removeEventListener('pdf-forge:open-document', openById)
  }, [openLibraryDoc])

  const closeDocument = () => {
    setActiveId(null)
    setBytes(null)
    setPdf(null)
    setName('Untitled.pdf')
    setAnnotations([])
    setRotations([])
    setSelectedPages(new Set())
    setCurrentPage(0)
    setHistory([])
    setFuture([])
    setPanel('library')
    setSelectedId(null)
    setNativeSelection(null)
    setNativeDraft('')
    setViewMode('single')
  }

  const mergeFiles = async (files: FileList | null) => {
    if (!bytes || !files?.length) return
    pushHistory()
    setStatus('Merging files…')

    try {
      const prepared = await preparedFiles(Array.from(files))
      const next = await mergePdfs(bytes, prepared)
      const task = pdfjsLib.getDocument({ data: new Uint8Array(next.slice(0)) })
      const document = await task.promise
      const extraCount = document.numPages - pageCount
      const appendedRotations = await Promise.all(Array.from({ length: Math.max(0, extraCount) }, async (_, index) => (await document.getPage(pageCount + index + 1)).rotate))
      await task.destroy()
      setBytes(next)
      setRotations((items) => [...items, ...appendedRotations])
      setSelectedPages(new Set())
      setStatus('Files merged')
    } catch (error) {
      console.error(error)
      setStatus(error instanceof Error ? error.message : 'Merge failed.')
    }
  }

  const rotatePage = (delta: number) => {
    pushHistory()
    setNativeSelection(null)
    setRotations((items) => items.map(
      (value, index) => index === currentPage ? (value + delta + 360) % 360 : value,
    ))
  }

  // Page-structure operations run QPDF and can take a moment; search waits for them so it
  // never reads the file from before the operation finished.
  const structureOpRef = useRef<Promise<unknown>>(Promise.resolve())
  const bytesRef = useRef<ArrayBuffer | null>(null)
  useEffect(() => { bytesRef.current = bytes }, [bytes])
  const hasDocument = Boolean(bytes)
  useEffect(() => {
    if (!hasDocument) return
    const timer = window.setTimeout(() => { void import('./lib/security').then((module) => module.warmUpQpdf()) }, 1200)
    return () => window.clearTimeout(timer)
  }, [hasDocument])
  const trackStructure = <T,>(operation: () => Promise<T>) => {
    const running = operation()
    structureOpRef.current = running.catch(() => undefined)
    return running
  }

  const deletePage = () => trackStructure(async () => {
    if (!bytes || pageCount <= 1) return
    pushHistory()
    const order = Array.from({ length: pageCount }, (_, index) => index)
      .filter((index) => index !== currentPage)
    const next = await reorderPdf(bytes, order, order.map(() => 0))
    setBytes(next)
    setRotations(order.map((index) => rotations[index] || 0))
    setAnnotations(remapAnnotations(annotations, order))
    setCurrentPage(Math.min(currentPage, pageCount - 2))
    setSelectedPages(new Set())
  })

  const copyPage = () => trackStructure(async () => {
    if (!bytes) return
    pushHistory()
    const next = await duplicatePage(bytes, currentPage)
    const nextRotations = [...rotations]
    nextRotations.splice(currentPage + 1, 0, rotations[currentPage] || 0)
    const nextAnnotations = annotations.map((annotation) => ({
      ...annotation,
      page: annotation.page > currentPage ? annotation.page + 1 : annotation.page,
    }))
    const duplicates = annotations
      .filter((annotation) => annotation.page === currentPage)
      .map((annotation) => ({
        ...structuredClone(annotation),
        id: crypto.randomUUID(),
        page: currentPage + 1,
      }))
    setBytes(next)
    setRotations(nextRotations)
    setAnnotations([...nextAnnotations, ...duplicates])
    setCurrentPage(currentPage + 1)
    setSelectedPages(new Set())
  })

  const movePage = (from: number, to: number) => trackStructure(async () => {
    if (!bytes || from === to || to < 0 || to >= pageCount) return
    pushHistory()
    const order = Array.from({ length: pageCount }, (_, index) => index)
    const [moved] = order.splice(from, 1)
    order.splice(to, 0, moved)
    const next = await reorderPdf(bytes, order, order.map(() => 0))
    setBytes(next)
    setRotations(order.map((index) => rotations[index] || 0))
    setAnnotations(remapAnnotations(annotations, order))
    setCurrentPage(to)
    setSelectedPages(new Set())
  })

  const togglePageSelected = (index: number, checked: boolean) => {
    setSelectedPages((previous) => {
      const next = new Set(previous)
      if (checked) next.add(index)
      else next.delete(index)
      return next
    })
  }

  const bulkRotate = (delta: number) => {
    if (!selectedPages.size) return
    pushHistory()
    setRotations((items) => items.map(
      (value, index) => selectedPages.has(index) ? (value + delta + 360) % 360 : value,
    ))
    setStatus(`Rotated ${selectedPages.size} selected pages`)
  }

  const bulkDelete = () => trackStructure(async () => {
    if (!bytes || !selectedPages.size) return
    const actualPageCount = await getPageCount(bytes)
    const selected = new Set([...selectedPages].filter(index => index >= 0 && index < actualPageCount))
    if (!selected.size) {
      setSelectedPages(new Set())
      return
    }
    if (selected.size >= actualPageCount) {
      setStatus('A PDF must keep at least one page.')
      return
    }
    pushHistory()
    const order = Array.from({ length: actualPageCount }, (_, index) => index)
      .filter((index) => !selected.has(index))
    const next = await reorderPdf(bytes, order, order.map(() => 0))
    const currentNew = Math.max(0, order.indexOf(currentPage))
    setBytes(next)
    setRotations(order.map((index) => rotations[index] || 0))
    setAnnotations(remapAnnotations(annotations, order))
    setCurrentPage(currentNew)
    setSelectedPages(new Set())
    setStatus('Selected pages deleted')
  })

  const bulkDuplicate = () => trackStructure(async () => {
    if (!bytes || !selectedPages.size) return
    const actualPageCount = await getPageCount(bytes)
    const picked = new Set([...selectedPages].filter(index => index >= 0 && index < actualPageCount))
    if (!picked.size) { setSelectedPages(new Set()); return }
    pushHistory()
    const order: number[] = []
    const newPosition = new Map<number, number>()
    for (let index = 0; index < actualPageCount; index++) {
      newPosition.set(index, order.length)
      order.push(index)
      if (picked.has(index)) order.push(index)
    }
    const next = await reorderPdf(bytes, order, order.map(() => 0))
    const moved = annotations.map((annotation) => ({ ...annotation, page: newPosition.get(annotation.page) ?? annotation.page }))
    const copies = annotations
      .filter((annotation) => picked.has(annotation.page))
      .map((annotation) => ({ ...structuredClone(annotation), id: crypto.randomUUID(), page: (newPosition.get(annotation.page) ?? annotation.page) + 1 }))
    setBytes(next)
    setRotations(order.map((index) => rotations[index] || 0))
    setAnnotations([...moved, ...copies])
    setCurrentPage(newPosition.get(Math.min(...picked)) ?? 0)
    setSelectedPages(new Set())
    setStatus(`Duplicated ${picked.size} ${picked.size === 1 ? 'page' : 'pages'}`)
  })

  const sourceWithRotations = async () => {
    if (!bytes) return null
    return rotations.some(Boolean)
      ? rotatePdfPages(bytes, rotations)
      : bytes
  }

  const bulkExtract = async () => {
    if (!selectedPages.size) return
    const source = await sourceWithRotations()
    if (!source) return
    const actualPageCount = await getPageCount(source)
    const indices = [...selectedPages].filter(index => index >= 0 && index < actualPageCount).sort((a, b) => a - b)
    if (!indices.length) {
      setSelectedPages(new Set())
      return
    }
    const output = await extractPages(source, indices)
    downloadBytes(output, `${name.replace(/\.pdf$/i, '')}-selected-pages.pdf`)
    setStatus(`Extracted ${indices.length} selected pages`)
  }

  const addAnnotation = (annotation: Annotation) => {
    pushHistory()
    setAnnotations((items) => [...items, annotation])
    setSelectedId(annotation.id)
    setNativeSelection(null)
    setTool('select')
  }

  const saveReusableSignature = (annotation: Annotation) => {
    setTextPromptValue(`Signature ${signaturePresets.length + 1}`)
    setTextPrompt({
      kind: 'signature',
      title: 'Save this signature',
      description: 'Give your signature a recognizable name. It will remain stored on this device for future documents.',
      label: 'Signature name',
      action: 'Save Signature',
      annotation,
    })
  }

  const closeTextPrompt = () => {
    textPrompt?.resolve?.(null)
    setTextPrompt(null)
  }

  const submitTextPrompt = () => {
    if (!textPrompt || !textPromptValue.trim()) return
    if (textPrompt.kind === 'password') {
      textPrompt.resolve?.(textPromptValue)
      setTextPrompt(null)
      return
    }
    const preset = textPrompt.annotation ? presetFromAnnotation(textPrompt.annotation, textPromptValue.trim()) : null
    if (!preset) { setStatus('Draw a signature first.'); setTextPrompt(null); return }
    const next = [preset, ...signaturePresets].slice(0, 8)
    setSignaturePresets(next)
    storeSignaturePresets(next)
    setTextPrompt(null)
    setStatus('Reusable signature saved locally')
  }

  const insertSignaturePreset = (preset: SignaturePreset) => {
    addAnnotation(annotationFromPreset(preset, currentPage, color, strokeWidth))
    setStatus(`Inserted ${preset.name}`)
  }

  const removeSignaturePreset = (id: string) => {
    const next = signaturePresets.filter((preset) => preset.id !== id)
    setSignaturePresets(next)
    storeSignaturePresets(next)
  }

  const updateSelected = (patch: Partial<Annotation>) => {
    if (!selectedId) return
    pushHistory()
    setAnnotations((items) => items.map(
      (annotation) => annotation.id === selectedId ? { ...annotation, ...patch } : annotation,
    ))
  }

  const updateAnnotationLive = (id: string, patch: Partial<Annotation>) => {
    setAnnotations((items) => items.map(
      (annotation) => annotation.id === id ? { ...annotation, ...patch } : annotation,
    ))
  }

  const deleteSelected = useCallback(() => {
    if (!selectedId) return
    pushHistory()
    setAnnotations((items) => items.filter((annotation) => annotation.id !== selectedId))
    setSelectedId(null)
  }, [pushHistory, selectedId])

  const pickNativeText = async (pageIndex: number, displayPoint: Point, hint: string) => {
    if (!bytes || nativeBusy) return
    setCurrentPage(pageIndex)
    setNativeBusy(true)
    setNativeSelection(null)
    setNativeDraft('')
    setStatus('Finding editable PDF text…')

    try {
      const rotation = rotations[pageIndex] || 0
      const point = inverseRotatePoint(displayPoint.x, displayPoint.y, rotation)
      const picked = await pickNativeTextObject(bytes, pageIndex, point, hint)
      setNativeSelection(picked)
      setNativeDraft(picked?.text || '')
      setSelectedId(null)
      setStatus(picked
        ? 'Text object selected — edit it in the right panel'
        : 'No editable PDF text object at that spot')
    } catch (error) {
      console.error(error)
      setStatus('That text could not be opened for editing.')
    } finally {
      setNativeBusy(false)
    }
  }

  const applyNativeTextEdit = () => trackStructure(async () => {
    if (
      !bytes || !nativeSelection || nativeBusy ||
      nativeDraft === nativeSelection.text || !nativeDraft.length
    ) return

    pushHistory()
    setNativeBusy(true)
    setStatus('Updating existing PDF text…')
    try {
      const { bytes: next, notice } = await replaceNativeTextObjectDetailed(bytes, nativeSelection, nativeDraft)
      setBytes(next)
      setSearchMatches([])
      setNativeSelection(null)
      setNativeDraft('')
      setStatus(notice || 'Existing PDF text updated')
      setNativeNotice(notice || 'Existing PDF text updated')
    } catch (error) {
      console.error(error)
      setStatus(error instanceof Error ? error.message : 'Could not update this PDF text object.')
    } finally {
      setNativeBusy(false)
    }
  })

  const deleteNativeText = () => trackStructure(async () => {
    if (!bytes || !nativeSelection || nativeBusy) return
    pushHistory()
    setNativeBusy(true)
    setStatus('Deleting existing PDF text…')
    try {
      const next = await deleteNativeTextObject(bytes, nativeSelection)
      setBytes(next)
      setSearchMatches([])
      setNativeSelection(null)
      setNativeDraft('')
      setStatus('Existing PDF text deleted')
    } catch (error) {
      console.error(error)
      setStatus(error instanceof Error ? error.message : 'Could not delete this PDF text object.')
    } finally {
      setNativeBusy(false)
    }
  })

  const prepareFinalPdf = useCallback(async () => {
    if (!bytes) throw new Error('No PDF is open.')
    const redactions = annotations.filter((ann) => ann.type === 'redaction')
    const notes = annotations.filter((ann) => ann.type === 'note')
    const ordinary = annotations.filter((ann) => ann.type !== 'redaction' && ann.type !== 'note')
    let finalized: Uint8Array
    if (redactions.length) {
      const flattened = await flattenAnnotations(bytes, annotationsForExport(ordinary, rotations), metadata)
      const redacted = await secureRedactPdf(arrayBufferFrom(flattened), redactions, rotations)
      finalized = new Uint8Array(redacted)
    } else {
      const rotated = rotations.some(Boolean)
        ? await rotatePdfPages(bytes, rotations)
        : bytes
      finalized = await flattenAnnotations(rotated, annotationsForExport(ordinary, rotations), metadata)
    }
    if (!notes.length) return finalized
    return new Uint8Array(await embedNativeNotes(arrayBufferFrom(finalized), notes))
  }, [annotations, bytes, metadata, pageCount, rotations])

  const exportPdf = useCallback(async () => {
    if (!bytes) return
    setStatus('Preparing export…')
    try {
      const output = await prepareFinalPdf()
      downloadBytes(output, `${name.replace(/\.pdf$/i, '')}-edited.pdf`)
      setStatus('Export complete')
    } catch (error) {
      console.error(error)
      setStatus('Export failed for this document.')
    }
  }, [bytes, name, prepareFinalPdf])

  // Edits can take a moment (PDFium + the safety render check). Export and Save must use the finished result.
  const exportRef = useRef(exportPdf)
  exportRef.current = exportPdf
  const exportWhenIdle = async () => {
    await structureOpRef.current
    await new Promise((resolve) => window.setTimeout(resolve, 120)) // let the edited file commit to state
    void exportRef.current()
  }

  const saveToLibrary = async () => {
    if (!bytes || !activeId) return
    setSaveState('saving')
    await saveDocument({
      id: activeId,
      name,
      bytes: bytes.slice(0),
      pageCount,
      size: bytes.byteLength,
      updatedAt: Date.now(),
      annotations,
      rotations,
      metadata,
    })
    await refreshLibrary()
    setSaveState('saved')
    setStatus('Saved to local library')
  }

  const applyAdvancedMutation = (next: ArrayBuffer, options: AdvancedApplyOptions = {}) => {
    setBytes(next.slice(0))
    if (options.rotations) setRotations(options.rotations)
    if (options.annotations) setAnnotations(options.annotations)
    if (options.metadata) setMetadata(options.metadata)
    if (typeof options.page === 'number') setCurrentPage(Math.max(0, options.page))
    setSelectedPages(new Set())
    setSelectedId(null)
    setNativeSelection(null)
    setNativeDraft('')
    setSearchMatches([])
    if (options.status) setStatus(options.status)
    void readFormFields(next).then(setFormFields).catch(() => setFormFields([]))
  }

  const fitView = async (mode: 'page' | 'width') => {
    if (!pdf) return
    try {
      const page = await pdf.getPage(currentPage + 1)
      const viewport = page.getViewport({ scale: 1, rotation: rotations[currentPage] || 0 })
      const scroller = document.querySelector<HTMLElement>('.page-scroll')
      if (!scroller) return
      const widthScale = Math.max(0.4, (scroller.clientWidth - 80) / viewport.width)
      const heightScale = Math.max(0.4, (scroller.clientHeight - 125) / viewport.height)
      setZoom(Math.min(2.4, mode === 'width' ? widthScale : Math.min(widthScale, heightScale)))
    } catch {
      // Ignore transient PDF reloads.
    }
  }

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await document.querySelector<HTMLElement>('.app-shell')?.requestFullscreen()
    } catch {
      setStatus('Fullscreen is not available in this browser context.')
    }
  }

  const runExtract = async () => {
    const indices = parsePageRange(extractRange, pageCount)
    if (!indices.length) {
      setStatus('Enter a valid page range, such as 1-3, 5.')
      return
    }
    const source = await sourceWithRotations()
    if (!source) return
    const output = await extractPages(source, indices)
    downloadBytes(output, `${name.replace(/\.pdf$/i, '')}-pages-${extractRange.replace(/\s/g, '')}.pdf`)
    setExtractOpen(false)
    setStatus(`Extracted ${indices.length} page${indices.length === 1 ? '' : 's'}`)
  }

  const searchPdf = useCallback(async () => {
    await structureOpRef.current
    await new Promise((resolve) => window.setTimeout(resolve, 60)) // let the new file commit
    const bytes = bytesRef.current
    if (!bytes || !searchText.trim()) {
      setSearchMatches([])
      return
    }
    const query = searchText.trim().toLowerCase()
    const found: number[] = []
    setStatus('Searching…')
    const task = pdfjsLib.getDocument({ data: new Uint8Array(bytes.slice(0)) })
    try {
      const document = await task.promise
      for (let index = 0; index < document.numPages; index++) {
        const page = await document.getPage(index + 1)
        const content = await page.getTextContent()
        const text = content.items
          .map((item) => 'str' in item ? item.str : '')
          .join(' ')
          .toLowerCase()
        if (text.includes(query)) found.push(index)
      }
      setSearchMatches(found)
      setSearchMatchIndex(0)
      if (found.length) setCurrentPage(found[0])
      setStatus(found.length
        ? `${found.length} matching page${found.length === 1 ? '' : 's'}`
        : 'No matches')
    } catch (error) {
      console.error(error)
      setSearchMatches([])
      setStatus('Search failed for this document.')
    } finally {
      void task.destroy()
    }
  }, [bytes, searchText])

  const cycleSearch = (delta: number) => {
    if (!searchMatches.length) return
    const next = (searchMatchIndex + delta + searchMatches.length) % searchMatches.length
    setSearchMatchIndex(next)
    setCurrentPage(searchMatches[next])
  }

  const changeFormField = async (field: FormFieldState, nextValue: string | string[] | boolean) => {
    if (!bytes) return
    pushHistory()
    // Show the new value immediately; writing it into the PDF can take a moment on large files.
    setFormFields((items) => items.map((item) => item.name === field.name ? { ...item, value: nextValue } : item))
    try {
      const next = await updateFormField(bytes, field, nextValue)
      setBytes(next)
      setFormFields(await readFormFields(next))
      setStatus('Form field updated')
    } catch (error) {
      console.error(error)
      setFormFields(await readFormFields(bytes).catch(() => []))
      setStatus('This form field could not be changed.')
    }
  }

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement
      const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        if (event.shiftKey) redo()
        else undo()
        return
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void exportWhenIdle()
        return
      }
      if (typing) return
      if (event.key === 'Delete' || event.key === 'Backspace') deleteSelected()
      if (event.key === 'ArrowRight' || event.key === 'PageDown') {
        setCurrentPage((page) => Math.min(pageCount - 1, page + 1))
      }
      if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        setCurrentPage((page) => Math.max(0, page - 1))
      }
      if (event.key === 'Escape') {
        setTool('select')
        setSelectedId(null)
        setNativeSelection(null)
        setNativeDraft('')
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [deleteSelected, exportPdf, pageCount, redo, undo])

  const selected = useMemo(
    () => annotations.find((annotation) => annotation.id === selectedId) || null,
    [annotations, selectedId],
  )
  const selectedPageList = useMemo(
    () => [...selectedPages].sort((a, b) => a - b),
    [selectedPages],
  )
  const formWidgetEntries = useMemo(() => advancedFormFields.flatMap(field => field.widgets.map(widget => ({
    fieldName: field.name,
    type: field.type,
    widgetIndex: widget.widgetIndex,
    pageIndex: widget.pageIndex,
    geometry: widget.geometry,
  }))), [advancedFormFields])
  const selectedWidgetEntries = useMemo(() => formWidgetEntries.filter(widget => selectedFormWidgets.has(formWidgetKey(widget))), [formWidgetEntries, selectedFormWidgets])

  const selectFormWidget = (target: FormWidgetTarget | null, additive: boolean) => {
    if (!target) { setSelectedFormWidgets(new Set()); return }
    const key = formWidgetKey(target)
    setSelectedFormWidgets(previous => {
      if (!additive) return new Set([key])
      const next = new Set(previous)
      next.has(key) ? next.delete(key) : next.add(key)
      return next
    })
  }

  const commitFormWidget = async (target: FormWidgetTarget, geometry: FormWidgetGeometry) => {
    if (!bytes) return
    pushHistory()
    try {
      setStatus('Moving form widget…')
      const next = await updateFormWidgetGeometries(bytes, [{ ...target, geometry }])
      applyAdvancedMutation(next, { status: 'Form widget position updated' })
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not move this form widget.')
    }
  }

  const updateSelectedWidgetGeometry = async (label: string, geometries: Map<string, FormWidgetGeometry>) => {
    if (!bytes || !geometries.size) return
    pushHistory()
    try {
      setStatus(`${label}…`)
      const updates = selectedWidgetEntries.flatMap(widget => {
        const geometry = geometries.get(formWidgetKey(widget))
        return geometry ? [{ fieldName: widget.fieldName, widgetIndex: widget.widgetIndex, geometry }] : []
      })
      const next = await updateFormWidgetGeometries(bytes, updates)
      applyAdvancedMutation(next, { status: `${label} complete` })
    } catch (error) {
      setStatus(error instanceof Error ? error.message : `${label} failed.`)
    }
  }

  const alignFormWidgets = (mode: 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom') => {
    if (selectedWidgetEntries.length < 2) return
    const left = Math.min(...selectedWidgetEntries.map(item => item.geometry.x))
    const right = Math.max(...selectedWidgetEntries.map(item => item.geometry.x + item.geometry.width))
    const top = Math.min(...selectedWidgetEntries.map(item => item.geometry.y))
    const bottom = Math.max(...selectedWidgetEntries.map(item => item.geometry.y + item.geometry.height))
    const updates = new Map<string, FormWidgetGeometry>()
    selectedWidgetEntries.forEach(item => {
      const geometry = { ...item.geometry }
      if (mode === 'left') geometry.x = left
      if (mode === 'center') geometry.x = (left + right - geometry.width) / 2
      if (mode === 'right') geometry.x = right - geometry.width
      if (mode === 'top') geometry.y = top
      if (mode === 'middle') geometry.y = (top + bottom - geometry.height) / 2
      if (mode === 'bottom') geometry.y = bottom - geometry.height
      updates.set(formWidgetKey(item), geometry)
    })
    void updateSelectedWidgetGeometry(`Align ${mode}`, updates)
  }

  const distributeFormWidgets = (axis: 'horizontal' | 'vertical') => {
    if (selectedWidgetEntries.length < 3) return
    const sorted = [...selectedWidgetEntries].sort((a, b) => axis === 'horizontal'
      ? (a.geometry.x + a.geometry.width / 2) - (b.geometry.x + b.geometry.width / 2)
      : (a.geometry.y + a.geometry.height / 2) - (b.geometry.y + b.geometry.height / 2))
    const center = (item: typeof sorted[number]) => axis === 'horizontal' ? item.geometry.x + item.geometry.width / 2 : item.geometry.y + item.geometry.height / 2
    const first = center(sorted[0])
    const step = (center(sorted[sorted.length - 1]) - first) / (sorted.length - 1)
    const updates = new Map<string, FormWidgetGeometry>()
    sorted.forEach((item, index) => {
      const geometry = { ...item.geometry }
      if (axis === 'horizontal') geometry.x = first + step * index - geometry.width / 2
      else geometry.y = first + step * index - geometry.height / 2
      updates.set(formWidgetKey(item), geometry)
    })
    void updateSelectedWidgetGeometry(`Distribute ${axis}`, updates)
  }

  const duplicateSelectedFormWidgets = async (targetPage?: number) => {
    if (!bytes || !selectedWidgetEntries.length) return
    pushHistory()
    try {
      const next = await duplicateFormWidgets(bytes, selectedWidgetEntries.map(({ fieldName, widgetIndex }) => ({ fieldName, widgetIndex })), targetPage)
      setSelectedFormWidgets(new Set())
      if (targetPage !== undefined) setCurrentPage(targetPage)
      applyAdvancedMutation(next, { status: targetPage === undefined ? 'Form fields duplicated' : `Form fields copied to page ${targetPage + 1}` })
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not duplicate the selected fields.')
    }
  }
  const annotationsForPage = (index: number) => annotations.filter(
    (annotation) => annotation.page === index,
  )

  const dropFiles = async (event: React.DragEvent) => {
    event.preventDefault()
    const dropped = Array.from(event.dataTransfer.files)
    if (!dropped.length) return
    if (bytes) await mergeFiles(event.dataTransfer.files)
    else await importFiles(dropped)
  }

  const pageCanvas = (index: number, lazy = false) => {
    const common = {
      pdf,
      pageIndex: index,
      zoom,
      rotation: rotations[index] || 0,
      annotations: annotationsForPage(index),
      tool,
      color,
      strokeWidth,
      fontSize,
      selectedId,
      nativeSelection,
      onSelect: setSelectedId,
      onAdd: addAnnotation,
      onPickNativeText: (point: Point, hint: string) => void pickNativeText(index, point, hint),
      onBeginAnnotationEdit: pushHistory,
      onUpdateAnnotation: updateAnnotationLive,
      formWidgetMode: prepareForms,
      formWidgets: formWidgetEntries.filter(widget => widget.pageIndex === index),
      selectedFormWidgets,
      onSelectFormWidget: selectFormWidget,
      onCommitFormWidget: commitFormWidget,
      fillFields: formFields,
      onFillField: changeFormField,
    }

    if (lazy) {
      return <LazyPdfPage key={index} {...common} onFocus={() => setCurrentPage(index)} />
    }

    return (
      <div
        className="page-view"
        data-page={index}
        key={index}
        onPointerDownCapture={() => setCurrentPage(index)}
      >
        <PdfPageCanvas {...common} />
      </div>
    )
  }

  const textPromptDialog = textPrompt && (
    <div className="product-dialog-layer" role="presentation" onMouseDown={closeTextPrompt}>
      <section className="product-dialog" role="dialog" aria-modal="true" aria-labelledby="app-text-prompt-title" onMouseDown={(event) => event.stopPropagation()}>
        <header>
          <span className="product-dialog-icon">{textPrompt.kind === 'password' ? <Archive size={19} /> : <PenLine size={19} />}</span>
          <div>
            <h2 id="app-text-prompt-title">{textPrompt.title}</h2>
            <p>{textPrompt.description}</p>
          </div>
        </header>
        <label className="product-dialog-field">{textPrompt.label}
          <input
            autoFocus
            type={textPrompt.kind === 'password' ? 'password' : 'text'}
            value={textPromptValue}
            onChange={(event) => setTextPromptValue(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') submitTextPrompt(); if (event.key === 'Escape') closeTextPrompt() }}
          />
        </label>
        {textPrompt.kind === 'password' && <p className="product-dialog-trust"><Check size={13} /> Your password is used only to open this document on this device.</p>}
        <footer><button className="product-secondary" onClick={closeTextPrompt}>Cancel</button><button className="product-primary" disabled={!textPromptValue.trim()} onClick={submitTextPrompt}>{textPrompt.action}</button></footer>
      </section>
    </div>
  )

  const errorAlertView = errorAlert ? (
    <div className="app-error-alert" role="alert">
      <span>{errorAlert}</span>
      <button type="button" aria-label="Dismiss message" onClick={() => setErrorAlert('')}>×</button>
    </div>
  ) : null

  if (!bytes || !pdf) {
    return (
      <>
      {errorAlertView}
      <main className="welcome" onDragOver={(event) => event.preventDefault()} onDrop={dropFiles}>
        <div className="welcome-orb" />
        <header className="welcome-header">
          <div className="brand"><span className="brand-mark">P</span><span>PDF Forge</span></div>
          <span className="privacy-pill"><Check size={14} /> Local-first</span>
        </header>
        <section className="welcome-content">
          <div className="hero-copy">
            <span className="eyebrow">YOUR PDF WORKSPACE</span>
            <h1>Edit PDFs without<br /><em>giving them away.</em></h1>
            <p>Open, organize, annotate, edit text, OCR, redact, protect, optimize and export PDFs directly in your browser.</p>
            <div className="hero-actions">
              <button className="primary large" onClick={() => fileInput.current?.click()}>
                <Upload size={18} /> Open PDF or images
              </button>
              <span>or drop files anywhere</span>
            </div>
          </div>
          <div className="recent-card">
            <div className="recent-title">
              <div><span className="eyebrow">LOCAL LIBRARY</span><h2>Recent documents</h2></div>
              <Archive size={20} />
            </div>
            {documents.length ? (
              <div className="recent-list">
                {documents.slice(0, 6).map((document) => (
                  <button key={document.id} className="recent-row" onClick={() => void openLibraryDoc(document)}>
                    <span className="pdf-file-icon">PDF</span>
                    <span className="recent-meta">
                      <strong>{document.name}</strong>
                      <small>{document.pageCount} {document.pageCount === 1 ? 'page' : 'pages'} · {fileSize(document.size)}</small>
                    </span>
                    <ChevronRight size={16} />
                  </button>
                ))}
              </div>
            ) : (
              <div className="empty-recent"><Files size={36} /><p>Your recent PDFs will live here.</p></div>
            )}
          </div>
        </section>
        <section className="feature-strip">
          <span><PenLine /> Edit & sign</span>
          <span><Menu /> Organize pages</span>
          <span><ScanLine /> OCR & redact</span>
          <span><FormInput /> Fill forms</span>
        </section>
        <input
          ref={fileInput}
          hidden
          type="file"
          accept="application/pdf,image/png,image/jpeg"
          multiple
          onChange={(event) => event.target.files && void importFiles(event.target.files)}
        />
      </main>
      {textPromptDialog}
      </>
    )
  }

  return (
    <>
    {errorAlertView}
    <main className="app-shell" onDragOver={(event) => event.preventDefault()} onDrop={dropFiles}>
      <header className="topbar">
        <div className="brand compact"><span className="brand-mark">P</span><span>PDF Forge</span></div>
        <div className="doc-title">
          <input value={name} onChange={(event) => setName(event.target.value)} aria-label="Document name" />
          <span>{pageCount} {pageCount === 1 ? 'page' : 'pages'} · {fileSize(bytes.byteLength)}</span>
        </div>
        <div className="top-actions">
          <span className={`document-save-state ${saveState}`} aria-live="polite"><Check size={13} />{saveState === 'saved' ? 'Saved' : saveState === 'saving' ? 'Saving…' : 'Unsaved changes'}</span>
          <button className="icon-btn" title="Undo" disabled={!history.length} onClick={undo}><Undo2 /></button>
          <button className="icon-btn" title="Redo" disabled={!future.length} onClick={redo}><Redo2 /></button>
          <span className="divider" />
          <button className="soft-btn" onClick={() => void saveToLibrary()}><Save /> Save</button>
          <button className="primary" onClick={() => void exportWhenIdle()}><Download /> Export PDF</button>
          <button className="icon-btn" title="Close document" onClick={closeDocument}><X /></button>
        </div>
      </header>

      <section className={`workspace forge-editor-workbench ${navigatorOpen ? 'navigator-open' : 'navigator-closed'} ${inspectorOpen ? 'inspector-open' : 'inspector-closed'}`}>
        {(navigatorOpen || inspectorOpen) && <button className="forge-mobile-panel-backdrop" aria-label="Close side panel" onClick={() => { setNavigatorOpen(false); setInspectorOpen(false) }} />}
        <aside className="left-panel forge-navigator">
          <div className="forge-navigator-chrome">
            <div>
              <span>NAVIGATOR</span>
              <strong>Document</strong>
            </div>
            <button className="forge-panel-collapse" title="Hide navigator" aria-label="Hide navigator" onClick={() => setNavigatorOpen(false)}><ChevronLeft /></button>
          </div>
          <nav className="forge-navigator-tabs" aria-label="Document navigator">
            <button className={panel === 'pages' ? 'active' : ''} title="Pages" onClick={() => { setPanel('pages'); setNavigatorOpen(true) }}><Files /><span>Pages</span></button>
            <button className={panel === 'comments' ? 'active' : ''} title="Comments" onClick={() => { setPanel('comments'); setNavigatorOpen(true) }}><StickyNote /><span>Comments</span></button>
            <button className={panel === 'forms' ? 'active' : ''} title="Form fields" onClick={() => { setPanel('forms'); setNavigatorOpen(true) }}><FormInput /><span>Forms</span></button>
            <button className={panel === 'library' ? 'active' : ''} title="Library" onClick={() => { setPanel('library'); setNavigatorOpen(true) }}><Library /><span>Library</span></button>
            <button className={panel === 'info' ? 'active' : ''} title="Document info" onClick={() => { setPanel('info'); setNavigatorOpen(true) }}><Info /><span>Info</span></button>
          </nav>
          {panel === 'pages' && (
            <>
              <div className="panel-heading">
                <div><span className="eyebrow">ORGANIZE</span><h3>Pages</h3></div>
                <span>{pageCount}</span>
              </div>
              <div className="page-actions-grid">
                {/* With pages ticked these act on the ticked pages; otherwise on the current page. */}
                <button onClick={() => selectedPages.size ? bulkRotate(-90) : rotatePage(-90)} title={selectedPages.size ? `Rotate the ${selectedPages.size} ticked ${selectedPages.size === 1 ? 'page' : 'pages'} counter-clockwise` : 'Rotate left'}><RotateCcw /> Left</button>
                <button onClick={() => selectedPages.size ? bulkRotate(90) : rotatePage(90)} title={selectedPages.size ? `Rotate the ${selectedPages.size} ticked ${selectedPages.size === 1 ? 'page' : 'pages'} clockwise` : 'Rotate right'}><RotateCw /> Right</button>
                <button onClick={() => selectedPages.size ? void bulkDuplicate() : void copyPage()} title={selectedPages.size ? `Duplicate the ${selectedPages.size} ticked ${selectedPages.size === 1 ? 'page' : 'pages'}` : 'Duplicate current page'}><Copy /> Duplicate</button>
                <button onClick={() => selectedPages.size ? void bulkDelete() : void deletePage()} disabled={!selectedPages.size && pageCount <= 1} title={selectedPages.size ? `Delete the ${selectedPages.size} ticked ${selectedPages.size === 1 ? 'page' : 'pages'}` : 'Delete current page'}><Trash2 /> Delete</button>
              </div>
              <div className="page-select-toolbar">
                <label>
                  <input
                    type="checkbox"
                    checked={selectedPages.size === pageCount && pageCount > 0}
                    onChange={(event) => setSelectedPages(
                      event.target.checked
                        ? new Set(Array.from({ length: pageCount }, (_, index) => index))
                        : new Set(),
                    )}
                  />
                  Select all
                </label>
                {selectedPages.size > 0 && <span>{selectedPages.size} selected</span>}
              </div>
              {selectedPages.size > 0 && (
                <div className="bulk-page-actions">
                  <button title="Rotate selected left" onClick={() => bulkRotate(-90)}><RotateCcw /></button>
                  <button title="Rotate selected right" onClick={() => bulkRotate(90)}><RotateCw /></button>
                  <button title="Extract selected pages" onClick={() => void bulkExtract()}><Split /></button>
                  <button title="Delete selected pages" onClick={() => void bulkDelete()}><Trash2 /></button>
                </div>
              )}
              <div className="thumbnail-list">
                {Array.from({ length: pageCount }, (_, index) => (
                  <div
                    key={`${index}-${rotations[index] || 0}`}
                    className={`thumb-drag-wrap ${selectedPages.has(index) ? 'multi-selected' : ''}`}
                    draggable
                    onDragStart={() => setDragPage(index)}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={() => {
                      if (dragPage !== null) void movePage(dragPage, index)
                      setDragPage(null)
                    }}
                  >
                    <label className="page-select-check" onPointerDown={(event) => event.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`Select page ${index + 1}`}
                        checked={selectedPages.has(index)}
                        onChange={(event) => togglePageSelected(index, event.target.checked)}
                      />
                    </label>
                    <Thumbnail
                      pdf={pdf}
                      pageIndex={index}
                      rotation={rotations[index] || 0}
                      active={currentPage === index}
                      onClick={() => setCurrentPage(index)}
                    />
                  </div>
                ))}
              </div>
            </>
          )}

          {panel === 'library' && (
            <>
              <div className="panel-heading">
                <div><span className="eyebrow">LOCAL</span><h3>Library</h3></div>
                <button className="icon-btn small" onClick={() => fileInput.current?.click()}><Plus /></button>
              </div>
              <button className="drop-card" onClick={() => fileInput.current?.click()}>
                <Upload /><strong>Open files</strong><span>PDF, PNG or JPG</span>
              </button>
              <div className="library-list">
                {documents.map((document) => (
                  <div key={document.id} className={`library-item ${document.id === activeId ? 'active' : ''}`}>
                    <button onClick={() => void openLibraryDoc(document)}>
                      <span className="pdf-file-icon">PDF</span>
                      <span><strong>{document.name}</strong><small>{document.pageCount} {document.pageCount === 1 ? 'page' : 'pages'} · {fileSize(document.size)}</small></span>
                    </button>
                    <button
                      className="trash-mini"
                      title="Remove from library"
                      onClick={async () => {
                        await deleteDocument(document.id)
                        await refreshLibrary()
                      }}
                    >
                      <Trash2 />
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}

          {panel === 'forms' && (
            <>
              <div className="panel-heading">
                <div><span className="eyebrow">ACROFORM</span><h3>Form fields</h3></div>
                <span>{formFields.length}</span>
              </div>
              {!!advancedFormFields.length && <button
                className={`prepare-form-toggle ${prepareForms ? 'active' : ''}`}
                aria-pressed={prepareForms}
                onClick={() => {
                  const next = !prepareForms
                  setPrepareForms(next)
                  setSelectedFormWidgets(new Set())
                  if (next) { setTool('select'); setNativeSelection(null); setSelectedId(null) }
                }}
              ><MousePointer2 /> {prepareForms ? 'Finish preparing form' : 'Prepare form on page'}</button>}
              {prepareForms && <div className="form-layout-tools" aria-label="Form layout tools">
                <div className="form-selection-summary"><strong>{selectedWidgetEntries.length}</strong> selected <span>Shift/Ctrl-click to select several</span></div>
                <div className="form-layout-grid">
                  <button disabled={selectedWidgetEntries.length < 2} onClick={() => alignFormWidgets('left')}>Align left</button>
                  <button disabled={selectedWidgetEntries.length < 2} onClick={() => alignFormWidgets('center')}>Center</button>
                  <button disabled={selectedWidgetEntries.length < 2} onClick={() => alignFormWidgets('right')}>Align right</button>
                  <button disabled={selectedWidgetEntries.length < 2} onClick={() => alignFormWidgets('top')}>Align top</button>
                  <button disabled={selectedWidgetEntries.length < 2} onClick={() => alignFormWidgets('middle')}>Middle</button>
                  <button disabled={selectedWidgetEntries.length < 2} onClick={() => alignFormWidgets('bottom')}>Align bottom</button>
                  <button disabled={selectedWidgetEntries.length < 3} onClick={() => distributeFormWidgets('horizontal')}>Distribute H</button>
                  <button disabled={selectedWidgetEntries.length < 3} onClick={() => distributeFormWidgets('vertical')}>Distribute V</button>
                </div>
                <button disabled={!selectedWidgetEntries.length} onClick={() => void duplicateSelectedFormWidgets()}><Copy /> Duplicate selected fields</button>
                <div className="form-copy-row">
                  <label>Copy to page <input aria-label="Copy form fields to page" type="number" min="1" max={pageCount} value={formCopyPage} onChange={event => setFormCopyPage(Math.max(1, Math.min(pageCount, Number(event.target.value) || 1)))} /></label>
                  <button disabled={!selectedWidgetEntries.length} onClick={() => void duplicateSelectedFormWidgets(formCopyPage - 1)}>Copy</button>
                </div>
              </div>}
              {!formFields.length && (
                <div className="empty-panel"><FormInput /><strong>No form fields found</strong><p>You can still add text anywhere using the Text tool.</p></div>
              )}
              <div className="form-list">
                {formFields.map((field) => (
                  <label key={field.name} className="form-field">
                    <span>{field.name}</span>
                    <small>{field.type}</small>
                    {field.type === 'checkbox' ? (
                      <input
                        type="checkbox"
                        disabled={field.readOnly}
                        checked={Boolean(field.value)}
                        onChange={(event) => void changeFormField(field, event.target.checked)}
                      />
                    ) : field.options?.length ? (
                      <select
                        disabled={field.readOnly}
                        multiple={field.multiple}
                        value={field.multiple ? (Array.isArray(field.value) ? field.value : []) : String(field.value)}
                        onChange={(event) => void changeFormField(field, field.multiple ? Array.from(event.target.selectedOptions, option => option.value) : event.target.value)}
                      >
                        {!field.multiple && <option value="">Choose…</option>}
                        {field.options.map((option) => <option key={option}>{option}</option>)}
                      </select>
                    ) : (
                      <input
                        disabled={field.readOnly || field.type === 'unknown'}
                        value={String(field.value)}
                        onChange={(event) => setFormFields((items) => items.map(
                          (item) => item.name === field.name ? { ...item, value: event.target.value } : item,
                        ))}
                        onBlur={(event) => void changeFormField(field, event.target.value)}
                      />
                    )}
                  </label>
                ))}
              </div>
            </>
          )}

          {panel === 'comments' && (
            <>
              <div className="panel-heading">
                <div><span className="eyebrow">REVIEW</span><h3>Comments</h3></div>
                <span>{annotations.filter((ann) => ann.type === 'note').length}</span>
              </div>
              <p className="panel-supporting-copy">Review notes and conversations across this document.</p>
              <button className="drop-card comment-add" onClick={() => chooseTool('note')}>
                <StickyNote /><strong>Add sticky note</strong><span>Click anywhere on a page</span>
              </button>
              <div className="comment-list">
                {annotations.filter((ann) => ann.type === 'note').map((note) => (
                  <button key={note.id} className={selectedId === note.id ? 'active' : ''} onClick={() => { setCurrentPage(note.page); setSelectedId(note.id); chooseTool('select') }}>
                    <StickyNote /><span><strong>Page {note.page + 1}</strong><small>{note.text || 'Empty note'}</small></span>
                  </button>
                ))}
                {!annotations.some((ann) => ann.type === 'note') && (
                  <div className="empty-panel"><StickyNote /><strong>No comments yet</strong><p>Add comments and annotations while reviewing your document. They will appear here for easy navigation.</p></div>
                )}
              </div>
            </>
          )}

          {panel === 'info' && (
            <>
              <div className="panel-heading"><div><span className="eyebrow">DOCUMENT</span><h3>Properties</h3></div><Info /></div>
              <div className="meta-form">
                <label>Title<input value={metadata.title} onChange={(event) => setMetadata({ ...metadata, title: event.target.value })} /></label>
                <label>Author<input value={metadata.author} onChange={(event) => setMetadata({ ...metadata, author: event.target.value })} /></label>
                <label>Subject<input value={metadata.subject} onChange={(event) => setMetadata({ ...metadata, subject: event.target.value })} /></label>
                <label>Keywords<textarea rows={4} value={metadata.keywords} onChange={(event) => setMetadata({ ...metadata, keywords: event.target.value })} placeholder="invoice, client, 2026" /></label>
              </div>
            </>
          )}
        </aside>

        <section className="editor-column">
          <div className="editor-toolbar forge-context-bar">
            <button className={`forge-navigator-toggle ${navigatorOpen ? 'active' : ''}`} onClick={() => setNavigatorOpen((open) => !open)} title="Toggle navigator"><Files /><span>Navigator</span></button>
            <span className="forge-context-divider" />
            <div className="tool-group">
              <button className={tool === 'select' ? 'active' : ''} onClick={() => chooseTool('select')} title="Select"><MousePointer2 /><span>Select</span></button>
              <button className={tool === 'editText' ? 'active' : ''} onClick={() => chooseTool('editText')} title="Edit existing text"><PenLine /><span>Edit text</span></button>
              <button className={tool === 'text' ? 'active' : ''} onClick={() => chooseTool('text')} title="Add text"><Type /><span>Add text</span></button>
              <button className={tool === 'note' ? 'active' : ''} onClick={() => chooseTool('note')} title="Sticky note"><StickyNote /><span>Comment</span></button>
              <button className={tool === 'highlight' ? 'active' : ''} onClick={() => chooseTool('highlight')} title="Highlight"><Highlighter /><span>Highlight</span></button>
              <button className={tool === 'rectangle' ? 'active' : ''} onClick={() => chooseTool('rectangle')} title="Rectangle"><Shapes /><span>Shape</span></button>
              <button className={tool === 'redaction' ? 'active' : ''} onClick={() => chooseTool('redaction')} title="Redact"><ScanLine /><span>Redact</span></button>
              <button className={tool === 'ink' ? 'active' : ''} onClick={() => chooseTool('ink')} title="Draw"><PenLine /><span>Draw</span></button>
              <button className={tool === 'signature' ? 'active' : ''} onClick={() => chooseTool('signature')} title="Signature"><span className="signature-icon">⌁</span><span>Signature</span></button>
            </div>
            <span className="divider" />
            <div className="search-box">
              <Search />
              <input
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
                onKeyDown={(event) => event.key === 'Enter' && void searchPdf()}
                placeholder="Find in document"
              />
              {searchMatches.length > 0 && (
                <>
                  <span>{searchMatchIndex + 1}/{searchMatches.length}</span>
                  <button onClick={() => cycleSearch(-1)}><ChevronLeft /></button>
                  <button onClick={() => cycleSearch(1)}><ChevronRight /></button>
                </>
              )}
            </div>
            <div className="toolbar-spacer" />
            <button className="soft-btn forge-page-command" onClick={() => mergeInput.current?.click()}><FileInput /> Merge</button>
            <button className="soft-btn forge-page-command" onClick={() => { setExtractRange(String(currentPage + 1)); setExtractOpen(true) }}><Split /> Extract</button>
            <button className={`soft-btn forge-inspector-toggle ${inspectorOpen ? 'active' : ''}`} title="Properties" onClick={() => setInspectorOpen((open) => !open)}><Info /> Properties</button>
            <AdvancedTools
              bytes={bytes}
              name={name}
              pageCount={pageCount}
              currentPage={currentPage}
              rotations={rotations}
              annotations={annotations}
              metadata={metadata}
              onBeforeMutate={pushHistory}
              onApply={applyAdvancedMutation}
              onStatus={setStatus}
            />
          </div>

          <div className="document-stage">
            <div className="stage-top-hint">
              {tool === 'select' && status}
              {tool === 'editText' && (
                nativeBusy
                  ? 'Loading PDF text engine…'
                  : !nativeSelection && nativeNotice
                    ? nativeNotice
                    : nativeSelection
                    ? 'Edit the selected PDF text directly on the page'
                    : 'Click existing text to edit it directly on the page'
              )}
              {tool === 'text' && 'Click anywhere on the page to add new text'}
              {tool === 'note' && 'Click anywhere on the page to add a sticky note'}
              {(tool === 'highlight' || tool === 'rectangle') && 'Drag on the page to place the annotation'}
              {tool === 'redaction' && 'Drag over sensitive content, then apply secure redactions from Tools'}
              {(tool === 'ink' || tool === 'signature') && 'Draw directly on the page'}
            </div>
            <div className={`page-scroll view-${viewMode}`}>
              {viewMode === 'single' && pageCanvas(currentPage)}
              {viewMode === 'continuous' && (
                <div className="continuous-stack">
                  {Array.from({ length: pageCount }, (_, index) => pageCanvas(index, true))}
                </div>
              )}
              {viewMode === 'spread' && (
                <div className="spread-view">
                  {[currentPage, currentPage + 1]
                    .filter((index) => index < pageCount)
                    .map((index) => pageCanvas(index))}
                </div>
              )}
            </div>
            <div className="floating-nav">
              <button onClick={() => setCurrentPage((page) => Math.max(0, page - 1))} disabled={currentPage === 0}><ChevronLeft /></button>
              <span>
                <input
                  value={currentPage + 1}
                  onChange={(event) => setCurrentPage(Math.max(
                    0,
                    Math.min(pageCount - 1, Number(event.target.value) - 1 || 0),
                  ))}
                /> / {pageCount}
              </span>
              <button onClick={() => setCurrentPage((page) => Math.min(pageCount - 1, page + 1))} disabled={currentPage === pageCount - 1}><ChevronRight /></button>
              <span className="divider" />
              <div className="view-mode-group">
                <button title="Single page view" className={viewMode === 'single' ? 'view-active' : ''} onClick={() => setViewMode('single')}>1</button>
                <button title="Continuous view" className={viewMode === 'continuous' ? 'view-active' : ''} onClick={() => setViewMode('continuous')}>↕</button>
                <button title="Two-page view" className={viewMode === 'spread' ? 'view-active' : ''} onClick={() => setViewMode('spread')}>2</button>
                <button title="Fullscreen" onClick={() => void toggleFullscreen()}>⛶</button>
              </div>
              <button title="Fit page" onClick={() => void fitView('page')}><span>Fit</span></button>
              <button title="Fit width" onClick={() => void fitView('width')}><span>W</span></button>
              <button onClick={() => setZoom((value) => Math.max(0.4, value - 0.1))}><ZoomOut /></button>
              <span>{Math.round(zoom * 100)}%</span>
              <button onClick={() => setZoom((value) => Math.min(2.4, value + 0.1))}><ZoomIn /></button>
            </div>
          </div>
        </section>

        <aside className={`right-panel forge-inspector ${inspectorOpen ? 'open' : 'closed'}`}>
          <div className="panel-heading forge-inspector-heading">
            <div>
              <span className="eyebrow">{nativeSelection ? 'PDF TEXT' : selected ? 'SELECTION' : 'TOOLS'}</span>
              <h3>{nativeSelection ? 'Edit existing text' : selected ? selected.type[0].toUpperCase() + selected.type.slice(1) : 'Appearance'}</h3>
            </div>
            <div className="forge-inspector-head-actions">
              {selected && !nativeSelection && (
                <button className="icon-btn small danger" title="Delete selection" onClick={deleteSelected}><Trash2 /></button>
              )}
              <button className="icon-btn small forge-inspector-close" title="Hide properties" aria-label="Hide properties" onClick={() => setInspectorOpen(false)}><X /></button>
            </div>
          </div>

          {nativeSelection ? (
            <div className="native-text-editor">
              <label className="property-field">
                Existing PDF text
                <textarea
                  rows={7}
                  value={nativeDraft}
                  disabled={nativeBusy}
                  onChange={(event) => setNativeDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                      void applyNativeTextEdit()
                    }
                  }}
                />
              </label>
              <div className="native-edit-meta">
                <span>Page {nativeSelection.page + 1}</span>
                {nativeSelection.fontSize && <span>Original size {Math.round(nativeSelection.fontSize * 10) / 10} pt</span>}
              </div>
              <p className="native-edit-note">
                This changes the underlying PDF text object. PDFs do not reflow like Word, so a much longer replacement can overlap nearby content. The original embedded font controls which replacement characters can be written.
              </p>
              {!nativeDraft.length && (
                <p className="native-edit-warning">The draft is empty. Use Delete text object to remove the underlying object completely.</p>
              )}
              <div className="native-edit-actions">
                <button className="soft-btn" disabled={nativeBusy} onClick={() => { setNativeSelection(null); setNativeDraft('') }}>Cancel</button>
                <button
                  className="primary"
                  disabled={nativeBusy || !nativeDraft.length || nativeDraft === nativeSelection.text}
                  onClick={() => void applyNativeTextEdit()}
                >
                  {nativeBusy ? 'Applying…' : 'Apply to PDF'}
                </button>
              </div>
              <button className="soft-btn native-delete-button" disabled={nativeBusy} onClick={() => void deleteNativeText()}>
                <Trash2 /> Delete text object
              </button>
            </div>
          ) : (
            <>
              {selected?.type === 'text' && (
                <label className="property-field">
                  Text
                  <textarea
                    rows={5}
                    value={selected.text || ''}
                    onChange={(event) => setAnnotations((items) => items.map(
                      (annotation) => annotation.id === selected.id
                        ? { ...annotation, text: event.target.value }
                        : annotation,
                    ))}
                  />
                </label>
              )}

              {selected?.type === 'note' && (
                <label className="property-field">
                  Comment
                  <textarea rows={6} value={selected.text || ''} onChange={(event) => setAnnotations((items) => items.map((ann) => ann.id === selected.id ? { ...ann, text: event.target.value } : ann))} placeholder="Write a comment…" />
                </label>
              )}

              {selected?.type === 'redaction' ? (
                <div className="right-help">
                  <strong>Redaction mark</strong>
                  <p>This red box is reversible until export or <b>Tools → Apply marked redactions</b>. Normal export also applies it destructively.</p>
                </div>
              ) : (
                <div className="property-section">
                  <span>Color</span>
                  <div className="color-grid">
                    {COLORS.map((preset) => (
                      <button
                        key={preset}
                        className={(selected?.color || color) === preset ? 'active' : ''}
                        style={{ background: preset }}
                        onClick={() => {
                          if (selected) updateSelected({ color: preset })
                          else setColor(preset)
                        }}
                        aria-label={`Color ${preset}`}
                      />
                    ))}
                    <label className="custom-color">
                      <input
                        type="color"
                        value={selected?.color || color}
                        onChange={(event) => {
                          if (selected) updateSelected({ color: event.target.value })
                          else setColor(event.target.value)
                        }}
                      />
                    </label>
                  </div>
                </div>
              )}

              {(selected?.type === 'text' || (!selected && tool === 'text')) && (
                <label className="property-field">
                  Font size
                  <div className="stepper">
                    <button onClick={() => {
                      if (selected) updateSelected({ fontSize: Math.max(8, (selected.fontSize || 18) - 1) })
                      else setFontSize((value) => Math.max(8, value - 1))
                    }}><Minus /></button>
                    <input
                      type="number"
                      value={selected?.fontSize || fontSize}
                      onChange={(event) => {
                        const value = Number(event.target.value)
                        if (selected) updateSelected({ fontSize: value })
                        else setFontSize(value)
                      }}
                    />
                    <button onClick={() => {
                      if (selected) updateSelected({ fontSize: (selected.fontSize || 18) + 1 })
                      else setFontSize((value) => value + 1)
                    }}><Plus /></button>
                  </div>
                </label>
              )}

              {(
                selected?.type === 'rectangle' ||
                selected?.type === 'ink' ||
                selected?.type === 'signature' ||
                (!selected && ['rectangle', 'ink', 'signature'].includes(tool))
              ) && (
                <label className="property-field">
                  Stroke width
                  <input
                    className="range"
                    type="range"
                    min="1"
                    max="12"
                    step="1"
                    value={selected?.strokeWidth || strokeWidth}
                    onChange={(event) => {
                      const value = Number(event.target.value)
                      if (selected) updateSelected({ strokeWidth: value })
                      else setStrokeWidth(value)
                    }}
                  />
                  <strong>{selected?.strokeWidth || strokeWidth}px</strong>
                </label>
              )}

              {selected?.type === 'signature' && (
                <div className="signature-preset-panel">
                  <strong>Reusable signature</strong>
                  <button className="soft-btn" onClick={() => saveReusableSignature(selected)}>Save this signature</button>
                </div>
              )}
              {!selected && tool === 'signature' && signaturePresets.length > 0 && (
                <div className="signature-preset-panel">
                  <strong>Saved signatures</strong>
                  <div className="signature-preset-list">
                    {signaturePresets.map((preset) => (
                      <div key={preset.id}>
                        <button onClick={() => insertSignaturePreset(preset)}>{preset.name}</button>
                        <button className="preset-delete" title="Delete saved signature" onClick={() => removeSignaturePreset(preset.id)}>×</button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {!selected && tool === 'note' && (
                <div className="right-help"><strong>Sticky note</strong><p>Click a location on the page. Notes stay local while editing and export as standard PDF comment annotations.</p></div>
              )}

              {!selected && tool === 'editText' && (
                <div className="right-help native-edit-help">
                  <strong>Edit existing PDF text</strong>
                  <p>Click text already printed on the page. PDF Forge selects the underlying PDF text object and opens its real contents here.</p>
                  <p>Scanned/image text can be searched and copied with OCR, but it is not a native text object.</p>
                </div>
              )}
              {!selected && tool === 'redaction' && (
                <div className="right-help">
                  <strong>Secure redaction</strong>
                  <p>Drag over sensitive areas. Redaction is applied destructively during normal export or from Document tools.</p>
                </div>
              )}
              {!selected && tool !== 'editText' && tool !== 'redaction' && (
                <div className="right-help">
                  <strong>Editing tips</strong>
                  <p>Selected annotations can be dragged. Box annotations expose a resize handle.</p>
                  <p><kbd>Ctrl</kbd> + <kbd>S</kbd> exports. <kbd>Ctrl</kbd> + <kbd>Z</kbd> undoes. Arrow keys move between pages.</p>
                </div>
              )}
            </>
          )}

          <div className="quick-actions">
            <span>Page {currentPage + 1}{selectedPageList.length ? ` · ${selectedPageList.length} selected` : ''}</span>
            <div>
              <button onClick={() => void movePage(currentPage, currentPage - 1)} disabled={currentPage === 0}><ArrowUp /></button>
              <button onClick={() => void movePage(currentPage, currentPage + 1)} disabled={currentPage === pageCount - 1}><ArrowDown /></button>
            </div>
          </div>
        </aside>
      </section>

      {extractOpen && (
        <div className="modal-backdrop" onMouseDown={() => setExtractOpen(false)}>
          <div className="modal" onMouseDown={(event) => event.stopPropagation()}>
            <div className="modal-icon"><FileOutput /></div>
            <h2>Extract pages</h2>
            <p>Create a new PDF containing only the pages you choose. Use ranges like <strong>1-3, 5, 8-10</strong>.</p>
            <label>
              Page range
              <input
                autoFocus
                value={extractRange}
                onChange={(event) => setExtractRange(event.target.value)}
                onKeyDown={(event) => event.key === 'Enter' && void runExtract()}
              />
            </label>
            <div className="modal-actions">
              <button className="soft-btn" onClick={() => setExtractOpen(false)}>Cancel</button>
              <button className="primary" onClick={() => void runExtract()}><Split /> Extract PDF</button>
            </div>
          </div>
        </div>
      )}

      <input
        ref={fileInput}
        hidden
        type="file"
        accept="application/pdf,image/png,image/jpeg"
        multiple
        onChange={(event) => event.target.files && void importFiles(event.target.files)}
      />
      <input
        ref={mergeInput}
        hidden
        type="file"
        accept="application/pdf,image/png,image/jpeg"
        multiple
        onChange={(event) => void mergeFiles(event.target.files)}
      />
    </main>
    {textPromptDialog}
    </>
  )
}
