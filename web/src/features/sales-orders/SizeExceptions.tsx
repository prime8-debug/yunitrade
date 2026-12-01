import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { errorMessage, supabase } from '../../lib/supabase'
import { useSalesOrdersState } from '../../lib/useSalesOrders'
import { LOOKUP_URL_KEY, SIZE_EXCEPTIONS_KEY } from '../../../../supabase/functions/_shared/autoWithdrawals.ts'
import { matchOrder, parseSizeExceptions, toLookup, type LookupRow } from './salesWithdrawals'

const norm = (s: string) => s.trim().toUpperCase().replace(/\s+/g, ' ')

/** The two size problems a tag lets through. */
const isSizeProblem = (note: string) => note.startsWith('No width and length') || /^Size .* isn't on the lookup$/.test(note)

interface Blocked {
  itemId: string
  description: string
  orders: number
  latest: string
  reasons: Set<string>
}

/**
 * ADMIN-only list of sheet Item IDs that are withdrawn even when the sales order has no width and
 * length, or a size that isn't on the lookup. Used by Apply Withdrawals and the automatic job.
 */
export function SizeExceptions() {
  const { orders, loading: sheetLoading } = useSalesOrdersState()
  const [lookup, setLookup] = useState<LookupRow[]>([])
  const [tagged, setTagged] = useState<Set<string> | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    ;(async () => {
      try {
        const { data, error } = await supabase.from('app_settings').select('key, value').in('key', [LOOKUP_URL_KEY, SIZE_EXCEPTIONS_KEY])
        if (error) throw new Error(errorMessage(error))
        setTagged(parseSizeExceptions(data?.find((s) => s.key === SIZE_EXCEPTIONS_KEY)?.value))
        const url = data?.find((s) => s.key === LOOKUP_URL_KEY)?.value
        if (!url) throw new Error('Set the lookup link in Apply Withdrawals first.')
        const res = await fetch(url, { cache: 'no-store' })
        if (!res.ok) throw new Error(`Google Sheets returned ${res.status} — is the lookup tab still published to the web?`)
        setLookup(toLookup(await res.text()))
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      }
    })()
  }, [])

  const lookupById = useMemo(() => {
    const map = new Map<string, LookupRow[]>()
    for (const l of lookup) map.set(norm(l.itemId), [...(map.get(norm(l.itemId)) ?? []), l])
    return map
  }, [lookup])

  // Item IDs whose sales orders are held only because of their size, newest first.
  const blocked = useMemo(() => {
    const byId = new Map<string, Blocked>()
    for (const o of orders) {
      const id = norm(o.itemId)
      if (tagged?.has(id)) continue
      const match = matchOrder(o, lookupById.get(id) ?? [])
      if (!match || match.kind !== 'manual' || !isSizeProblem(match.note)) continue
      const b = byId.get(id) ?? { itemId: id, description: o.itemDescription, orders: 0, latest: '', reasons: new Set<string>() }
      b.orders++
      if (o.date > b.latest) b.latest = o.date
      b.reasons.add(match.note.startsWith('No width') ? 'No width and length' : 'Size not on the lookup')
      byId.set(id, b)
    }
    return [...byId.values()].sort((a, b) => b.latest.localeCompare(a.latest) || a.itemId.localeCompare(b.itemId))
  }, [orders, lookupById, tagged])

  async function save(next: Set<string>, note: string) {
    setSaving(true)
    setMessage(null)
    const value = JSON.stringify([...next].sort())
    const { error } = await supabase.from('app_settings').upsert({ key: SIZE_EXCEPTIONS_KEY, value, updated_at: new Date().toISOString() })
    setSaving(false)
    if (error) return setError(errorMessage(error))
    setError(null)
    setTagged(next)
    setMessage(note)
  }

  const tag = (itemId: string) => save(new Set([...(tagged ?? []), norm(itemId)]), `Tagged ${norm(itemId)}`)
  const untag = (itemId: string) => {
    if (!window.confirm(`Remove ${itemId}? Its orders with no size, or a size not on the lookup, will be held again.`)) return
    const next = new Set(tagged)
    next.delete(itemId)
    save(next, `Removed ${itemId}`)
  }

  function addDraft(e: FormEvent) {
    e.preventDefault()
    const id = norm(draft)
    if (!id) return
    if (tagged?.has(id)) return setError(`${id} is already tagged.`)
    if (!lookupById.has(id)) return setError(`${id} isn't an Item ID on the lookup tab.`)
    setDraft('')
    tag(id)
  }

  if (tagged === null && !error) return <p className="text-slate-500">Loading…</p>

  const describe = (id: string) => {
    const rows = lookupById.get(id) ?? []
    return { description: rows[0]?.description ?? '', codes: [...new Set(rows.map((r) => r.itemCode).filter(Boolean))] }
  }
  const taggedList = [...(tagged ?? [])].sort()

  return (
    <div className="space-y-6">
      <p className="text-sm text-slate-600 max-w-4xl">
        Tag a sheet <b>Item ID</b> to withdraw its sales orders even when they have <b>no width and length</b>, or a <b>size that isn't on the
        lookup</b>. The item is matched by its description, otherwise by its item code on the lookup — if it has more than one, you choose the
        item in Apply Withdrawals (the automatic job leaves those for you). Applies to every order of that Item ID.
      </p>

      {error && <p className="text-sm text-red-600">{error}</p>}
      {message && <p className="text-sm text-green-700">{message}</p>}

      <section>
        <div className="flex flex-wrap items-center gap-3 mb-2">
          <h2 className="font-semibold text-slate-700">Tagged items ({taggedList.length})</h2>
          <form onSubmit={addDraft} className="flex items-center gap-2 ml-auto">
            <input
              className="input w-56 font-mono uppercase"
              placeholder="Add an Item ID…"
              list="size-exception-ids"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <datalist id="size-exception-ids">
              {[...lookupById.keys()].filter((id) => !tagged?.has(id)).sort().map((id) => (
                <option key={id} value={id}>
                  {lookupById.get(id)?.[0]?.description}
                </option>
              ))}
            </datalist>
            <button className="btn-primary" disabled={saving || !draft.trim()}>
              Tag
            </button>
          </form>
        </div>
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Item ID</th>
                <th>Description</th>
                <th>Withdraw From</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {taggedList.map((id) => {
                const { description, codes } = describe(id)
                return (
                  <tr key={id}>
                    <td className="font-mono font-semibold whitespace-nowrap">{id}</td>
                    <td>{description || <span className="text-amber-700">Not on the lookup tab</span>}</td>
                    <td className="font-mono text-xs">
                      {codes.join(' / ')}
                      {codes.length > 1 && <span className="ml-2 font-sans text-amber-700">choose in Apply Withdrawals</span>}
                    </td>
                    <td className="text-right">
                      <button className="text-sm text-red-600 hover:underline" onClick={() => untag(id)} disabled={saving}>
                        Remove
                      </button>
                    </td>
                  </tr>
                )
              })}
              {taggedList.length === 0 && (
                <tr>
                  <td colSpan={4} className="text-center text-slate-400 py-6">
                    No items tagged yet. Tag one below, or type its Item ID above.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2 className="font-semibold text-slate-700 mb-2">Held because of their size ({blocked.length})</h2>
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Item ID</th>
                <th>Description</th>
                <th>Reason</th>
                <th className="text-right">Orders</th>
                <th>Latest</th>
                <th>Would withdraw from</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {blocked.map((b) => {
                const { codes } = describe(b.itemId)
                return (
                  <tr key={b.itemId}>
                    <td className="font-mono font-semibold whitespace-nowrap">{b.itemId}</td>
                    <td>{b.description}</td>
                    <td className="text-sm text-red-600">{[...b.reasons].join(' · ')}</td>
                    <td className="text-right">{b.orders}</td>
                    <td className="whitespace-nowrap">{b.latest}</td>
                    <td className="font-mono text-xs">{codes.join(' / ')}</td>
                    <td className="text-right">
                      <button className="btn-secondary" onClick={() => tag(b.itemId)} disabled={saving}>
                        Tag
                      </button>
                    </td>
                  </tr>
                )
              })}
              {blocked.length === 0 && (
                <tr>
                  <td colSpan={7} className="text-center text-slate-400 py-6">
                    {sheetLoading || lookup.length === 0 ? 'Loading…' : 'No sales orders are held because of their size.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
