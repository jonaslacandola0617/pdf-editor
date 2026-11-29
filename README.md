# PDF Forge

PDF Forge is a local-first browser PDF editor and document workspace. The application is built with React, TypeScript, Vite, PDF.js, PDFium, pdf-lib, QPDF/WASM, and Tesseract.js.

Production: https://pdfforge.jonasl.online/

## Current capabilities

- Local document library backed by IndexedDB
- PDF viewing with thumbnails, zoom, continuous/single/spread modes, navigation, and search
- Native PDF text inspection and editing where the document structure permits it
- Text, highlights, shapes, drawing, comments, signatures, and redaction workflows
- Reorder, rotate, duplicate, insert, delete, merge, split, and extract pages
- Fill and manage AcroForm fields and advanced form widgets
- Inspect and edit native comments, links, bookmarks, shapes, markups, attachments, and page content
- Compress/optimize PDFs and raster-compress scan-heavy documents
- Add Bates numbering, bookmarks, web links, metadata, and document-view settings
- Password protection/decryption and privacy cleanup tools
- OCR fallback for scanned/image-only pages and searchable-PDF generation
- Export PDFs and selected pages/images
- Undo/redo and automatic local document persistence
- Fill AcroForm fields directly on the page (text, checkboxes, dropdowns)
- Precise secure redaction: only covered text/images are removed, the rest of the page stays real text (scanned pages are burned in as pixels)

## Design

Colours and type come from one token file, `src/theme.css` (dark by default, light via the appearance toggle). Older layer files still exist but have been pruned of dead rules and fully overridden declarations; new styling should use the `--ui-*` tokens (and `workbench-layout.css`) rather than adding another override layer.

## Workbench UX

The loaded-document Workbench is intentionally canvas-first, laid out like Acrobat: an icon rail + panel on the left, the document in the middle, and a persistent, searchable **Tools pane** on the right (collapsible to an icon rail; the choice is remembered). Tools-pane entries drive the real tools and Document tools, never a second copy. A labeled Navigator contains document-level areas such as Pages, Comments, Forms, Library, Info, and Bookmarks. Properties stay collapsed until they are relevant, while Edit, Review, Sign, and Pages modes progressively disclose task-specific tools.

## Development

Requirements: Node.js 20.19 or newer.

```bash
npm install
npm run dev
```

The development server binds to `127.0.0.1` by default instead of all network interfaces.

Production build:

```bash
npm run build
```

Unit tests:

```bash
npm run test:unit
```

Full browser verification:

```bash
npm run test:browser
```

Everything:

```bash
npm run test:all
```

## Privacy and security model

PDF document bytes are processed in the browser and the local library is stored in IndexedDB. PDF Forge does not expose a document-processing API or upload PDFs to an application backend.

PDF-authored web links are restricted to `http`, `https`, and `mailto` schemes. Production also applies a Content Security Policy, anti-framing, MIME-sniffing protection, a restrictive Permissions Policy, and a strict referrer policy.

OCR is performed in-browser with Tesseract.js. The OCR worker, WASM core and English language data, and the interface font (Inter), are self-hosted and served from the same origin, so the app makes no third-party requests and works offline once loaded. `npm run prepare:assets` copies the OCR assets into `public/ocr` (git-ignored).

## Behaviour worth knowing

- **Editing text in an embedded font subset.** If you type a character the PDF's font does not contain, the line is rebuilt in the closest built-in font (Times, Helvetica or Courier) and the status message says so, instead of silently dropping letters.
- **Page operations use QPDF** so AcroForm fields, bookmarks, metadata and page labels survive reorder/delete/duplicate/extract, and deleted pages' content is not left in the file. The Left/Right/Duplicate/Delete buttons act on ticked pages when any are ticked, otherwise on the current page.
- **Placement tools** (watermark, header/footer, page and Bates numbers, links, new form fields, inserted images) position relative to the visible page, honouring `/Rotate` and the crop box.

## Quality gates

The repository includes unit tests, a Playwright browser QA suite, and a responsive visual UX audit. Changes to the editor should keep all three gates green before being merged into `main`.
