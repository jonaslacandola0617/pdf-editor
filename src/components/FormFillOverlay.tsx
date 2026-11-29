import { useEffect, useState } from 'react'
import type { FormFieldState } from '../types'
import type { PageFormWidget } from './FormWidgetOverlay'
import { transformGeometry } from './FormWidgetOverlay'
import '../form-fill-overlay.css'

type Props = {
  widgets: PageFormWidget[]
  fields: FormFieldState[]
  rotation: number
  /** Rendered page height in CSS pixels, used to size the typed text like the field. */
  pageHeight: number
  onChange: (field: FormFieldState, value: string | string[] | boolean) => void
}

function TextWidget({ field, fontPx, onChange }: { field: FormFieldState; fontPx: number; onChange: Props['onChange'] }) {
  const committed = String(field.value ?? '')
  const [draft, setDraft] = useState(committed)
  useEffect(() => setDraft(committed), [committed])
  const commit = () => { if (draft !== committed) onChange(field, draft) }
  return <input
    className="form-fill-input"
    type="text"
    value={draft}
    spellCheck={false}
    aria-label={field.name}
    style={{ fontSize: fontPx }}
    onChange={(event) => setDraft(event.target.value)}
    onBlur={commit}
    onKeyDown={(event) => {
      if (event.key === 'Enter') { event.preventDefault(); commit(); (event.target as HTMLInputElement).blur() }
      if (event.key === 'Escape') { setDraft(committed); (event.target as HTMLInputElement).blur() }
      event.stopPropagation()
    }}
  />
}

/**
 * Fill AcroForm fields directly on the page, the way Acrobat's Fill & Sign does: click a
 * field and type, tick a checkbox, pick from a dropdown. Values are written through the same
 * path as the Forms panel, so both stay in sync and the export keeps real form fields.
 */
export function FormFillOverlay({ widgets, fields, rotation, pageHeight, onChange }: Props) {
  const byName = new Map(fields.map((field) => [field.name, field]))
  return <div className="form-fill-layer">
    {widgets.map((widget) => {
      const field = byName.get(widget.fieldName)
      if (!field || field.readOnly) return null
      const geometry = transformGeometry(widget.geometry, rotation)
      const fontPx = Math.max(8, Math.min(18, (geometry.height / 100) * pageHeight * 0.62))
      const style = { left: `${geometry.x}%`, top: `${geometry.y}%`, width: `${geometry.width}%`, height: `${geometry.height}%` }
      const key = `${widget.fieldName}:${widget.widgetIndex}`
      if (field.type === 'checkbox') {
        return <button
          key={key}
          type="button"
          role="checkbox"
          aria-checked={Boolean(field.value)}
          aria-label={field.name}
          className={`form-fill-widget form-fill-check ${field.value ? 'checked' : ''}`}
          style={style}
          onClick={() => onChange(field, !field.value)}
        />
      }
      if (field.type === 'dropdown' && field.options?.length && !field.multiple) {
        return <select
          key={key}
          className="form-fill-widget form-fill-select"
          aria-label={field.name}
          style={{ ...style, fontSize: fontPx }}
          value={String(field.value ?? '')}
          onChange={(event) => onChange(field, event.target.value)}
        >
          <option value="">—</option>
          {field.options.map((option) => <option key={option} value={option}>{option}</option>)}
        </select>
      }
      if (field.type === 'text') {
        return <div key={key} className="form-fill-widget" style={style}><TextWidget field={field} fontPx={fontPx} onChange={onChange} /></div>
      }
      return null
    })}
  </div>
}
