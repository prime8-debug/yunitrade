import { useCallback, useEffect, useMemo, useState } from 'react'
import { FilterInput, filterOptions, sameCode } from '../../components/FilterInput'
import { errorMessage, supabase } from '../../lib/supabase'
import { useRealtime } from '../../lib/useRealtime'
import { useStockYear } from '../../lib/useStockYear'
import { useSheetUnits } from '../../lib/useSheetUnits'
import { formatQty, isLowStock, type StockRow } from '../../lib/types'
import { ItemHistory } from './ItemHistory'
import { useKeptState } from '../../lib/useKeptState'

/**
 * Stock Coverage = On Hand ÷ Average per Month (same average as its column), to 2 decimals.
 * Blank when nothing was withdrawn yet (no average to divide by); 0 when nothing is on hand.
 */
function stockCoverage(onHand: number, withdrawn: number, monthNo: number): string {
  const perMonth = Number(withdrawn) / monthNo
  if (!(perMonth > 0)) return ''
  return formatQty(Math.round((Math.max(Number(onHand), 0) / perMonth) * 100) / 100)
}

export function StocksPage() {
  const [rows, setRows] = useState<StockRow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useKeptState('stocks.query', '')
  const [picked, setPicked] = useKeptState<string | null>('stocks.picked', null)
  const [hideZero, setHideZero] = useKeptState('stocks.hideZero', false)
  const [lowOnly, setLowOnly] = useState(false)
  const [selected, setSelected] = useState<StockRow | null>(null)

  const sheet = useSheetUnits() // UNIT column, from the ITEMCODE V2 SBASE tab
  const year = useStockYear()
  // Average per month = Withdrawn ÷ this month's number (Jan = 1 … Nov = 11, Dec = 12),
  // or after a year-end clear, ÷ the months since the start date (Dec = 1, Jan = 2 …).
  const now = new Date()
  const monthNo = year
    ? Math.max(1, (now.getFullYear() - Number(year.start_date.slice(0, 4))) * 12 + now.getMonth() + 1 - Number(year.start_date.slice(5, 7)) + 1)
    : now.getMonth() + 1

  const load = useCallback(async () => {
    const { data, error } = await supabase.from('current_stock').select('*').eq('active', true).order('item_code')
    if (error) setError(errorMessage(error))
    else {
      setError(null)
      setRows(data as StockRow[])
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    load()
  }, [load])
  useRealtime(['inventory_transactions', 'items'], load)

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return rows.filter(
      (r) =>
        (!hideZero || Number(r.on_hand) !== 0) &&
        (!lowOnly || isLowStock(r)) &&
        (picked ? sameCode(r.item_code, picked) : !q || r.item_code.toLowerCase().includes(q) || r.description.toLowerCase().includes(q)),
    )
  }, [rows, query, picked, hideZero, lowOnly])
  const options = useMemo(() => filterOptions(rows, (r) => r.item_code, (r) => r.description), [rows])
  const lowCount = useMemo(() => rows.filter(isLowStock).length, [rows])

  return (
    <div>
      <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
        <h1 className="page-title mb-0">Stocks</h1>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-1 text-sm text-slate-600">
            <input type="checkbox" checked={lowOnly} onChange={(e) => setLowOnly(e.target.checked)} />
            Low stock only{lowCount ? ` (${lowCount})` : ''}
          </label>
          <label className="flex items-center gap-1 text-sm text-slate-600">
            <input type="checkbox" checked={hideZero} onChange={(e) => setHideZero(e.target.checked)} />
            Hide zero stock
          </label>
          <FilterInput placeholder="Search code or description…" value={query} onChange={setQuery} picked={picked} onPick={setPicked} options={options} />
        </div>
      </div>

      {error && <p className="mb-3 text-sm text-red-600">{error}</p>}
      {sheet.error && <p className="mb-3 text-sm text-amber-700">{sheet.error}</p>}

      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              <th>Item Code</th>
              <th>Description</th>
              <th className="text-right">W</th>
              <th>W-UM</th>
              <th className="text-right">L</th>
              <th>L-UM</th>
              <th>UNIT</th>
              <th className="text-right">Beginning</th>
              <th className="text-right">Received</th>
              <th className="text-right">Withdrawn</th>
              <th className="text-right" title={`Withdrawn ÷ ${monthNo} (${year ? 'months since the start date' : "this month's number"})`}>
                Average per Month
              </th>
              <th className="text-right">Low Level</th>
              <th className="text-right">On Hand</th>
              <th className="text-right" title="On Hand ÷ Average per Month: about how many months the stock lasts">
                Stock Coverage
              </th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={14} className="text-center text-slate-400 py-8">
                  Loading…
                </td>
              </tr>
            )}
            {!loading && visible.length === 0 && (
              <tr>
                <td colSpan={14} className="text-center text-slate-400 py-8">
                  No items.
                </td>
              </tr>
            )}
            {visible.map((r) => (
              <tr key={r.item_id} className="cursor-pointer hover:bg-slate-50" onClick={() => setSelected(r)}>
                <td className="font-mono font-semibold">{r.item_code}</td>
                <td>{r.description}</td>
                <td className="text-right">{r.width ?? ''}</td>
                <td>{r.width_unit ?? ''}</td>
                <td className="text-right">{r.length ?? ''}</td>
                <td>{r.length_unit ?? ''}</td>
                <td>{sheet.unitOf(r.item_code)}</td>
                <td className="text-right">{formatQty(r.beginning)}</td>
                <td className="text-right">{formatQty(r.received)}</td>
                <td className="text-right">{formatQty(r.withdrawn)}</td>
                <td className="text-right">{formatQty(Math.round((Number(r.withdrawn) / monthNo) * 100) / 100)}</td>
                <td className="text-right text-slate-500">{r.low_stock_level != null ? formatQty(r.low_stock_level) : ''}</td>
                <td
                  className={`text-right font-semibold ${Number(r.on_hand) <= 0 ? 'text-red-600' : isLowStock(r) ? 'text-amber-600' : ''}`}
                  title={isLowStock(r) ? 'Low stock: at or below its low stock level' : undefined}
                >
                  {formatQty(r.on_hand)}
                  {isLowStock(r) && Number(r.on_hand) > 0 ? ' ⚠' : ''}
                </td>
                <td className="text-right">{stockCoverage(r.on_hand, r.withdrawn, monthNo)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-slate-400">Click an item to see why its stock is what it is. Updates live.</p>

      {selected && <ItemHistory item={selected} onClose={() => setSelected(null)} />}
    </div>
  )
}
