import { useCallback, useEffect, useMemo, useState } from 'react'
import { FilterInput, filterOptions, sameCode } from './FilterInput'
import { errorMessage, supabase } from '../lib/supabase'
import { useRealtime } from '../lib/useRealtime'
import { formatQty, formatSize, type StockRow } from '../lib/types'
import { useKeptState } from '../lib/useKeptState'

interface Props {
  /** Let the Beginning column be typed into directly (see BeginningCell below). */
  editableBeginning?: boolean
}

/**
 * Read-only, filterable list of all active items — same columns as the Items
 * admin page, minus the edit/delete actions, plus current stock. Any
 * signed-in user can see this (not admin-only): it's a reference list, not a
 * place to change item master data.
 */
export function ItemsCatalog({ editableBeginning }: Props) {
  const [items, setItems] = useState<StockRow[]>([])
  const [query, setQuery] = useKeptState(`catalog.${editableBeginning ? 'beginning' : 'view'}.query`, '')
  const [picked, setPicked] = useKeptState<string | null>(`catalog.${editableBeginning ? 'beginning' : 'view'}.picked`, null)
  // Beginning is counted as of this date (app setting), whatever day it is typed in.
  const [countDate, setCountDate] = useState('')
  const [countDateError, setCountDateError] = useState<string | null>(null)
  useEffect(() => {
    if (!editableBeginning) return
    supabase
      .from('app_settings')
      .select('value')
      .eq('key', COUNT_DATE_KEY)
      .maybeSingle()
      .then(({ data }) => setCountDate(data?.value ?? ''))
  }, [editableBeginning])
  async function saveCountDate(value: string) {
    setCountDate(value)
    setCountDateError(null)
    if (!value) return
    const { error } = await supabase.from('app_settings').upsert({ key: COUNT_DATE_KEY, value, updated_at: new Date().toISOString() })
    if (error) setCountDateError(errorMessage(error))
  }

  // Beginning tab: each item's Remarks (items.remarks, the same field as in Items), editable in the table.
  const [remarks, setRemarks] = useState<Map<string, string>>(new Map())
  const load = useCallback(async () => {
    const { data } = await supabase.from('current_stock').select('*').eq('active', true).order('item_code')
    setItems((data as StockRow[]) ?? [])
    if (editableBeginning) {
      const { data: rows } = await supabase.from('items').select('id, remarks')
      setRemarks(new Map((rows ?? []).map((i: { id: string; remarks: string | null }) => [i.id, i.remarks ?? ''])))
    }
  }, [editableBeginning])
  useEffect(() => {
    load()
  }, [load])
  useRealtime(['items', 'inventory_transactions'], load)

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (picked) return items.filter((i) => sameCode(i.item_code, picked))
    return q ? items.filter((i) => i.item_code.toLowerCase().includes(q) || i.description.toLowerCase().includes(q)) : items
  }, [items, query, picked])
  const options = useMemo(() => filterOptions(items, (i) => i.item_code, (i) => i.description), [items])

  return (
    <div>
      {editableBeginning && (
        <div className="flex flex-wrap items-center gap-2 mb-3 text-sm">
          <label className="font-medium" htmlFor="count-date">
            Count date
          </label>
          <input id="count-date" className="input w-44" type="date" value={countDate} onChange={(e) => saveCountDate(e.target.value)} />
          <span className="text-slate-500">Beginning quantities and adjustments are dated on this day, so withdrawals after it count from them.</span>
          {countDateError && <span className="text-red-600">{countDateError}</span>}
        </div>
      )}
      <div className="flex items-center gap-2 mb-2">
        <FilterInput placeholder="Filter items…" value={query} onChange={setQuery} picked={picked} onPick={setPicked} options={options} />
        <button
          type="button"
          className="btn-secondary"
          disabled={!query && !picked}
          onClick={() => {
            setQuery('')
            setPicked(null)
          }}
        >
          Clear
        </button>
      </div>
      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Item Code</th>
              <th>Description</th>
              <th>Size</th>
              <th>UOM</th>
              {!editableBeginning && <th>Category</th>}
              <th className="text-right">{editableBeginning ? 'Quantity' : 'Beginning'}</th>
              <th className="text-right">On Hand</th>
              {editableBeginning && <th>Remarks</th>}
            </tr>
          </thead>
          <tbody>
            {visible.map((i) =>
              editableBeginning ? (
                <BeginningRow key={i.item_id} item={i} countDate={countDate} remarks={remarks.get(i.item_id) ?? ''} />
              ) : (
                <tr key={i.item_id}>
                  <td className="font-mono font-semibold">{i.item_code}</td>
                  <td>{i.description}</td>
                  <td className="whitespace-nowrap">{formatSize(i)}</td>
                  <td>{i.uom}</td>
                  <td>{i.category}</td>
                  <td className="text-right">{formatQty(i.beginning)}</td>
                  <td className={`text-right font-semibold ${Number(i.on_hand) <= 0 ? 'text-red-600' : ''}`}>{formatQty(i.on_hand)}</td>
                </tr>
              ),
            )}
            {visible.length === 0 && (
              <tr>
                <td colSpan={7} className="text-center text-slate-400 py-6">
                  No items.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

const COUNT_DATE_KEY = 'beginning_count_date'

function BeginningRow({ item, countDate, remarks }: { item: StockRow; countDate: string; remarks: string }) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function commit(raw: string, revert: () => void) {
    setError(null)
    const next = Number(raw)
    if (raw.trim() === '' || !Number.isFinite(next) || next < 0) return revert()
    const current = Number(item.beginning)
    if (next === current) return

    setSaving(true)
    // Nothing set yet: a plain first-time Beginning entry, no reason needed.
    // Already has a balance: any change (up OR down) is now a reason-required
    // Adjustment — never a silent overwrite of the posted entry.
    const { error } =
      current === 0
        ? await supabase.rpc('post_beginning', {
            p_item_id: item.item_id,
            p_quantity: next,
            ...(countDate ? { p_entry_date: countDate } : {}),
            p_notes: 'Set via item catalog (Beginning tab)',
          })
        : await (async () => {
            const reason = window.prompt(
              `Adjusting Beginning Inventory for ${item.item_code}\n${formatQty(current)} → ${formatQty(next)}\n\nReason (required):`,
            )
            if (reason === null || reason.trim() === '') {
              revert()
              return { error: null }
            }
            return supabase.rpc('post_beginning_adjustment', {
              p_item_id: item.item_id,
              p_new_quantity: next,
              p_reason: reason.trim(),
              ...(countDate ? { p_entry_date: countDate } : {}),
            })
          })()
    setSaving(false)
    if (error) {
      setError(errorMessage(error))
      revert()
    }
    // On success the row re-renders with the new `beginning` from realtime, which
    // remounts the input (see key below) so it picks up the confirmed value.
  }

  return (
    <tr>
      <td className="font-mono font-semibold">{item.item_code}</td>
      <td>{item.description}</td>
      <td className="whitespace-nowrap">{formatSize(item)}</td>
      <td>{item.uom}</td>
      <td className="text-right">
        <input
          key={`${item.item_id}-${item.beginning}`}
          className={`input w-24 text-right py-1 ${error ? 'border-red-500' : ''}`}
          type="number"
          step="any"
          min="0"
          disabled={saving}
          defaultValue={item.beginning}
          onBlur={(e) => commit(e.target.value, () => (e.target.value = String(item.beginning)))}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            if (e.key === 'Escape') {
              e.currentTarget.value = String(item.beginning)
              e.currentTarget.blur()
            }
          }}
        />
        {error && <div className="text-xs text-red-600 text-left mt-1 whitespace-normal max-w-48">{error}</div>}
      </td>
      <td className={`text-right font-semibold ${Number(item.on_hand) <= 0 ? 'text-red-600' : ''}`}>{formatQty(item.on_hand)}</td>
      <td>
        <RemarksCell itemId={item.item_id} value={remarks} />
      </td>
    </tr>
  )
}

/** Item Remarks typed straight into the table: saved on Enter or when you click away; Esc undoes. */
function RemarksCell({ itemId, value }: { itemId: string; value: string }) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function save(input: HTMLInputElement) {
    const next = input.value.trim()
    if (next === value.trim()) return
    setSaving(true)
    setError(null)
    const { error } = await supabase.from('items').update({ remarks: next || null }).eq('id', itemId)
    setSaving(false)
    if (error) {
      setError(errorMessage(error))
      input.value = value
    }
  }
  return (
    <>
      <input
        key={`${itemId}-${value}`}
        className={`input w-56 py-1 ${error ? 'border-red-500' : ''}`}
        disabled={saving}
        defaultValue={value}
        onBlur={(e) => save(e.currentTarget)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') {
            e.currentTarget.value = value
            e.currentTarget.blur()
          }
        }}
      />
      {error && <div className="text-xs text-red-600 mt-1 whitespace-normal max-w-56">{error}</div>}
    </>
  )
}
