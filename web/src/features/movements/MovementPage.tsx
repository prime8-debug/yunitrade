import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useAuth } from '../../auth/AuthProvider'
import { ItemPicker } from '../../components/ItemPicker'
import { ItemsCatalog } from '../../components/ItemsCatalog'
import { errorMessage, supabase } from '../../lib/supabase'
import { useRealtime } from '../../lib/useRealtime'
import { inYear, useStockYear, yearFilter, type StockYear } from '../../lib/useStockYear'
import { isSuggestionPick, matchJobOrders, useSalesOrders } from '../../lib/useSalesOrders'
import { formatQty, type StockRow } from '../../lib/types'
import type { MovementConfig } from './configs'
import { AUTO_REMARK } from '../../../../supabase/functions/_shared/autoWithdrawals.ts'
import { CHECK_SELECT, CheckBadge, SOURCE_STYLE, WithdrawalSource, withdrawalSource, type CheckInfo } from '../withdraw/withdrawalLabels'
import { useKeptState, useKeptItem } from '../../lib/useKeptState'
import { EditWithdrawalDialog, editWithdrawalParams, toEditValues } from '../../components/EditWithdrawalDialog'

const today = () => new Date().toLocaleDateString('en-CA') // YYYY-MM-DD in local time

/** A roll's catalog length expressed in yards (items list length in yd / m / ft), for Send to Yards. */
function lengthInYards(length: number | null | undefined, unit: string | null | undefined): string {
  if (length == null) return ''
  const u = (unit ?? '').trim().toLowerCase()
  const yards = u.startsWith('y') || u === '' ? length : u === 'm' ? length * 1.0936133 : u.startsWith('f') ? length / 3 : u.startsWith('in') ? length / 36 : length
  return String(Math.round(yards * 100) / 100)
}

interface RecentRow {
  id: string
  entry_date: string
  quantity: number
  // The entry's own description/size (added after some records already existed —
  // those fall back to the item's defaults, shown via the joined `item` below).
  description: string | null
  width: number | null
  width_unit: string | null
  length: number | null
  length_unit: string | null
  item: {
    item_code: string
    description: string
    width: number | null
    width_unit: string | null
    length: number | null
    length_unit: string | null
  } | null
  /** Received only: a row made from a split operation rather than a Received entry. */
  split?: { auto: boolean; jobOrder: string | null; toCustomer: number; toStock: number }
  [field: string]: unknown
}

interface SplitOperation {
  id: string
  operation_no: string
  entry_date: string
  created_at: string
  source_quantity: number
  produced_quantity: number
  customer_quantity: number
  stock_quantity: number
  withdrawal_no: string | null
  remarks: string | null
  source: { item_code: string } | null
  output: RecentRow['item']
}

/** This year's (not voided) splits, shaped as Received rows: the pieces each split made. */
async function loadSplitRows(year: StockYear | null): Promise<RecentRow[]> {
  const query = supabase
    .from('inventory_operations')
    .select(
      'id, operation_no, entry_date, created_at, source_quantity, produced_quantity, customer_quantity, stock_quantity, withdrawal_no, remarks, ' +
        'source:items!inventory_operations_source_item_id_fkey(item_code), ' +
        'output:items!inventory_operations_output_item_id_fkey(item_code, description, width, width_unit, length, length_unit)',
    )
    .is('voided_at', null)
  const { data, error } = await (year ? query.or(yearFilter(year)) : query).order('entry_date', { ascending: false }).order('created_at', { ascending: false }).limit(50)
  if (error) return []
  return ((data as unknown as SplitOperation[]) ?? []).map((op) => ({
    id: `split-${op.id}`,
    entry_date: op.entry_date,
    created_at: op.created_at,
    quantity: op.produced_quantity,
    description: null,
    width: null,
    width_unit: null,
    length: null,
    length_unit: null,
    item: op.output,
    mrr_no: op.operation_no,
    supplier: `Split from ${formatQty(op.source_quantity)} × ${op.source?.item_code ?? '?'}`,
    remarks: op.remarks,
    split: {
      auto: String(op.remarks ?? '').startsWith(AUTO_REMARK),
      jobOrder: op.withdrawal_no,
      toCustomer: op.customer_quantity,
      toStock: op.stock_quantity,
    },
  }))
}

