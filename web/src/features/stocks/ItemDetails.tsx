import { useEffect, useState, type FormEvent } from 'react'
import { useAuth } from '../../auth/AuthProvider'
import { errorMessage, supabase } from '../../lib/supabase'

const FIELDS = [
  { name: 'gsm', label: 'GSM', placeholder: 'e.g. 80' },
  { name: 'thickness', label: 'Thickness', placeholder: 'e.g. 50 micron' },
  { name: 'special_traits', label: 'Special traits', placeholder: 'e.g. removable, heat resistant', lines: 2 },
  { name: 'supplier', label: 'Supplier', placeholder: 'Who we buy this item from' },
  { name: 'agent', label: 'Agent', placeholder: 'Whose agent orders this item' },
  { name: 'customer', label: 'Customer', placeholder: 'Who buys this item', lines: 2 },
  { name: 'remarks', label: 'Remarks', placeholder: 'Anything else', lines: 4 },
] as const

type Values = Record<(typeof FIELDS)[number]['name'], string>

/**
 * Notes about the item itself, beside its history. Shows what's filled in; for ADMIN a button
 * opens the boxes to fill up, and saving closes them again.
 */
export function ItemDetails({ itemId, onDirtyChange }: { itemId: string; onDirtyChange: (dirty: boolean) => void }) {
  const { isAdmin } = useAuth()
  const [saved, setSaved] = useState<Values | null>(null)
  const [form, setForm] = useState<Values | null>(null)
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  useEffect(() => {
    let cancelled = false
    supabase
      .from('items')
      .select('*')
      .eq('id', itemId)
      .single()
      .then(({ data, error }) => {
        if (cancelled) return
        if (error) return setMessage({ kind: 'error', text: errorMessage(error) })
        if (!('gsm' in data)) return setMessage({ kind: 'error', text: 'Details need a database update first: run migration 0040_item_details.sql.' })
        const values = Object.fromEntries(FIELDS.map((f) => [f.name, data[f.name] ?? ''])) as Values
        setSaved(values)
        setForm(values)
      })
    return () => {
      cancelled = true
    }
  }, [itemId])

  // Only what was changed is saved, so an edit made elsewhere to another field is kept.
  const changed = saved && form ? FIELDS.filter((f) => form[f.name].trim() !== saved[f.name].trim()) : []
  const dirty = changed.length > 0
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])

  async function save(e: FormEvent) {
    e.preventDefault()
    if (!form) return
    if (!dirty) return setEditing(false)
    setBusy(true)
    setMessage(null)
    const values = Object.fromEntries(changed.map((f) => [f.name, form[f.name].trim() || null]))
    const { error } = await supabase
      .from('items')
      .update({ ...values, updated_at: new Date().toISOString() })
      .eq('id', itemId)
      .select('id')
      .single()
    setBusy(false)
    if (error) return setMessage({ kind: 'error', text: errorMessage(error) })
    setSaved(form)
    setEditing(false)
    setMessage({ kind: 'ok', text: 'Details saved.' })
  }

  const note = message && <p className={`text-sm ${message.kind === 'ok' ? 'text-green-700' : 'text-red-600'}`}>{message.text}</p>

  if (!editing || !form) {
    const filled = saved ? FIELDS.filter((f) => saved[f.name].trim()) : []
    return (
      <div className="space-y-3">
        <h3 className="font-semibold text-slate-700">Details</h3>
        {!saved && !message && <p className="text-sm text-slate-400">Loading…</p>}
        {saved && filled.length === 0 && <p className="text-sm text-slate-400">No details yet.</p>}
        {saved &&
          filled.map((f) => (
            <div key={f.name}>
              <div className="label">{f.label}</div>
              <div className="whitespace-pre-wrap break-words text-sm text-slate-800">{saved[f.name]}</div>
            </div>
          ))}
        {isAdmin && saved && (
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setMessage(null)
              setEditing(true)
            }}
          >
            {filled.length ? 'Edit details' : 'Add details'}
          </button>
        )}
        {note}
      </div>
    )
  }

  return (
    <form onSubmit={save} className="space-y-3">
      <h3 className="font-semibold text-slate-700">Details</h3>
      {FIELDS.map((f, i) => {
        const props = {
          className: 'input',
          value: form[f.name],
          placeholder: f.placeholder,
          disabled: busy,
          autoFocus: i === 0,
          onChange: (e: { target: { value: string } }) => {
            setForm({ ...form, [f.name]: e.target.value })
            setMessage(null)
          },
        }
        return (
          <label key={f.name} className="block">
            <span className="label">{f.label}</span>
            {'lines' in f ? <textarea rows={f.lines} {...props} /> : <input {...props} />}
          </label>
        )
      })}
      <div className="flex gap-3">
        <button className="btn-primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save details'}
        </button>
        <button
          type="button"
          className="btn-secondary"
          disabled={busy}
          onClick={() => {
            setForm(saved)
            setMessage(null)
            setEditing(false)
          }}
        >
          Cancel
        </button>
      </div>
      {note}
    </form>
  )
}
