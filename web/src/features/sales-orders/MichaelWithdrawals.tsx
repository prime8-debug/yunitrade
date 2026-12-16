import { useCallback, useEffect, useMemo, useState } from 'react'
import { useKeptState } from '../../lib/useKeptState'
import { errorMessage, supabase } from '../../lib/supabase'
import { formatQty, type StockRow } from '../../lib/types'
import { useRealtime } from '../../lib/useRealtime'
import type { RunDetail } from '../../../../supabase/functions/_shared/autoWithdrawals.ts'
import {
  MICHAEL_ENABLED_KEY,
  MICHAEL_ITEMS_URL_KEY,
  MICHAEL_REMARK,
  MICHAEL_START_KEY,
  MICHAEL_WITHDRAWALS_URL_KEY,
  addMissingItems,
  fillMissingSizes,
  hasWidthRule,
  toMichaelItemSizes,
  type MichaelItemSize,
  buildMichaelPlan,
  loadMichaelPosted,
  loadMichaelSettings,
  michaelParams,
  missingItemCodes,
  toMichaelItems,
  toMichaelRows,
  type MichaelPlanRow,
  type MichaelRow,
  type MichaelSettings,
} from '../../../../supabase/functions/_shared/michaelWithdrawals.ts'

const today = () => new Date().toLocaleDateString('en-CA')
const CSV_LINK = /^https:\/\/docs\.google\.com\/spreadsheets\/.+output=csv/
const STALE_MINUTES = 15

const STATE_STYLE: Record<MichaelPlanRow['state'], string> = {
  ready: 'text-green-700',
  blocked: 'text-red-600',
  done: 'text-slate-400',
  changed: 'text-red-600',
}

interface Run {
  id: number
  ran_at: string
  status: 'off' | 'waiting' | 'ok' | 'error'
  posted: number
  held: number
  failed: number
  message: string | null
  details: RunDetail[] | null
}

interface Post {
  id: string
  entry_date: string
  quantity: number
  withdrawal_no: string
  customer: string | null
  width: number | null
  width_unit: string | null
  length: number | null
  length_unit: string | null
  remarks: string | null
  item: { item_code: string } | null
}

async function fetchText(url: string) {
  const res = await fetch(url, { cache: 'no-store' })
  if (!res.ok) throw new Error(`Google Sheets returned ${res.status} — is the sheet still published to the web?`)
  return res.text()
}

const size = (w: number | null, wu: string | null, l: number | null, lu: string | null) =>
  [w != null ? `${w}${wu ? ` ${wu}` : ''}` : '', l != null ? `${l}${lu ? ` ${lu}` : ''}` : ''].filter(Boolean).join(' × ')

/**
 * ADMIN-only: withdrawals from the warehouse's WITHDRAWAL MICHAEL sheet, for the item codes on
 * ITEMCODE MICHAEL. Same idea as the Sales Orders automation: what matches posts on its own every 5 minutes.
 */
type ItemSizeRow = { id: string; item_code: string; width: number | null; length: number | null }