/** Remarks cell of a split row on Received: where its pieces went. */
function SplitNote({ split }: { split: NonNullable<RecentRow['split']> }) {
  return (
    <span>
      <span className={`badge ${split.auto ? SOURCE_STYLE['Auto split'] : SOURCE_STYLE.Manual}`}>{split.auto ? 'Auto split' : 'Manual split'}</span>
      <span className="ml-2 text-slate-600">
        {formatQty(split.toCustomer)} to customer{split.jobOrder ? ` (${split.jobOrder})` : ''}, {formatQty(split.toStock)} to stock
      </span>
    </span>
  )
}

interface LedgerEntry {
  item_id: string
  quantity: number
  reference_id: string | null
  transaction_type: string
  transaction_date: string
  created_at: string
}

/**
 * Each entry's item balance right after it, from the stock ledger in the same order as the
 * item history in Stocks (date, then time entered), so a back-dated entry shows the balance
 * as of its own date. Keyed by the entry's id.
 */
async function loadEndingBalances(rows: RecentRow[], year: StockYear | null): Promise<Record<string, number>> {
  const itemIds = [...new Set(rows.map((r) => r.item_id as string).filter(Boolean))]
  if (itemIds.length === 0) return {}
  const ledger: LedgerEntry[] = []
  const PAGE = 1000 // PostgREST returns at most this many rows per request
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('inventory_transactions')
      .select('item_id, quantity, reference_id, transaction_type, transaction_date, created_at')
      .in('item_id', itemIds)
      .order('transaction_date')
      .order('created_at')
      .order('id')
      .range(from, from + PAGE - 1)
    if (error) return {}
    ledger.push(...((data as LedgerEntry[]) ?? []))
    if (!data || data.length < PAGE) break
  }
  // Rows posted together (same item, date and moment) count as one step: a split adds the new
  // pieces and withdraws the customer's at the same instant, and their order within it is
  // arbitrary, so the balance is taken after the whole step (0, not -2 then 0).
  const running = new Map<string, number>()
  const stepBalance = new Map<string, number>()
  const refStep: [string, string][] = []
  for (const t of ledger) {
    if (!inYear(year, t.transaction_date, t.created_at)) continue
    const balance = (running.get(t.item_id) ?? 0) + Number(t.quantity)
    running.set(t.item_id, balance)
    const step = `${t.item_id}|${t.transaction_date}|${t.created_at}`
    stepBalance.set(step, balance)
    if (t.reference_id && t.transaction_type !== 'REVERSAL') refStep.push([t.reference_id, step])
  }
  const after: Record<string, number> = {}
  for (const [ref, step] of refStep) after[ref] = stepBalance.get(step)!
  return after
}

/** Text as a PostgREST "contains" value for use inside .or(): wildcards and quotes typed by the user are taken literally. */
function containsValue(text: string) {
  const like = text.replace(/[\\%_]/g, '\\$&')
  return `"%${like.replace(/[\\"]/g, '\\$&')}%"`
}

interface ItemOption {
  id: string
  item_code: string
  description: string
}

