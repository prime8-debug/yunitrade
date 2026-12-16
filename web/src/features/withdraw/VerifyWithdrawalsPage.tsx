import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FilterInput, filterOptions, sameCode } from '../../components/FilterInput'
import { useAuth } from '../../auth/AuthProvider'
import { errorMessage, supabase } from '../../lib/supabase'
import { useRealtime } from '../../lib/useRealtime'
import { loadEndingBalances } from '../../lib/endingBalances'
import { useStockYear, yearFilter } from '../../lib/useStockYear'
import { formatQty } from '../../lib/types'
import { CHECK_SELECT, CheckBadge, WithdrawalSource, withdrawalSource, type CheckInfo, type CheckStatus } from './withdrawalLabels'
import { useKeptState } from '../../lib/useKeptState'

interface Row extends CheckInfo {
  id: string
  item_id: string
  entry_date: string
  quantity: number
  withdrawal_no: string | null
  customer: string | null
  /** From column E of Michael's sheet; missing before migration 0045. */
  shipment?: string | null
  remarks: string | null
  description: string | null
  width: number | null
  width_unit: string | null
  length: number | null
  length_unit: string | null
  item: { item_code: string; description: string } | null
}

const VIEWS: { id: CheckStatus; label: string }[] = [
  { id: 'unchecked', label: 'To check' },
  { id: 'mismatch', label: 'Mismatch' },
  { id: 'verified', label: 'Verified' },
]

const LIMIT = 1000

function size(r: Row) {
  const w = r.width != null ? `${r.width}${r.width_unit ? ` ${r.width_unit}` : ''}` : ''
  const l = r.length != null ? `${r.length}${r.length_unit ? ` ${r.length_unit}` : ''}` : ''
  return [w, l].filter(Boolean).join(' × ')
}

/**
 * The encoder's work list: every withdrawal this stock year (automatic or typed by hand) is
 * checked against its physical withdrawal slip and marked Verified or Mismatch.
 * Checking never changes the withdrawal, so it can't affect stock.
 */