export function MichaelWithdrawals() {
  const [settings, setSettings] = useState<MichaelSettings | null>(null)
  const [itemsUrl, setItemsUrl] = useState('')
  const [withdrawalsUrl, setWithdrawalsUrl] = useState('')
  const [editingLinks, setEditingLinks] = useState(false)
  const [start, setStart] = useState('')

  const [itemList, setItemList] = useState<string[]>([])
  const [rows, setRows] = useState<MichaelRow[]>([])
  const [items, setItems] = useState<StockRow[]>([])
  const [allItemCodes, setAllItemCodes] = useState<ItemSizeRow[]>([])
  const [sizes, setSizes] = useState<Map<string, MichaelItemSize>>(new Map())
  const [posted, setPosted] = useState<Map<string, number>>(new Map())
  const [from, setFrom] = useKeptState('michael.from', today)
  const [hideDone, setHideDone] = useKeptState('michael.hideDone', true)
  const [runs, setRuns] = useState<Run[]>([])
  const [openRun, setOpenRun] = useState<number | null>(null)
  const [posts, setPosts] = useState<Post[]>([])

  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  const loadSettings = useCallback(async () => {
    try {
      const s = await loadMichaelSettings(supabase)
      setSettings(s)
      setItemsUrl(s.itemsUrl ?? '')
      setWithdrawalsUrl(s.withdrawalsUrl ?? '')
      setStart(s.start ?? '')
      if (s.start && s.start < today()) setFrom(s.start)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])
  useEffect(() => {
    loadSettings()
  }, [loadSettings])

  const loadActivity = useCallback(async () => {
    const [runRes, postRes] = await Promise.all([
      supabase.from('auto_withdrawal_runs').select('*').eq('source', 'michael').order('ran_at', { ascending: false }).limit(10),
      supabase
        .from('withdrawals')
        .select('id, entry_date, quantity, withdrawal_no, customer, width, width_unit, length, length_unit, remarks, item:items(item_code)')
        .like('remarks', `${MICHAEL_REMARK}%`)
        .is('voided_at', null)
        .order('created_at', { ascending: false })
        .limit(30),
    ])
    if (runRes.error && /source/i.test(runRes.error.message)) return setError('Run migration 0035_michael_withdrawals.sql in the Supabase SQL editor first.')
    const failed = runRes.error ?? postRes.error
    if (failed) return setError(errorMessage(failed))
    setRuns((runRes.data as Run[]) ?? [])
    setPosts((postRes.data as unknown as Post[]) ?? [])
  }, [])
  useEffect(() => {
    loadActivity()
  }, [loadActivity])

  const codes = itemList

  const loadSheets = useCallback(async () => {
    if (!settings?.itemsUrl || !settings.withdrawalsUrl) return
    setLoading(true)
    try {
      const [nextItems, nextRows] = await Promise.all([fetchText(settings.itemsUrl), fetchText(settings.withdrawalsUrl).then(toMichaelRows)])
      const [stockRes, codeRes] = await Promise.all([
        supabase.from('current_stock').select('*').eq('active', true),
        supabase.from('items').select('id, item_code, width, length'),
      ])
      if (stockRes.error || codeRes.error) throw new Error(errorMessage(stockRes.error ?? codeRes.error))
      const refs = nextRows.filter((r) => r.date >= from && r.date <= today()).map((r) => r.salesOrder || r.withdrawalNo)
      setPosted(await loadMichaelPosted(supabase, refs))
      setItemList(toMichaelItems(nextItems))
      setSizes(toMichaelItemSizes(nextItems))
      setRows(nextRows)
      setItems((stockRes.data as StockRow[]) ?? [])
      setAllItemCodes((codeRes.data as ItemSizeRow[]) ?? [])
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [settings, from])
  useEffect(() => {
    loadSheets()
  }, [loadSheets])
  useRealtime(['withdrawals'], loadActivity)

  const plan = useMemo(() => buildMichaelPlan({ rows, codes, from, to: today(), items, posted }), [rows, codes, from, items, posted])
  const missing = useMemo(() => (allItemCodes.length ? missingItemCodes(codes, allItemCodes) : []), [codes, allItemCodes])
  const unsized = useMemo(() => {
    const mine = new Set(codes.map((c) => c.trim().toUpperCase()))
    return allItemCodes.filter((i) => {
      const s = sizes.get(i.item_code.trim().toUpperCase())
      return mine.has(i.item_code.trim().toUpperCase()) && i.width == null && i.length == null && s != null && (s.width != null || s.length != null)
    })
  }, [codes, allItemCodes, sizes])
  const toPost = plan.filter((p) => p.state === 'ready')
  const count = (state: MichaelPlanRow['state']) => plan.filter((p) => p.state === state).length
  const shown = hideDone ? plan.filter((p) => p.state !== 'done') : plan
  const unknownCodes = useMemo(() => {
    const known = new Set(itemList.map((c) => c.trim().toUpperCase()))
    const found = new Map<string, number>()
    for (const r of rows) {
      if (r.date < from || known.has(r.itemCode.trim().toUpperCase()) || hasWidthRule(r.itemCode)) continue
      found.set(r.itemCode, (found.get(r.itemCode) ?? 0) + 1)
    }
    return [...found]
  }, [rows, itemList, settings, from])

  async function upsert(values: Record<string, string>) {
    const updated_at = new Date().toISOString()
    const { error } = await supabase.from('app_settings').upsert(Object.entries(values).map(([key, value]) => ({ key, value, updated_at })))
    if (error) throw new Error(errorMessage(error))
  }

  async function run(action: () => Promise<string | void>) {
    setBusy(true)
    setMessage(null)
    try {
      const text = await action()
      setError(null)
      if (text) setMessage(text)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const saveLinks = () =>
    run(async () => {
      if (!CSV_LINK.test(itemsUrl.trim()) || !CSV_LINK.test(withdrawalsUrl.trim())) {
        throw new Error('Paste both links from File → Share → Publish to web, with the format set to CSV (they end in output=csv).')
      }
      await upsert({ [MICHAEL_ITEMS_URL_KEY]: itemsUrl.trim(), [MICHAEL_WITHDRAWALS_URL_KEY]: withdrawalsUrl.trim() })
      setEditingLinks(false)
      await loadSettings()
      return 'Links saved.'
    })

  const toggle = (on: boolean) =>
    run(async () => {
      if (on && !start) throw new Error('Choose a start date first.')
      if (on && !window.confirm(`Turn on automatic withdrawals from WITHDRAWAL MICHAEL for rows dated ${start} onward?\n\nThey reduce stock with no review, and from ${start} the Sales Orders automation stops withdrawing Michael's item codes.`)) return
      await upsert({ [MICHAEL_START_KEY]: start, [MICHAEL_ENABLED_KEY]: String(on) })
      await loadSettings()
      return on ? `On: rows dated ${start} onward post automatically.` : "Michael's automatic withdrawals are off. Sales Orders handles his codes again."
    })

  const addItems = () =>
    run(async () => {
      const parts = [missing.length ? `add ${missing.length} item codes` : '', unsized.length ? `fill in the size of ${unsized.length} existing items` : ''].filter(Boolean)
      if (!window.confirm(`From ITEMCODE MICHAEL (width B, length D): ${parts.join(' and ')} in Items?`)) return
      const n = await addMissingItems(supabase, missing, sizes)
      const f = await fillMissingSizes(supabase, unsized, sizes)
      await loadSheets()
      return `Added ${n} items (category "Michael") and filled the size of ${f}. Enter Beginning stock for new items so withdrawals can post.`
    })

  const postReady = () =>
    run(async () => {
      if (!window.confirm(`Post ${toPost.length} withdrawal${toPost.length === 1 ? '' : 's'} from WITHDRAWAL MICHAEL now?`)) return
      const failures: string[] = []
      let ok = 0
      for (const p of toPost) {
        const { error } = await supabase.rpc('post_michael_withdrawal', michaelParams(p, MICHAEL_REMARK))
        if (!error) ok++
        else if (!error.message.startsWith('Already withdrawn')) failures.push(`${p.ref} ${p.itemCode}: ${errorMessage(error)}`)
      }
      await loadSheets()
      if (failures.length) throw new Error(`Posted ${ok}. ${failures.length} failed — ${failures.slice(0, 3).join(' · ')}`)
      return `Posted ${ok}.`
    })

  if (!settings) return <p className="text-slate-500">{error ?? 'Loading…'}</p>

  const needLinks = !settings.itemsUrl || !settings.withdrawalsUrl
  const lastRun = runs[0]
  const stale = !lastRun || Date.now() - new Date(lastRun.ran_at).getTime() > STALE_MINUTES * 60_000
  const runDetails = runs.find((r) => r.id === openRun)?.details ?? []

  return (
    <div className="space-y-6">
      {(needLinks || editingLinks) && (
        <section className="card p-5 space-y-3 max-w-3xl">
          <h2 className="font-semibold">Sheet links</h2>
          <p className="text-sm text-slate-600">
            In Google Sheets: <b>File → Share → Publish to web</b>, pick the tab, choose <b>Comma-separated values (.csv)</b> and paste the link.
            They're stored ADMIN-only, never in the app's code.
          </p>
          <label className="block">
            <span className="label">ITEMCODE MICHAEL (item codes in column A)</span>
            <input className="input font-mono text-xs" value={itemsUrl} onChange={(e) => setItemsUrl(e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/e/…/pub?…output=csv" />
          </label>
          <label className="block">
            <span className="label">WITHDRAWAL MICHAEL (item code in column O)</span>
            <input className="input font-mono text-xs" value={withdrawalsUrl} onChange={(e) => setWithdrawalsUrl(e.target.value)} placeholder="https://docs.google.com/spreadsheets/d/e/…/pub?…output=csv" />
          </label>
          <div className="flex gap-3">
            <button className="btn-primary" disabled={busy} onClick={saveLinks}>
              Save links
            </button>
            {!needLinks && (
              <button className="btn-secondary" onClick={() => setEditingLinks(false)}>
                Cancel
              </button>
            )}
          </div>
        </section>
      )}

      <section className="card p-5 space-y-3 max-w-3xl">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold">Automatic withdrawals from WITHDRAWAL MICHAEL</h2>
          {!needLinks && !editingLinks && (
            <button className="text-xs text-blue-600 underline" onClick={() => setEditingLinks(true)}>
              Change sheet links
            </button>
          )}
        </div>
        {settings.enabled && <p className="text-xs text-slate-400">To change the start date, turn this off first.</p>}
        <div className="flex flex-wrap items-end gap-3">
          <label>
            <span className="label">Start date</span>
            <input className="input w-44" type="date" value={start} disabled={settings.enabled} onChange={(e) => setStart(e.target.value)} />
          </label>
          <button className={settings.enabled ? 'btn-secondary' : 'btn-primary'} disabled={busy || needLinks} onClick={() => toggle(!settings.enabled)}>
            {settings.enabled ? 'Turn off' : 'Turn on'}
          </button>
          <span className={`text-sm pb-2 ${settings.enabled ? 'text-green-700' : 'text-slate-500'}`}>{settings.enabled ? 'On' : 'Off'}</span>
        </div>
        <p className="text-sm text-slate-600">
          Every row whose item code (column O) is on ITEMCODE MICHAEL is withdrawn from that item, with the Width (G), Length (H) and
          Quantity (J) from the sheet, under its Sales Order No. (L), or Withdrawal No. (B) when L is blank. Rows for the same order, item and
          size are added up, so a roll added later posts on its own. Rows short of stock post once stock arrives. From the start date, the
          Sales Orders automation leaves Michael's codes alone.
        </p>
        <p className="text-sm text-slate-600">
          VC40YB, VG and VC40WB are tagged by roll width (G): 0.915 goes to VC40YB_36, VG36 and VC40WB; 1.07 goes to VC40YB_42, VG42 and
          VC40WB_42. Any other width needs attention.
        </p>
        {settings.enabled &&
          (stale ? (
            <p className="text-sm text-red-600">
              The automatic job {lastRun ? `last ran ${new Date(lastRun.ran_at).toLocaleString()}` : "hasn't run yet"}. It should run every 5 minutes —
              redeploy the auto-withdrawals function.
            </p>
          ) : (
            <p className="text-xs text-slate-400">Last run {new Date(lastRun.ran_at).toLocaleString()}</p>
          ))}
      </section>

      {error && <p className="text-sm text-red-600">{error}</p>}
      {message && <p className="text-sm text-green-700">{message}</p>}

      {!needLinks && (
        <section className="space-y-3">
          <div className="flex flex-wrap items-end gap-3">
            <h2 className="font-semibold mr-auto">What the sheet would withdraw</h2>
            <label>
              <span className="label">From</span>
              <input className="input w-44" type="date" value={from} max={today()} onChange={(e) => setFrom(e.target.value)} />
            </label>
            <label className="flex items-center gap-1 text-sm text-slate-600 pb-2">
              <input type="checkbox" checked={hideDone} onChange={(e) => setHideDone(e.target.checked)} />
              Hide already withdrawn
            </label>
            <button className="btn-secondary" disabled={loading} onClick={loadSheets}>
              {loading ? 'Loading…' : 'Refresh'}
            </button>
            <button className="btn-primary" disabled={busy || loading || toPost.length === 0} onClick={postReady}>
              Post ready now ({toPost.length})
            </button>
          </div>

          <p className="text-sm text-slate-600">
            {codes.length} item codes from ITEMCODE MICHAEL ·{' '}
            <span className="text-green-700">{count('ready')} ready</span> · <span className="text-red-600">{count('blocked') + count('changed')} need attention</span> ·{' '}
            {count('done')} already withdrawn
          </p>

          {(missing.length > 0 || unsized.length > 0) && (
            <div className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 flex flex-wrap items-center gap-3">
              <span>
                {missing.length > 0 && (<>{missing.length} item codes from ITEMCODE MICHAEL haven't been added to the app's Items tab yet ({missing.slice(0, 6).join(', ')}
                {missing.length > 6 ? '…' : ''}). The automation adds them on its next run, or add them now. </>)}
                {unsized.length > 0 && `${unsized.length} items already in Items have no size yet (${unsized.slice(0, 4).map((i) => i.item_code).join(', ')}${unsized.length > 4 ? '…' : ''}).`}
              </span>
              <button className="btn-secondary" disabled={busy} onClick={addItems}>
                {missing.length > 0 ? `Add missing items (${missing.length})` : 'Fill in sizes'}
              </button>
            </div>
          )}
          {unknownCodes.length > 0 && (
            <p className="text-xs text-slate-500">
              Skipped — item codes in WITHDRAWAL MICHAEL that aren't on ITEMCODE MICHAEL:{' '}
              {unknownCodes.map(([c, n]) => `${c || '(blank)'} (${n})`).join(', ')}
            </p>
          )}

          <div className="card overflow-x-auto">
            <table className="table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Sales Order / W#</th>
                  <th>Customer</th>
                  <th>Item Code</th>
                  <th>Size</th>
                  <th className="text-right">Sheet</th>
                  <th className="text-right">Withdrawn</th>
                  <th className="text-right">To post</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((p) => (
                  <tr key={p.key}>
                    <td className="whitespace-nowrap">{p.date}</td>
                    <td className="font-mono font-semibold whitespace-nowrap">
                      {p.ref}
                      {p.slips.length > 0 && p.slips[0] !== p.ref && <div className="text-[11px] font-normal text-slate-400">W# {p.slips.join(', ')}</div>}
                    </td>
                    <td>{p.customer}</td>
                    <td className="font-mono whitespace-nowrap">{p.itemCode}</td>
                    <td className="whitespace-nowrap">{size(p.width, p.widthUnit, p.length, p.lengthUnit)}</td>
                    <td className="text-right">{formatQty(p.sheetQuantity)}</td>
                    <td className="text-right text-slate-500">{p.posted ? formatQty(p.posted) : ''}</td>
                    <td className="text-right font-semibold">{p.state === 'ready' || p.state === 'blocked' ? formatQty(p.quantity) : ''}</td>
                    <td className={`text-sm ${STATE_STYLE[p.state]}`}>{p.note || (p.state === 'ready' ? 'Ready' : '')}</td>
                  </tr>
                ))}
                {shown.length === 0 && (
                  <tr>
                    <td colSpan={9} className="text-center text-slate-400 py-6">
                      {loading ? 'Loading…' : plan.length ? 'Everything from this date is withdrawn.' : 'No rows for Michael’s item codes from this date.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section>
        <h2 className="font-semibold mb-2">Recent runs</h2>
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Result</th>
                <th className="text-right">Posted</th>
                <th className="text-right">Needs attention</th>
                <th className="text-right">Failed</th>
                <th>Message</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td className="whitespace-nowrap">{new Date(r.ran_at).toLocaleString()}</td>
                  <td className={r.status === 'error' ? 'text-red-600' : ''}>{r.status}</td>
                  <td className="text-right">{r.posted}</td>
                  <td className="text-right">
                    {r.held + r.failed > 0 ? (
                      <button className="text-blue-600 underline" onClick={() => setOpenRun(openRun === r.id ? null : r.id)}>
                        {r.held}
                      </button>
                    ) : (
                      r.held
                    )}
                  </td>
                  <td className="text-right">{r.failed}</td>
                  <td className="text-sm">{r.message}</td>
                </tr>
              ))}
              {runs.length === 0 && (
                <tr>
                  <td colSpan={6} className="text-center text-slate-400 py-6">
                    No runs yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {openRun !== null && (
          <div className="card overflow-x-auto mt-3">
            <table className="table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Sales Order / W#</th>
                  <th>Customer</th>
                  <th>Item Code</th>
                  <th className="text-right">Quantity</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {runDetails.map((d, i) => (
                  <tr key={i}>
                    <td className="whitespace-nowrap">{d.date}</td>
                    <td className="font-mono whitespace-nowrap">{d.job_order}</td>
                    <td>{d.customer}</td>
                    <td className="font-mono whitespace-nowrap">{d.item}</td>
                    <td className="text-right">{formatQty(d.quantity)}</td>
                    <td className="text-sm text-red-600">{d.note}</td>
                  </tr>
                ))}
                {runDetails.length === 0 && (
                  <tr>
                    <td colSpan={6} className="text-center text-slate-400 py-6">
                      Details are kept for one day.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section>
        <h2 className="font-semibold mb-2">Recent withdrawals from Michael's sheet</h2>
        <div className="card overflow-x-auto">
          <table className="table">
            <thead>
              <tr>
                <th>Date</th>
                <th>Sales Order / W#</th>
                <th>Item</th>
                <th>Size</th>
                <th className="text-right">Quantity</th>
                <th>Customer</th>
              </tr>
            </thead>
            <tbody>
              {posts.map((p) => (
                <tr key={p.id}>
                  <td className="whitespace-nowrap">{p.entry_date}</td>
                  <td className="font-mono font-semibold whitespace-nowrap">{p.withdrawal_no}</td>
                  <td className="font-mono whitespace-nowrap">{p.item?.item_code}</td>
                  <td className="whitespace-nowrap">{size(p.width, p.width_unit, p.length, p.length_unit)}</td>
                  <td className="text-right">{formatQty(p.quantity)}</td>
                  <td>{p.customer}</td>
                </tr>
              ))}
              {posts.length === 0 && (
                <tr>
                  <td colSpan={6} className="text-center text-slate-400 py-6">
                    None yet.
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
