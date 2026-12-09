import { useState, type FormEvent } from 'react'

export interface WithdrawalEdit {
  entry_date: string
  quantity: string
  withdrawal_no: string
  customer: string
  remarks: string
  width: string
  width_unit: string
  length: string
  length_unit: string
  reason: string
}

interface Props {
  /** e.g. "TM-BLACK-24 · Roll 12" */
  title: string
  initial: Omit<WithdrawalEdit, 'reason'>
  /** Roll / PC withdrawals also carry a width and length. */
  showSize?: boolean
  quantityLabel?: string
  /** Saves; returns an error message, or null when saved. */
  onSave: (values: WithdrawalEdit) => Promise<string | null>
  onClose: () => void
}

/** Edit a withdrawal's details. The item / roll stays the same (void and re-enter to change it). */
export function EditWithdrawalDialog({ title, initial, showSize, quantityLabel = 'Quantity', onSave, onClose }: Props) {
  const [v, setV] = useState<WithdrawalEdit>({ ...initial, reason: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const set = (name: keyof WithdrawalEdit) => (e: { target: { value: string } }) => setV((cur) => ({ ...cur, [name]: e.target.value }))

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!(Number(v.quantity) > 0)) return setError(`${quantityLabel} must be greater than 0.`)
    if (!v.entry_date) return setError('Date is required.')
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
        <h2 className="font-semibold text-slate-700">Edit withdrawal — {title}</h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <label>
            <span className="label">Date</span>
            <input className="input" type="date" value={v.entry_date} onChange={set('entry_date')} />
          </label>
          <label>
            <span className="label">{quantityLabel}</span>
            <input className="input" type="number" step="any" min="0" value={v.quantity} onChange={set('quantity')} autoFocus />
          </label>
          <label>
            <span className="label">Withdrawal No.</span>
            <input className="input" value={v.withdrawal_no} onChange={set('withdrawal_no')} />
          </label>
          {showSize && (
            <>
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
            </>
          )}
          <label className={showSize ? '' : 'sm:col-span-1'}>
            <span className="label">Customer</span>
            <input className="input" value={v.customer} onChange={set('customer')} />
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
        <p className="text-xs text-slate-500">The item stays the same — to change it, void this withdrawal and enter it again.</p>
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

const num = (s: string) => (s.trim() === '' ? null : Number(s))
const text = (s: string) => s.trim() || null

/** Arguments for edit_withdrawal (Roll / PC). */
export function editWithdrawalParams(id: string, v: WithdrawalEdit) {
  return {
    p_id: id,
    p_entry_date: v.entry_date,
    p_quantity: Number(v.quantity),
    p_reason: v.reason.trim(),
    p_withdrawal_no: text(v.withdrawal_no),
    p_customer: text(v.customer),
    p_remarks: text(v.remarks),
    p_width: num(v.width),
    p_width_unit: text(v.width_unit),
    p_length: num(v.length),
    p_length_unit: text(v.length_unit),
  }
}

/** Arguments for edit_roll_withdrawal (Yards / Partial). */
export function editRollWithdrawalParams(kind: 'yards' | 'partial', id: string, v: WithdrawalEdit) {
  return {
    p_kind: kind,
    p_id: id,
    p_entry_date: v.entry_date,
    p_quantity: Number(v.quantity),
    p_reason: v.reason.trim(),
    p_withdrawal_no: text(v.withdrawal_no),
    p_customer: text(v.customer),
    p_remarks: text(v.remarks),
  }
}

/** Form values from a row ('' for missing). */
export function toEditValues(r: Record<string, unknown>, quantity: number): Omit<WithdrawalEdit, 'reason'> {
  const s = (x: unknown) => (x == null ? '' : String(x))
  return {
    entry_date: s(r.entry_date ?? r.transaction_date),
    quantity: String(quantity),
    withdrawal_no: s(r.withdrawal_no),
    customer: s(r.customer),
    remarks: s(r.remarks),
    width: s(r.width),
    width_unit: s(r.width_unit),
    length: s(r.length),
    length_unit: s(r.length_unit),
  }
}
