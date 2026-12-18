import { useState, type FormEvent } from 'react'

export interface ReceiptEdit {
  entry_date: string
  quantity: string
  mrr_no: string
  supplier: string
  description: string
  width: string
  width_unit: string
  length: string
  length_unit: string
  remarks: string
  reason: string
}

const FIELDS = ['entry_date', 'quantity', 'mrr_no', 'supplier', 'description', 'width', 'width_unit', 'length', 'length_unit', 'remarks'] as const

/** Form values from a Received row ('' for missing). */
export function toReceiptValues(r: Record<string, unknown>): Omit<ReceiptEdit, 'reason'> {
  return Object.fromEntries(FIELDS.map((f) => [f, r[f] == null ? '' : String(r[f])])) as Omit<ReceiptEdit, 'reason'>
}

const num = (s: string) => (s.trim() === '' ? null : Number(s))
const text = (s: string) => s.trim() || null

/** Arguments for edit_receipt. */
export function editReceiptParams(id: string, v: ReceiptEdit) {
  return {
    p_id: id,
    p_entry_date: v.entry_date,
    p_quantity: Number(v.quantity),
    p_reason: v.reason.trim(),
    p_mrr_no: text(v.mrr_no),
    p_supplier: text(v.supplier),
    p_remarks: text(v.remarks),
    p_description: text(v.description),
    p_width: num(v.width),
    p_width_unit: text(v.width_unit),
    p_length: num(v.length),
    p_length_unit: text(v.length_unit),
  }
}

interface Props {
  /** e.g. "SPWBK · 2026-12-11" */
  title: string
  initial: Omit<ReceiptEdit, 'reason'>
  /** Saves; returns an error message, or null when saved. */
  onSave: (values: ReceiptEdit) => Promise<string | null>
  onClose: () => void
}

/** Edit a Received entry's details. The item stays the same (void and re-enter to change it). */
export function EditReceiptDialog({ title, initial, onSave, onClose }: Props) {
  const [v, setV] = useState<ReceiptEdit>({ ...initial, reason: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const set = (name: keyof ReceiptEdit) => (e: { target: { value: string } }) => setV((cur) => ({ ...cur, [name]: e.target.value }))

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!(Number(v.quantity) > 0)) return setError('Quantity must be greater than 0.')
    if (!v.entry_date) return setError('Date is required.')
    for (const [value, label] of [[v.width, 'Width'], [v.length, 'Length']]) {
      if (value.trim() && !(Number(value) > 0)) return setError(`${label} must be a number greater than 0, or blank.`)
    }
    if (!v.reason.trim()) return setError('Enter the reason for the change.')
    setBusy(true)
    setError(null)
    const err = await onSave(v)
    setBusy(false)
    if (err) setError(err)
    else onClose()
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onMouseDown={onClose}>
      <form className="card w-full max-w-2xl p-5 space-y-4" onSubmit={submit} onMouseDown={(e) => e.stopPropagation()}>
        <h2 className="font-semibold text-slate-700">Edit received — {title}</h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <label>
            <span className="label">Date</span>
            <input className="input" type="date" value={v.entry_date} onChange={set('entry_date')} />
          </label>
          <label>
            <span className="label">Quantity</span>
            <input className="input" type="number" step="any" min="0" value={v.quantity} onChange={set('quantity')} autoFocus />
          </label>
          <label>
            <span className="label">MRR No.</span>
            <input className="input" value={v.mrr_no} onChange={set('mrr_no')} />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label>
              <span className="label">Width</span>
              <input className="input" type="number" step="any" min="0" value={v.width} onChange={set('width')} />
            </label>
            <label>
              <span className="label">W-UM</span>
              <input className="input" value={v.width_unit} onChange={set('width_unit')} />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <label>
              <span className="label">Length</span>
              <input className="input" type="number" step="any" min="0" value={v.length} onChange={set('length')} />
            </label>
            <label>
              <span className="label">L-UM</span>
              <input className="input" value={v.length_unit} onChange={set('length_unit')} />
            </label>
          </div>
          <label>
            <span className="label">Supplier</span>
            <input className="input" value={v.supplier} onChange={set('supplier')} />
          </label>
          <label className="sm:col-span-3">
            <span className="label">Description</span>
            <input className="input" value={v.description} onChange={set('description')} />
          </label>
          <label className="sm:col-span-3">
            <span className="label">Remarks</span>
            <input className="input" value={v.remarks} onChange={set('remarks')} />
          </label>
          <label className="sm:col-span-3">
            <span className="label">Reason for the change (required)</span>
            <input className="input" value={v.reason} onChange={set('reason')} />
          </label>
        </div>
        <p className="text-xs text-slate-500">
          Changing the quantity changes stock by the difference. The item stays the same — to change it, void this entry and enter it again.
        </p>
        {error && <p className="text-sm text-red-600">{error}</p>}
        <div className="flex gap-2">
          <button className="btn-primary" disabled={busy}>
            {busy ? 'Saving…' : 'Save changes'}
          </button>
          <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  )
}
