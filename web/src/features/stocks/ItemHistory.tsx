import { useCallback, useEffect, useState } from 'react'
import { useAuth } from '../../auth/AuthProvider'
import { errorMessage, supabase } from '../../lib/supabase'
import { useRealtime } from '../../lib/useRealtime'
import { inYear, useStockYear } from '../../lib/useStockYear'
import { formatQty, type LedgerRow, type StockRow } from '../../lib/types'
import { ItemDetails } from './ItemDetails'

/** Ledger for one item, with a running balance ("why is stock what it is?"), and its Details beside it. */
export function ItemHistory({ item, onClose }: { item: StockRow; onClose: () => void }) {
  const { isAdmin } = useAuth()
  const [rows, setRows] = useState<LedgerRow[]>([])
  const [error, setError] = useState<string | null>(null)
  const [detailsDirty, setDetailsDirty] = useState(false)
  const year = useStockYear()

  const load = useCallback(async () => {
    if (year === undefined) return
    const { data } = await supabase
      .from('inventory_transactions')
      .select('*, created_by_profile:profiles(display_name)')
      .eq('item_id', item.item_id)
      .order('transaction_date')
      .order('created_at')
    setRows(((data as LedgerRow[]) ?? []).filter((r) => inYear(year, r.transaction_date, r.created_at)))
  }, [item.item_id, year])

  useEffect(() => {
    load()
  }, [load])
  useRealtime(['inventory_transactions'], load)

  const withBalance = rows.reduce<(LedgerRow & { balance: number })[]>((acc, r) => {
    const prev = acc.length ? acc[acc.length - 1].balance : 0
    acc.push({ ...r, balance: prev + Number(r.quantity) })
    return acc
  }, [])

  // A row that's already been voided has a later REVERSAL row pointing back at it.
  const voidedIds = new Set(rows.map((r) => r.reversal_of).filter((id): id is string => id != null))

  async function voidRow(r: LedgerRow) {
    if (!r.reference_type || !r.reference_id) return
    const reason = window.prompt(`Void this ${r.transaction_type} entry (${r.transaction_date}, qty ${formatQty(r.quantity)})?\nReason:`)
    if (reason === null) return
    setError(null)
    // Split & Withdraw rows belong to an operation, which has its own void function (reason required).
    // Send to Yards rows: putting the roll back also empties and deactivates its yards roll.
    const { error } =
      r.reference_type === 'inventory_operations'
        ? await supabase.rpc('void_split_withdrawal', { p_operation_id: r.reference_id, p_reason: reason.trim() || null })
        : r.reference_type === 'yards_rolls'
          ? await supabase.rpc('void_send_to_yards', { p_roll_id: r.reference_id, p_reason: reason || null })
          : await supabase.rpc('void_entry', { p_reference_type: r.reference_type, p_reference_id: r.reference_id, p_reason: reason || null })
    if (error) setError(errorMessage(error))
  }

  async function clearHistory() {
    const typed = window.prompt(
      `Permanently DELETE all ${rows.length} history rows of ${item.item_code} (beginning, received, withdrawn, adjustments)?\n` +
        `Stock will go back to 0. This cannot be undone.\n\nType the item code to confirm:`,
    )
    if (typed === null) return
    if (typed.trim().toUpperCase() !== item.item_code.toUpperCase()) return setError('Item code did not match — nothing was deleted.')
    setError(null)
    const { error } = await supabase.rpc('clear_item_history', { p_item_id: item.item_id })
    if (error) return setError(errorMessage(error))
    load()
  }

  function close() {
    if (detailsDirty && !window.confirm('The details you typed are not saved. Close anyway?')) return
    onClose()
  }

  return (
    <div className="fixed inset-0 z-20 flex justify-end bg-black/30" onClick={close}>
      <div className="h-full w-full max-w-5xl overflow-auto bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between mb-4">
          <div>
            <h2 className="text-lg font-bold font-mono">{item.item_code}</h2>
            <p className="text-sm text-slate-500">{item.description}</p>
          </div>
          <div className="flex items-center gap-2">
            {isAdmin && rows.length > 0 && (
              <button className="btn-secondary text-red-600" onClick={clearHistory}>
                Clear history
              </button>
            )}
            <button className="btn-secondary" onClick={close}>
              Close
            </button>
          </div>
        </div>
        {error && <p className="mb-3 text-sm text-red-600">{error}</p>}
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="overflow-x-auto">
        <h3 className="mb-2 font-semibold text-slate-700">History</h3>
        <table className="table">
          <thead>
            <tr>
              <th>Date</th>
              <th>Type</th>
              <th>Remarks</th>
              <th className="text-right">Qty</th>
              <th className="text-right">Balance</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {withBalance.map((r) => (
              <tr key={r.id} className={voidedIds.has(r.id) ? 'opacity-50 line-through' : ''}>
                <td className="whitespace-nowrap">{r.transaction_date}</td>
                <td>
                  <span className="badge">{r.transaction_type}</span>
                </td>
                <td className="text-slate-500">{r.remarks}</td>
                <td className={`text-right ${r.quantity < 0 ? 'text-red-600' : 'text-green-700'}`}>
                  {r.quantity > 0 ? '+' : ''}
                  {formatQty(r.quantity)}
                </td>
                <td className="text-right font-semibold">{formatQty(r.balance)}</td>
                <td className="text-right whitespace-nowrap no-underline">
                  {isAdmin && r.reference_type && r.reference_id && r.transaction_type !== 'REVERSAL' && !voidedIds.has(r.id) && (
                    <button className="text-xs text-red-600 underline" onClick={() => voidRow(r)}>
                      Void
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {withBalance.length === 0 && (
              <tr>
                <td colSpan={6} className="text-center text-slate-400 py-6">
                  No movements yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        </div>
        {/* On a phone the details come first, above what can be a long history. */}
        <aside className="order-first lg:order-last lg:border-l lg:border-slate-200 lg:pl-5">
          <ItemDetails key={item.item_id} itemId={item.item_id} onDirtyChange={setDetailsDirty} />
        </aside>
        </div>
      </div>
    </div>
  )
}
