import { useEffect, useState, type FormEvent } from 'react'
import { useAuth } from '../../auth/AuthProvider'
import { errorMessage, supabase } from '../../lib/supabase'

const FIELDS = [
  { name: 'gsm', label: 'GSM', placeholder: 'e.g. 80' },
  { name: 'thickness', label: 'Thickness', placeholder: 'e.g. 50 micron' },
  { name: 'special_traits', label: 'Special traits', placeholder: 'e.g. removable, heat resistant', lines: 2 },
  { name: 'agent', label: 'Agent', placeholder: 'Whose agent orders this item' },
  { name: 'customer', label: 'Customer', placeholder: 'Who buys this item', lines: 2 },
  { name: 'remarks', label: 'Remarks', placeholder: 'Anything else', lines: 4 },
] as const

type Values = Record<(typeof FIELDS)[number]['name'], string>

/** Notes about the item itself, beside its history. Everyone can read them; ADMIN edits. */
export function ItemDetails({ itemId, onDirtyChange }: { itemId: string; onDirtyChange: (dirty: boolean) => void }) {
  const { isAdmin } = useAuth()
  const [saved, setSaved] = useState<Values | null>(null)
  const [form, setForm] = useState<Values | null>(null)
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
    if (!form || !dirty) return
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
    setMessage({ kind: 'ok', text: 'Details saved.' })
  }

  return (
    <form onSubmit={save} className="space-y-3">
      <h3 className="font-semibold text-slate-700">Details</h3>
      {!form && !message && <p className="text-sm text-slate-400">Loading…</p>}
      {form &&
        FIELDS.map((f) => {
          if (!isAdmin) {
            return (
              <div key={f.name}>
                <div className="label">{f.label}</div>
                <div className="whitespace-pre-wrap text-sm text-slate-800">{form[f.name] || '—'}</div>
              </div>
            )
          }
          const props = {
            className: 'input',
            value: form[f.name],
            placeholder: f.placeholder,
            disabled: busy,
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
      {isAdmin && form && (
        <button className="btn-primary" disabled={busy || !dirty}>
          {busy ? 'Saving…' : 'Save details'}
        </button>
      )}
      {message && <p className={`text-sm ${message.kind === 'ok' ? 'text-green-700' : 'text-red-600'}`}>{message.text}</p>}
    </form>
  )
}
