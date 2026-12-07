import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { FilterInput, filterOptions, sameCode } from '../../components/FilterInput'
import { errorMessage, supabase } from '../../lib/supabase'
import { formatQty } from '../../lib/types'
import { refreshSalesOrders, useSalesOrdersState } from '../../lib/useSalesOrders'
import { ApplyWithdrawals } from './ApplyWithdrawals'
import { AutoWithdrawals } from './AutoWithdrawals'
import { MichaelWithdrawals } from './MichaelWithdrawals'
import { SizeExceptions } from './SizeExceptions'
import { useKeptState } from '../../lib/useKeptState'

const SETTING_KEY = 'sales_sheet_csv_url'
const PAGE_SIZE = 200

type SubTab = 'orders' | 'apply' | 'exceptions' | 'auto' | 'michael'

const TABS: { id: SubTab; label: string }[] = [
  { id: 'orders', label: 'Sales Orders' },
  { id: 'apply', label: 'Apply Withdrawals' },
  { id: 'exceptions', label: 'Size Exceptions' },
  { id: 'auto', label: 'Automation' },
  { id: 'michael', label: "Michael's Sheet" },
]

/** ADMIN-only, read-only view of the Sales Order Google Sheet (via its "Publish to web" CSV link). */
export function SalesOrdersPage() {
  const [tab, setTab] = useKeptState<SubTab>('sales.tab', 'orders')
  const [url, setUrl] = useState<string | null | undefined>(undefined) // undefined = still loading the setting
  const [editingUrl, setEditingUrl] = useState(false)
  const [urlDraft, setUrlDraft] = useState('')

  // Shared with the Withdraw tab: shows the copy saved in this browser at once, refreshes in the background.
  const { orders, loading, loadedAt, error: sheetError } = useSalesOrdersState()
  const [settingError, setSettingError] = useState<string | null>(null)
  const error = settingError ?? sheetError
  const [query, setQuery] = useKeptState('sales.query', '')
  const [picked, setPicked] = useKeptState<string | null>('sales.picked', null)
  const [shown, setShown] = useState(PAGE_SIZE)

  const loadSetting = useCallback(async () => {
    const { data, error } = await supabase.from('app_settings').select('value').eq('key', SETTING_KEY).maybeSingle()
    if (error) return setSettingError(errorMessage(error))
    setUrl(data?.value || null)
  }, [])
  useEffect(() => {
    loadSetting()
  }, [loadSetting])

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (picked) return orders.filter((o) => sameCode(o.itemId, picked))
    if (!q) return orders
    return orders.filter((o) => [o.date, o.jobOrder, o.customer, o.itemId, o.itemDescription].join(' ').toLowerCase().includes(q))
  }, [orders, query, picked])
  const options = useMemo(() => filterOptions(orders, (o) => o.itemId, (o) => o.itemDescription), [orders])

  async function saveUrl(e: FormEvent) {
    e.preventDefault()
    const value = urlDraft.trim()
    if (!/^https:\/\/docs\.google\.com\/spreadsheets\/.+output=csv/.test(value)) {
      return setSettingError('Paste the link from File → Share → Publish to web, with the format set to CSV (it ends in output=csv).')
    }
    const { error } = await supabase.from('app_settings').upsert({ key: SETTING_KEY, value, updated_at: new Date().toISOString() })
    if (error) return setSettingError(errorMessage(error))
    setSettingError(null)
    setEditingUrl(false)
    setUrl(value)
    refreshSalesOrders(true)
  }

  // With a saved copy on hand, show it straight away instead of waiting for the link check.
  if (url === undefined && !error && orders.length === 0) return <p className="text-slate-500">Loading…</p>

  if ((!url && url !== undefined) || editingUrl) {
    return (
      <div className="space-y-6">
        <h1 className="page-title">Sales Orders</h1>
        <form onSubmit={saveUrl} className="card p-5 space-y-3 max-w-3xl">
          <p className="text-sm text-slate-600">
            In Google Sheets: <b>File → Share → Publish to web</b>, pick the Sales Order tab, choose <b>Comma-separated values (.csv)</b>,
            then paste the link here. Anyone with this link can read the sheet, so it's stored ADMIN-only and never put in the app's code.
          </p>
          <input className="input font-mono text-xs" placeholder="https://docs.google.com/spreadsheets/d/e/…/pub?…output=csv" value={urlDraft} onChange={(e) => setUrlDraft(e.target.value)} />
          <div className="flex items-center gap-3">
            <button className="btn-primary">Save link</button>
            {url && (
              <button type="button" className="btn-secondary" onClick={() => setEditingUrl(false)}>
                Cancel
              </button>
            )}
            {error && <span className="text-sm text-red-600">{error}</span>}
          </div>
        </form>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <h1 className="page-title">Sales Orders</h1>

      <div className="flex gap-1 border-b border-slate-200">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px ${
              tab === t.id ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'apply' ? <ApplyWithdrawals /> : tab === 'exceptions' ? <SizeExceptions /> : tab === 'auto' ? <AutoWithdrawals /> : tab === 'michael' ? <MichaelWithdrawals /> : (
      <div>
        <div className="flex flex-wrap items-center gap-3 mb-2">
          <FilterInput
            placeholder="Filter by date, job order, customer, item…"
            value={query}
            onChange={(text) => {
              setQuery(text)
              setShown(PAGE_SIZE)
            }}
            picked={picked}
            onPick={setPicked}
            options={options}
          />
          <button className="btn-secondary" onClick={() => refreshSalesOrders(true)} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
          <span className="text-xs text-slate-400">
            {loadedAt && `${orders.length.toLocaleString()} rows · loaded ${loadedAt.toLocaleString()}`}
            {loading && orders.length > 0 && ' · updating…'}
          </span>
          <button
            className="text-xs text-blue-600 underline ml-auto"
            onClick={() => {
              setUrlDraft(url ?? '')
              setEditingUrl(true)
            }}
          >
            Change sheet link
          </button>
        </div>
        {error && <p className="text-sm text-red-600 mb-2">{error}</p>}
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Item ID</th>
                <th>Item Description</th>
                <th className="text-right">Quantity</th>
                <th>Unit</th>
                <th className="text-right">Width</th>
                <th>Unit (W)</th>
                <th className="text-right">Length</th>
                <th>Unit (L)</th>
                <th>Customer</th>
                <th>Job Order</th>
              </tr>
            </thead>
            <tbody>
              {visible.slice(0, shown).map((o) => (
                <tr key={o.key}>
                  <td className="whitespace-nowrap">{o.date}</td>
                  <td className="font-mono whitespace-nowrap">{o.itemId}</td>
                  <td>{o.itemDescription}</td>
                  <td className="text-right">{o.quantity && !isNaN(Number(o.quantity)) ? formatQty(Number(o.quantity)) : o.quantity}</td>
                  <td>{o.unit}</td>
                  <td className="text-right">{o.width}</td>
                  <td>{o.widthUnit}</td>
                  <td className="text-right">{o.length}</td>
                  <td>{o.lengthUnit}</td>
                  <td>{o.customer}</td>
                  <td className="font-mono font-semibold whitespace-nowrap">{o.jobOrder}</td>
                </tr>
              ))}
              {visible.length === 0 && (
                <tr>
                  <td colSpan={11} className="text-center text-slate-400 py-6">
                    {loading ? 'Loading…' : orders.length === 0 ? 'No orders in the sheet.' : 'No orders match that filter.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {visible.length > shown && (
          <button className="btn-secondary mt-2" onClick={() => setShown((n) => n + PAGE_SIZE)}>
            Show more ({(visible.length - shown).toLocaleString()} left)
          </button>
        )}
      </div>
      )}
    </div>
  )
}