export function VerifyWithdrawalsPage() {
  const { isAdmin } = useAuth()
  const year = useStockYear()
  const [view, setView] = useKeptState<CheckStatus>('verify.view', 'unchecked')
  const [rows, setRows] = useState<Row[]>([])
  // Each withdrawal's item balance right after it (withdrawal id → balance).
  const [balances, setBalances] = useState<Record<string, number>>({})
  const [counts, setCounts] = useState<Partial<Record<CheckStatus, number>>>({})
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useKeptState('verify.query', '')
  const [picked, setPicked] = useKeptState<string | null>('verify.picked', null)
  // Withdrawal dates to show, both included; blank = no limit on that side.
  const [from, setFrom] = useKeptState('verify.from', '')
  const [to, setTo] = useKeptState('verify.to', '')
  const loadNo = useRef(0)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  const load = useCallback(async () => {
    if (year === undefined) return
    const no = ++loadNo.current
    // The dates are filtered in the database, so the row limit and the counts apply to the range.
    const inRange = <T extends { or: (f: string) => T; gte: (c: string, v: string) => T; lte: (c: string, v: string) => T }>(q: T) => {
      let r = year ? q.or(yearFilter(year)) : q
      if (from) r = r.gte('entry_date', from)
      if (to) r = r.lte('entry_date', to)
      return r
    }
    const list = inRange(
      supabase
        .from('withdrawals')
        .select(`*, item:items(item_code, description), ${CHECK_SELECT}`)
        .is('voided_at', null)
        .eq('check_status', view),
    )
    // To check: oldest first, in slip order. Already checked: most recently checked first.
    const ordered =
      view === 'unchecked'
        ? list.order('entry_date').order('withdrawal_no').order('created_at')
        : list.order('checked_at', { ascending: false })
    const countOf = (status: CheckStatus) =>
      inRange(supabase.from('withdrawals').select('id', { count: 'exact', head: true }).is('voided_at', null).eq('check_status', status))

    const [listRes, ...countRes] = await Promise.all([ordered.limit(LIMIT), ...VIEWS.map((v) => countOf(v.id))])
    if (no !== loadNo.current) return // the dates or view changed while this was loading
    setLoading(false)
    if (listRes.error) {
      const missing = /check_status|checked_by|checker/i.test(listRes.error.message)
      return setMessage({
        kind: 'error',
        text: missing ? 'Run migration 0034_withdrawal_verification.sql in the Supabase SQL editor first.' : errorMessage(listRes.error),
      })
    }
    const loaded = (listRes.data as unknown as Row[]) ?? []
    setRows(loaded)
    setCounts(Object.fromEntries(VIEWS.map((v, i) => [v.id, countRes[i].count ?? 0])))
    const next = await loadEndingBalances(loaded.map((r) => r.item_id), year)
    if (no === loadNo.current) setBalances(next)
  }, [year, view, from, to])

  useEffect(() => {
    setSelected(new Set())
    load()
  }, [load])
  // Balances also move when stock is received, split or adjusted elsewhere.
  useRealtime(['withdrawals', 'inventory_transactions'], load)

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (picked) return rows.filter((r) => sameCode(r.item?.item_code, picked))
    if (!q) return rows
    return rows.filter((r) =>
      [r.entry_date, r.withdrawal_no, r.customer, r.shipment, r.item?.item_code, r.item?.description, r.description, r.check_note, withdrawalSource(r.remarks).label]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q),
    )
  }, [rows, query, picked])
  const options = useMemo(() => filterOptions(rows, (r) => r.item?.item_code, (r) => r.item?.description), [rows])

  async function mark(ids: string[], status: CheckStatus, note?: string) {
    if (ids.length === 0) return
    setBusy(true)
    setMessage(null)
    const { data, error } = await supabase.rpc('set_withdrawal_check', { p_ids: ids, p_status: status, p_note: note ?? null })
    setBusy(false)
    if (error) return setMessage({ kind: 'error', text: errorMessage(error) })
    const n = Number(data ?? ids.length)
    const what = status === 'verified' ? 'verified' : status === 'mismatch' ? 'marked as mismatch' : 'moved back to To check'
    setMessage({ kind: 'ok', text: `${n} withdrawal${n === 1 ? '' : 's'} ${what}.` })
    setSelected(new Set())
    load()
  }

  function markMismatch(r: Row) {
    const note = window.prompt(
      `What doesn't match the slip for ${r.withdrawal_no ?? 'this withdrawal'}?\n` +
        `(e.g. "slip says 3431-EGP-YEL-48, 2 rolls")\n\nIn the app: ${r.item?.item_code} × ${formatQty(r.quantity)}${r.customer ? `, ${r.customer}` : ''}`,
    )
    if (note === null) return
    if (!note.trim()) return setMessage({ kind: 'error', text: 'Say what doesn’t match, so an ADMIN can fix it.' })
    mark([r.id], 'mismatch', note.trim())
  }

  function undo(r: Row) {
    if (window.confirm(`Move ${r.withdrawal_no ?? 'this withdrawal'} back to To check?`)) mark([r.id], 'unchecked')
  }

  const allVisibleSelected = visible.length > 0 && visible.every((r) => selected.has(r.id))
  function toggleAll() {
    setSelected(allVisibleSelected ? new Set() : new Set(visible.map((r) => r.id)))
  }
  function toggle(id: string) {
    setSelected((s) => {
      const next = new Set(s)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  const canSelect = view === 'unchecked'

  return (
    <div className="space-y-4">
      <div>
        <h2 className="page-title mb-1">Verify Withdrawals</h2>
        <p className="text-sm text-slate-500">
          Compare each withdrawal with its physical withdrawal slip — item code, quantity, Job Order and customer. Mark it{' '}
          <b>Verified</b> if it matches, or <b>Mismatch</b> with what’s wrong so an ADMIN can void and re-post it. This doesn’t change stock.
        </p>
      </div>

      <div className="flex flex-wrap gap-1 border-b border-slate-200">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            onClick={() => setView(v.id)}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px ${
              view === v.id ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-700'
            }`}
          >
            {v.label}
            {counts[v.id] != null && (
              <span
                className={`ml-2 rounded-full px-2 py-0.5 text-xs ${
                  v.id === 'mismatch' && counts[v.id]! > 0 ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-600'
                }`}
              >
                {counts[v.id]}
              </span>
            )}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <label>
          <span className="label">From</span>
          <input className="input w-44" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          <span className="label">To</span>
          <input className="input w-44" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
        </label>
        <FilterInput placeholder="Filter by Job Order, customer, item…" value={query} onChange={setQuery} picked={picked} onPick={setPicked} options={options} />
        <button
          type="button"
          className="btn-secondary"
          disabled={!query && !picked && !from && !to}
          onClick={() => {
            setQuery('')
            setPicked(null)
            setFrom('')
            setTo('')
          }}
        >
          Clear
        </button>
        {canSelect && (
          <button className="btn-primary" disabled={busy || selected.size === 0} onClick={() => mark([...selected], 'verified')}>
            {busy ? 'Saving…' : `Verify selected (${selected.size})`}
          </button>
        )}
        {message && <span className={`text-sm ${message.kind === 'ok' ? 'text-green-700' : 'text-red-600'}`}>{message.text}</span>}
      </div>

      <div className="card overflow-x-auto">
        <table className="table">
          <thead>
            <tr>
              {canSelect && (
                <th>
                  <input type="checkbox" aria-label="Select all shown" checked={allVisibleSelected} onChange={toggleAll} />
                </th>
              )}
              <th>Date</th>
              <th>Withdrawal No.</th>
              <th>Customer</th>
              <th>Item</th>
              <th>Size</th>
              <th>Shipment</th>
              <th className="text-right">Qty</th>
              <th className="text-right whitespace-nowrap" title="The item's stock balance right after this withdrawal">
                Ending Bal.
              </th>
              <th>Source</th>
              <th>Check</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => (
              <tr key={r.id} className={selected.has(r.id) ? 'bg-blue-50' : ''}>
                {canSelect && (
                  <td>
                    <input type="checkbox" aria-label={`Select ${r.withdrawal_no ?? r.id}`} checked={selected.has(r.id)} onChange={() => toggle(r.id)} />
                  </td>
                )}
                <td className="whitespace-nowrap">{r.entry_date}</td>
                <td className="font-mono font-semibold whitespace-nowrap">{r.withdrawal_no}</td>
                <td>{r.customer}</td>
                <td>
                  <span className="font-mono font-semibold">{r.item?.item_code}</span>{' '}
                  <span className="text-slate-500">{r.description ?? r.item?.description}</span>
                </td>
                <td className="whitespace-nowrap">{size(r)}</td>
                <td className="font-mono whitespace-nowrap">{r.shipment}</td>
                <td className="text-right font-semibold">{formatQty(r.quantity)}</td>
                <td className={`text-right ${balances[r.id] < 0 ? 'text-red-600' : ''}`}>{balances[r.id] != null ? formatQty(balances[r.id]) : ''}</td>
                <td>
                  <WithdrawalSource remarks={r.remarks} showNote={false} />
                </td>
                <td>
                  <CheckBadge row={r} />
                  {r.check_status !== 'unchecked' && (r.checker?.display_name || r.checked_at) && (
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      {[r.checker?.display_name, r.checked_at && new Date(r.checked_at).toLocaleDateString()].filter(Boolean).join(' · ')}
                    </div>
                  )}
                </td>
                <td className="text-right whitespace-nowrap space-x-3">
                  {view === 'unchecked' ? (
                    <>
                      <button className="text-xs font-medium text-green-700 underline" disabled={busy} onClick={() => mark([r.id], 'verified')}>
                        Verified
                      </button>
                      <button className="text-xs font-medium text-amber-700 underline" disabled={busy} onClick={() => markMismatch(r)}>
                        Mismatch
                      </button>
                    </>
                  ) : (
                    isAdmin && (
                      <button className="text-xs text-slate-600 underline" disabled={busy} onClick={() => undo(r)}>
                        Undo
                      </button>
                    )
                  )}
                </td>
              </tr>
            ))}
            {visible.length === 0 && (
              <tr>
                <td colSpan={canSelect ? 12 : 11} className="text-center text-slate-400 py-6">
                  {loading
                    ? 'Loading…'
                    : rows.length > 0
                      ? 'Nothing matches that filter.'
                      : from && to && from > to
                        ? 'The From date is after the To date.'
                      : from || to
                        ? 'Nothing here for these dates.'
                      : view === 'unchecked'
                        ? 'All withdrawals are checked.'
                        : view === 'mismatch'
                          ? 'No mismatches.'
                          : 'Nothing verified yet.'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {rows.length >= LIMIT && <p className="text-xs text-slate-500">Showing the first {LIMIT}. Verify these to see the rest.</p>}
    </div>
  )
}