export function MovementPage({ config, hideTitle }: { config: MovementConfig; hideTitle?: boolean }) {
  const { isAdmin } = useAuth()
  const k = `movement.${config.table}`
  const [item, setItem] = useKeptItem(`${k}.item`)
  const [date, setDate] = useKeptState(`${k}.date`, today)
  const [quantity, setQuantity] = useKeptState(`${k}.quantity`, '')
  const [width, setWidth] = useKeptState(`${k}.width`, '')
  const [length, setLength] = useKeptState(`${k}.length`, '')
  const [description, setDescription] = useKeptState(`${k}.description`, '')
  const [extra, setExtra] = useKeptState<Record<string, string>>(`${k}.extra`, {})
  // Withdraw only: open ONE whole roll from main stock into Yards Stock instead of withdrawing it to a customer.
  const canSendToYards = config.table === 'withdrawals'
  const [toYards, setToYards] = useKeptState(`${k}.toYards`, false)
  const [coreNo, setCoreNo] = useKeptState(`${k}.coreNo`, '')
  const quantityRef = useRef<HTMLInputElement>(null)
  const coreNoRef = useRef<HTMLInputElement>(null)
  const salesOrders = useSalesOrders()
  // Withdrawal No. suggestions: Job Orders from the Sales Orders sheet matching what's typed (prefix matches first).
  const typedNo = extra.withdrawal_no ?? ''
  const jobOrderSuggestions = useMemo(
    () => (config.table === 'withdrawals' ? matchJobOrders(salesOrders, typedNo) : []),
    [config.table, typedNo, salesOrders],
  )
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [recent, setRecent] = useState<RecentRow[]>([])
  const year = useStockYear()
  const [recentQuery, setRecentQuery] = useKeptState(`${k}.recentQuery`, '')
  // An item picked from the suggestions: the list shows only that exact item, loaded from the database.
  const [recentItem, setRecentItem] = useKeptState<ItemOption | null>(`${k}.recentItem`, null)
  // Withdraw: typed text that could be a Withdrawal No. (it has a number in it) is also looked up in
  // the database, since the list itself only holds the latest entries. Follows the typing by a moment.
  const typedSearch = config.table === 'withdrawals' && !recentItem && recentQuery.trim().length >= 3 && /\d/.test(recentQuery) ? recentQuery.trim() : ''
  const [noSearch, setNoSearch] = useState(typedSearch)
  useEffect(() => {
    const t = setTimeout(() => setNoSearch(typedSearch), 300)
    return () => clearTimeout(t)
  }, [typedSearch])
  const [noMatches, setNoMatches] = useState<{ search: string; ids: Set<string>; failed: boolean }>({ search: '', ids: new Set(), failed: false })
  const recentLoadNo = useRef(0)
  const [itemOptions, setItemOptions] = useState<ItemOption[]>([])
  const [suggestOpen, setSuggestOpen] = useState(false)
  const [suggestActive, setSuggestActive] = useState(-1)
  // Withdraw: each recent entry's item balance right after that entry (entry id → balance).
  const showsBalance = config.table === 'withdrawals'
  const [balances, setBalances] = useState<Record<string, number>>({})

  // Selecting an item defaults Width/Length to its usual size — still editable
  // per entry (e.g. a custom-cut length shorter than the full roll).
  function pickItem(next: StockRow | null) {
    setItem(next)
    setWidth(next?.width?.toString() ?? '')
    setLength(next?.length?.toString() ?? '')
    setDescription(next?.description ?? '')
  }

  function setSendToYards(on: boolean) {
    setToYards(on)
    if (on) setQuantity('1')
  }

  const loadRecent = useCallback(async () => {
    if (config.showCatalog || year === undefined) return
    const no = ++recentLoadNo.current
    // Voided entries drop off this list; they stay in the item's history in Stocks.
    // Withdraw also shows whether each entry was checked against its withdrawal slip.
    const base = '*, item:items(item_code, description, width, width_unit, length, length_unit)'
    const fetchRows = (columns: string, find?: { contains?: string; exactNo?: string }) => {
      const query = supabase.from(config.table).select(columns).is('voided_at', null)
      let scoped = recentItem ? query.eq('item_id', recentItem.id) : query
      // Remarks hold the warehouse's slip numbers ("W# 39087") of Michael's withdrawals.
      if (find?.contains) scoped = scoped.or(`withdrawal_no.ilike.${containsValue(find.contains)},remarks.ilike.${containsValue(find.contains)}`)
      if (find?.exactNo) scoped = scoped.ilike('withdrawal_no', find.exactNo)
      return (year ? scoped.or(yearFilter(year)) : scoped)
        .order('entry_date', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(recentItem ? 500 : find ? 200 : 50)
    }
    let columns = showsBalance ? `${base}, ${CHECK_SELECT}` : base
    let res = await fetchRows(columns)
    // Before migration 0034 is run the check columns don't exist yet: show the list without them.
    if (res.error && showsBalance) res = await fetchRows((columns = base))
    let rows = (res.data as unknown as RecentRow[]) ?? []
    let found: RecentRow[] = []
    let failed = false
    if (noSearch) {
      const search = async (find: { contains?: string; exactNo?: string }) => {
        const { data, error } = await fetchRows(columns, find)
        if (error) failed = true
        return (data as unknown as RecentRow[]) ?? []
      }
      found = await search({ contains: noSearch })
      // Michael's withdrawals carry the order number without its line letter: CO-26-6289-A → CO-26-6289.
      const order = noSearch.match(/^([A-Z0-9-]*\d)-[A-Z]{1,2}$/i)?.[1]
      if (found.length === 0 && order && !failed) found = await search({ exactNo: order })
      const have = new Set(rows.map((r) => r.id))
      rows = [...rows, ...found.filter((r) => !have.has(r.id))].sort(
        (a, b) => String(b.entry_date).localeCompare(String(a.entry_date)) || String(b.created_at).localeCompare(String(a.created_at)),
      )
    }
    // Received also lists the rolls made by splits (Stocks counts them as Received), so it's
    // clear where they came from. They're voided from Split & Withdraw, not here.
    if (config.table === 'receipts' && !recentItem) {
      rows = [...rows, ...(await loadSplitRows(year))]
        .sort((a, b) => String(b.entry_date).localeCompare(String(a.entry_date)) || String(b.created_at).localeCompare(String(a.created_at)))
        .slice(0, 50)
    }
    if (no !== recentLoadNo.current) return // the filter changed while this was loading
    setRecent(rows)
    setNoMatches({ search: noSearch, ids: new Set(found.map((r) => r.id)), failed })
    if (showsBalance) {
      const next = await loadEndingBalances(rows, year)
      if (no === recentLoadNo.current) setBalances(next)
    }
  }, [config.table, config.showCatalog, year, showsBalance, recentItem, noSearch])

  useEffect(() => {
    loadRecent()
  }, [loadRecent])
  // Balances also move when stock is received, split or adjusted elsewhere.
  useRealtime(
    config.showCatalog
      ? []
      : showsBalance
        ? [config.table, 'inventory_transactions']
        : config.table === 'receipts'
          ? [config.table, 'inventory_operations'] // splits are listed too
          : [config.table],
    loadRecent,
  )

  const qty = Number(quantity)
  const overStock = config.checksStock && item != null && qty > Number(item.on_hand)

  useEffect(() => {
    if (config.showCatalog) return
    supabase
      .from('items')
      .select('id, item_code, description')
      .order('item_code')
      .then(({ data }) => setItemOptions((data as ItemOption[]) ?? []))
  }, [config.showCatalog])
  // Item codes matching what's typed: codes starting with it first, then codes/descriptions containing it.
  const itemSuggestions = useMemo(() => {
    const q = recentQuery.trim().toLowerCase()
    if (!q || recentItem) return []
    const starts = itemOptions.filter((o) => o.item_code.toLowerCase().startsWith(q))
    const contains = itemOptions.filter(
      (o) => !o.item_code.toLowerCase().startsWith(q) && (o.item_code.toLowerCase().includes(q) || o.description.toLowerCase().includes(q)),
    )
    return [...starts, ...contains].slice(0, 12)
  }, [recentQuery, recentItem, itemOptions])
  function pickRecentItem(o: ItemOption) {
    setRecentItem(o)
    setRecentQuery(o.item_code)
    setSuggestOpen(false)
    setSuggestActive(-1)
  }
  function clearRecentFilter() {
    setRecentItem(null)
    setRecentQuery('')
  }

  const visibleRecent = recentItem
    ? recent.filter((r) => r.item_id === recentItem.id)
    : recentQuery.trim()
    ? recent.filter((r) => {
        const q = recentQuery.trim().toLowerCase()
        const haystack = [
          r.item?.item_code,
          r.item?.description,
          r.description,
          ...config.fields.map((f) => r[f.name]),
          config.table === 'withdrawals' && withdrawalSource(r.remarks).label, // so "auto split" / "manual" filter too
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
        return haystack.includes(q) || (noMatches.search === recentQuery.trim() && noMatches.ids.has(r.id))
      })
    : recent
  const searching = typedSearch !== '' && noMatches.search !== typedSearch

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (!item) return setMessage({ kind: 'error', text: 'Select an item first.' })
    if (!(qty > 0)) return setMessage({ kind: 'error', text: 'Quantity must be greater than 0.' })

    if (toYards) {
      // The roll's yards = the Length box (prefilled from the item, editable), converted to yards.
      const y = Number(lengthInYards(length.trim() === '' ? null : Number(length), item.length_unit))
      if (!(y > 0)) return setMessage({ kind: 'error', text: 'Enter the roll Length to send it to Yards.' })
      setBusy(true)
      setMessage(null)
      const { error } = await supabase.rpc('send_roll_to_yards', {
        p_item_id: item.item_id,
        p_yards: y,
        p_roll_no: coreNo.trim() || null,
        p_width: width.trim() === '' ? null : Number(width),
        p_entry_date: date,
        p_remarks: extra.remarks?.trim() || null,
        p_withdrawal_no: extra.withdrawal_no?.trim() || null,
        p_customer: extra.customer?.trim() || null,
      })
      setBusy(false)
      if (error) return setMessage({ kind: 'error', text: errorMessage(error) })
      setMessage({ kind: 'ok', text: `Sent 1 roll of ${item.item_code} to Yards Stock (${formatQty(y)} yd${coreNo.trim() ? `, Core No. ${coreNo.trim()}` : ''}).` })
      pickItem(null)
      setCoreNo('')
      setExtra({})
      return
    }

    setBusy(true)
    setMessage(null)
    const params: Record<string, unknown> = {
      p_item_id: item.item_id,
      p_quantity: qty,
      p_entry_date: date,
      p_width: width.trim() === '' ? null : Number(width),
      p_width_unit: item.width_unit ?? null,
      p_length: length.trim() === '' ? null : Number(length),
      p_length_unit: item.length_unit ?? null,
      p_description: description.trim() || null,
    }
    for (const f of config.fields) params[f.param] = extra[f.name]?.trim() || null

    const { error } = await supabase.rpc(config.rpc, params)
    setBusy(false)
    if (error) return setMessage({ kind: 'error', text: errorMessage(error) })

    setMessage({ kind: 'ok', text: `${config.title} saved: ${item.item_code} × ${formatQty(qty)}` })
    pickItem(null)
    setQuantity('')
    setExtra({})
  }

  function clearForm() {
    pickItem(null)
    setDate(today())
    setQuantity(toYards ? '1' : '')
    setCoreNo('')
    setExtra({})
    setMessage(null)
  }

  // Withdraw (ADMIN): the entry being edited.
  const [editingRow, setEditingRow] = useState<RecentRow | null>(null)

  async function voidEntry(row: RecentRow) {
    const reason = window.prompt(`Void this ${config.title.toLowerCase()} for ${row.item?.item_code} × ${formatQty(row.quantity)}?\nReason:`)
    if (reason === null) return
    const { error } = await supabase.rpc('void_entry', { p_reference_type: config.table, p_reference_id: row.id, p_reason: reason || null })
    if (error) setMessage({ kind: 'error', text: errorMessage(error) })
  }

  function renderExtraField(f: MovementConfig['fields'][number], n: number, className: string) {
    return (
          <label key={f.name} className={className}>
            <span className="label">{f.label}</span>
            <input
              className="input"
              {...(n === 0 ? { 'data-first-extra': true } : {})}
              {...(f.name === 'withdrawal_no' ? { list: 'job-order-suggestions', autoComplete: 'off' } : {})}
              value={extra[f.name] ?? ''}
              data-field={f.name}
              onKeyDown={(e) => {
                // Withdraw: Enter in Withdrawal No. moves on to Remarks instead of submitting the form.
                if (e.key !== 'Enter' || f.name !== 'withdrawal_no') return
                const remarks = e.currentTarget.form?.querySelector<HTMLInputElement>('[data-field="remarks"]')
                if (!remarks) return
                e.preventDefault()
                remarks.focus()
              }}
              onChange={(e) => {
                const value = e.target.value
                const next = { ...extra, [f.name]: value }
                // Picking (or typing in full) a Job Order from the Sales Orders sheet fills in its customer.
                if (f.name === 'withdrawal_no' && config.fields.some((x) => x.name === 'customer')) {
                  const match = jobOrderSuggestions.find((o) => o.jobOrder.toLowerCase() === value.trim().toLowerCase())
                  if (match?.customer) next.customer = match.customer
                  // The browser's suggestion list swallows the Enter that picks a Job Order, so move on to Remarks
                  // right when a suggestion is chosen (a pick arrives as a replacement, not typed characters).
                  if (match && isSuggestionPick(e)) {
                    const remarks = e.currentTarget.form?.querySelector<HTMLInputElement>('[data-field="remarks"]')
                    setTimeout(() => remarks?.focus(), 0)
                  }
                }
                setExtra(next)
              }}
            />
          </label>
    )
  }

  // Form pieces, laid out differently for Withdraw (two flex rows) vs Received / Beginning (grid).
  const itemField = (className: string) => (
    <div className={className}>
      <span className="label">Item</span>
      <ItemPicker value={item} onChange={pickItem} onPickedWithKeyboard={() => setTimeout(() => (toYards ? coreNoRef : quantityRef).current?.focus(), 0)} />
    </div>
  )
  const descriptionField = (className: string) => (
    <label className={className}>
      <span className="label">Description</span>
      <input className="input" value={description} onChange={(e) => setDescription(e.target.value)} />
    </label>
  )
  const coreNoField = (className: string) => (
    <label className={className}>
      <span className="label">Core No.</span>
      <input ref={coreNoRef} className="input" maxLength={10} value={coreNo} onChange={(e) => setCoreNo(e.target.value)} />
    </label>
  )
  const quantityField = (className: string) => (
    <label className={className}>
      <span className="label">Quantity {item?.uom && <span className="text-slate-400">({item.uom})</span>}</span>
      <input
        ref={quantityRef}
        className={`input ${overStock ? 'border-red-500' : ''}`}
        type="number"
        step="any"
        min="0"
        required
        readOnly={toYards}
        title={toYards ? 'Send to Yards opens one roll at a time' : undefined}
        value={quantity}
        onChange={(e) => setQuantity(e.target.value)}
        onKeyDown={(e) => {
          // Withdraw / Received: Tab from Quantity jumps straight to Withdrawal No. / MRR No. (Width/Length/Date are pre-filled).
          if (e.key !== 'Tab' || e.shiftKey || (config.table !== 'withdrawals' && config.table !== 'receipts')) return
          const next = e.currentTarget.form?.querySelector<HTMLInputElement>('[data-first-extra]')
          if (next) {
            e.preventDefault()
            next.focus()
          }
        }}
      />
      {overStock && <span className="text-xs text-red-600">More than on hand ({formatQty(item!.on_hand)})</span>}
    </label>
  )
  const widthField = (className: string) => (
    <label className={className}>
      <span className="label">Width {item?.width_unit && <span className="text-slate-400">({item.width_unit})</span>}</span>
      <input className="input" type="number" step="any" min="0" value={width} onChange={(e) => setWidth(e.target.value)} />
    </label>
  )
  const lengthField = (className: string) => (
    <label className={className}>
      <span className="label">Length {item?.length_unit && <span className="text-slate-400">({item.length_unit})</span>}</span>
      <input className="input" type="number" step="any" min="0" value={length} onChange={(e) => setLength(e.target.value)} />
    </label>
  )
  const dateField = (className: string) => (
    <label className={className}>
      <span className="label">Date</span>
      <input className="input" type="date" required value={date} onChange={(e) => setDate(e.target.value)} />
    </label>
  )
  const jobOrderList = (
    <datalist id="job-order-suggestions">
      {jobOrderSuggestions.map((o) => (
        <option key={o.jobOrder} value={o.jobOrder} label={[o.customer, o.itemId, o.quantity].filter(Boolean).join(' · ')} />
      ))}
    </datalist>
  )
  const messageText = message && <span className={`text-sm ${message.kind === 'ok' ? 'text-green-700' : 'text-red-600'}`}>{message.text}</span>
  // inlineMessage=false: the caller shows the message on its own line so a long one can't push the buttons down.
  const actions = (className: string, inlineMessage = true) => (
    <div className={className}>
      <button className="btn-primary" disabled={busy || overStock}>
        {busy ? 'Saving…' : toYards ? 'Send 1 Roll to Yards' : `Save ${config.title}`}
      </button>
      <button type="button" className="btn-secondary" onClick={clearForm} disabled={busy}>
        Clear
      </button>
      {canSendToYards && (
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={toYards} onChange={(e) => setSendToYards(e.target.checked)} />
          <span className="text-sm text-slate-700">Send to Yards</span>
        </label>
      )}
      {inlineMessage && messageText}
    </div>
  )

  return (
    <div className="space-y-6">
      {editingRow && (
        <EditWithdrawalDialog
          title={`${editingRow.item?.item_code ?? ''} · ${editingRow.entry_date}`}
          initial={toEditValues(editingRow as unknown as Record<string, unknown>, Number(editingRow.quantity))}
          showSize
          onSave={async (v) => {
            const { error } = await supabase.rpc('edit_withdrawal', editWithdrawalParams(editingRow.id, v))
            if (error) return /edit_withdrawal/.test(error.message) ? 'Run migration 0038 in Supabase first.' : errorMessage(error)
            setMessage({ kind: 'ok', text: `Updated the withdrawal of ${editingRow.item?.item_code ?? 'the item'}.` })
            loadRecent()
            return null
          }}
          onClose={() => setEditingRow(null)}
        />
      )}
      {!hideTitle && <h1 className="page-title">{config.title}</h1>}

      {canSendToYards ? (
        // Withdraw layout: Item, Description, (Core No.), Quantity, Width, Length, Date on top;
        // Withdrawal No., Customer, Remarks and the buttons underneath.
        <form onSubmit={submit} className="card p-5 space-y-4">
          <div className="flex flex-wrap items-start gap-4">
            {itemField('flex-1 min-w-64')}
            {descriptionField('flex-1 min-w-64')}
            {toYards && coreNoField('w-24')}
            {quantityField('w-44')}
            {widthField('w-44')}
            {lengthField('w-36')}
            {dateField('w-40')}
          </div>
          <div className="flex flex-wrap items-end gap-4">
            {config.fields.map((f, n) => renderExtraField(f, n, f.wide ? 'w-96' : 'w-60'))}
            {actions('flex flex-wrap items-center gap-3', false)}
          </div>
          {message && <p className="-mt-1">{messageText}</p>}
          {jobOrderList}
        </form>
      ) : config.table === 'receipts' ? (
        // Received layout: Item, Description, Quantity, Width, Length, Date, MRR No. on top;
        // Supplier, Remarks and the buttons underneath.
        <form onSubmit={submit} className="card p-5 space-y-4">
          <div className="flex flex-wrap items-start gap-4">
            {itemField('flex-1 min-w-64')}
            {descriptionField('flex-1 min-w-64')}
            {quantityField('w-32')}
            {widthField('w-32')}
            {lengthField('w-32')}
            {dateField('w-40')}
            {config.fields.slice(0, 1).map((f, n) => renderExtraField(f, n, 'w-64'))}
          </div>
          <div className="flex flex-wrap items-end gap-4">
            {config.fields.slice(1).map((f, n) => renderExtraField(f, n + 1, 'w-64'))}
            {actions('flex flex-wrap items-center gap-3', false)}
          </div>
          {message && <p className="-mt-1">{messageText}</p>}
        </form>
      ) : (
        // Beginning layout: Item, Description, Quantity, Width, Length, Notes on top;
        // Date and the buttons underneath.
        <form onSubmit={submit} className="card p-5 space-y-4">
          <div className="flex flex-wrap items-start gap-4">
            {itemField('flex-1 min-w-64')}
            {descriptionField('flex-1 min-w-64')}
            {quantityField('w-32')}
            {widthField('w-32')}
            {lengthField('w-36')}
            {config.fields.map((f, n) => renderExtraField(f, n, 'flex-1 min-w-64'))}
          </div>
          <div className="flex flex-wrap items-end gap-4">
            {dateField('w-40')}
            {actions('flex flex-wrap items-center gap-3', false)}
          </div>
          {message && <p className="-mt-1">{messageText}</p>}
        </form>
      )}

      {config.showCatalog ? (
        <div className="space-y-6">
          <div>
            <h2 className="font-semibold text-slate-700 mb-2">Items</h2>
            <p className="text-xs text-slate-400 mb-2">
              Type a Beginning quantity directly in the table — press Enter or click away to save. Changing an already-set balance
              requires a reason.
            </p>
            <ItemsCatalog editableBeginning={config.table === 'beginning_inventory'} />
          </div>
        </div>
      ) : (
        <div>
          <h2 className="font-semibold text-slate-700 mb-2">Recent entries</h2>
          <div className="mb-2 flex items-center gap-2">
            <div className="relative w-96 max-w-full">
              <input
                className={`input w-full ${recentItem ? 'font-semibold border-blue-500' : ''}`}
                placeholder={config.table === 'withdrawals' ? 'Filter by item, Withdrawal No., customer…' : 'Filter by item, code, customer…'}
                value={recentQuery}
                onChange={(e) => {
                  setRecentItem(null) // typing again goes back to a text filter
                  setRecentQuery(e.target.value)
                  setSuggestOpen(true)
                  setSuggestActive(-1)
                }}
                onFocus={() => setSuggestOpen(true)}
                onBlur={() => setTimeout(() => setSuggestOpen(false), 150)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    if (suggestOpen && itemSuggestions.length) setSuggestOpen(false)
                    else clearRecentFilter() // Esc clears too
                  } else if (e.key === 'ArrowDown' && itemSuggestions.length) {
                    e.preventDefault()
                    setSuggestOpen(true)
                    setSuggestActive((i) => Math.min(i + 1, itemSuggestions.length - 1))
                  } else if (e.key === 'ArrowUp' && itemSuggestions.length) {
                    e.preventDefault()
                    setSuggestActive((i) => Math.max(i - 1, 0))
                  } else if (e.key === 'Enter' && suggestOpen && itemSuggestions.length) {
                    e.preventDefault()
                    pickRecentItem(itemSuggestions[Math.max(suggestActive, 0)])
                  }
                }}
              />
              {suggestOpen && itemSuggestions.length > 0 && (
                <ul className="absolute z-20 mt-1 w-full max-h-72 overflow-auto rounded border border-slate-200 bg-white shadow-lg text-sm">
                  {itemSuggestions.map((o, i) => (
                    <li
                      key={o.id}
                      className={`px-3 py-1.5 cursor-pointer ${i === suggestActive ? 'bg-blue-50' : 'hover:bg-slate-50'}`}
                      onMouseDown={(e) => {
                        e.preventDefault()
                        pickRecentItem(o)
                      }}
                    >
                      <span className="font-mono font-semibold">{o.item_code}</span>
                      {o.description && o.description !== o.item_code && <span className="ml-2 text-slate-500">{o.description}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <button type="button" className="btn-secondary" disabled={!recentQuery && !recentItem} onClick={clearRecentFilter}>
              Clear
            </button>
          </div>
          <div className="card overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Item</th>
                  <th className="text-right">W</th>
                  <th>W-UM</th>
                  <th className="text-right">L</th>
                  <th>L-UM</th>
                  <th className="text-right">Qty</th>
                  {showsBalance && <th className="text-right whitespace-nowrap">Ending Bal.</th>}
                  {config.fields.map((f) => (
                    <th key={f.name}>{f.label}</th>
                  ))}
                  {showsBalance && <th>Check</th>}
                  <th />
                </tr>
              </thead>
              <tbody>
                {visibleRecent.map((r) => (
                  <tr key={r.id}>
                    <td className="whitespace-nowrap">{r.entry_date}</td>
                    <td>
                      <span className="font-mono font-semibold">{r.item?.item_code}</span>{' '}
                      <span className="text-slate-500">{r.description ?? r.item?.description}</span>
                    </td>
                    <td className="text-right">{r.width ?? r.item?.width ?? ''}</td>
                    <td>{r.width_unit ?? r.item?.width_unit ?? ''}</td>
                    <td className="text-right">{r.length ?? r.item?.length ?? ''}</td>
                    <td>{r.length_unit ?? r.item?.length_unit ?? ''}</td>
                    <td className="text-right">{formatQty(r.quantity)}</td>
                    {showsBalance && (
                      <td className="text-right font-semibold">{balances[r.id] != null ? formatQty(balances[r.id]) : ''}</td>
                    )}
                    {config.fields.map((f) => (
                      <td key={f.name} className={r.split && f.name === 'mrr_no' ? 'font-mono text-xs text-slate-500' : ''}>
                        {r.split && f.name === 'remarks' ? (
                          <SplitNote split={r.split} />
                        ) : config.table === 'withdrawals' && f.name === 'remarks' ? (
                          <WithdrawalSource remarks={r.remarks} />
                        ) : (
                          String(r[f.name] ?? '')
                        )}
                      </td>
                    ))}
                    {showsBalance && (
                      <td>
                        <CheckBadge row={r as CheckInfo} />
                      </td>
                    )}
                    <td className="text-right whitespace-nowrap no-underline">
                      {isAdmin && !r.split && config.table === 'withdrawals' && (
                        <button className="text-xs text-blue-600 underline mr-3" onClick={() => setEditingRow(r)}>
                          Edit
                        </button>
                      )}
                      {isAdmin && !r.split && (
                        <button className="text-xs text-red-600 underline" onClick={() => voidEntry(r)}>
                          Void
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {visibleRecent.length === 0 && (
                  <tr>
                    <td colSpan={8 + config.fields.length + (showsBalance ? 2 : 0)} className="text-center text-slate-400 py-6">
                      {searching ? 'Searching…' : typedSearch && noMatches.failed ? 'The search didn’t reach the database. Check the connection and type it again.' : recent.length === 0 ? 'No entries yet.' : 'No entries match that filter.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
