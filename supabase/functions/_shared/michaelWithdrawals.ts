import { parseCsv } from './csv.ts'
import type { Db, RunDetail, RunResult } from './autoWithdrawals.ts'
import type { PlanItem } from './salesWithdrawals.ts'

/**
 * Automatic withdrawals from the warehouse's own log, the "WITHDRAWAL MICHAEL" tab.
 * Only item codes on the "ITEMCODE MICHAEL" tab (column A) are handled;
 * the code in column O must be an item code in Items (or one in WIDTH_RULES, where the width picks the item). Width G, Length H and Quantity J are copied as-is.
 */
export const MICHAEL_REMARK = 'Auto from Withdrawal Michael'
export const MICHAEL_ITEMS_URL_KEY = 'michael_items_csv_url'
export const MICHAEL_WITHDRAWALS_URL_KEY = 'michael_withdrawals_csv_url'
export const MICHAEL_ENABLED_KEY = 'michael_auto_enabled'
export const MICHAEL_START_KEY = 'michael_auto_start'
export const MICHAEL_KEYS = [MICHAEL_ITEMS_URL_KEY, MICHAEL_WITHDRAWALS_URL_KEY, MICHAEL_ENABLED_KEY, MICHAEL_START_KEY]
/** Category given to items added from ITEMCODE MICHAEL. */
export const MICHAEL_CATEGORY = 'Michael'


const MAX_POSTS_PER_RUN = 100
const BATCH_SIZE = 300

const upper = (s: string) => (s ?? '').trim().toUpperCase().replace(/\s+/g, ' ')

// Columns of WITHDRAWAL MICHAEL (A = 0).
const COL = { date: 0, withdrawalNo: 1, destination: 2, sku: 3, width: 6, length: 7, quantity: 9, salesOrder: 11, customer: 13, itemCode: 14 }

export interface MichaelRow {
  /** Row number in the sheet, for messages. */
  line: number
  date: string
  withdrawalNo: string
  destination: string
  sku: string
  width: number | null
  widthUnit: string | null
  length: number | null
  lengthUnit: string | null
  quantityText: string
  salesOrder: string
  customer: string
  itemCode: string
}

export interface MichaelSettings {
  itemsUrl: string | null
  withdrawalsUrl: string | null
  enabled: boolean
  start: string | null
}

export function parseMichaelSettings(rows: { key: string; value: string }[]): MichaelSettings {
  const get = (k: string) => rows.find((r) => r.key === k)?.value || null
  return {
    itemsUrl: get(MICHAEL_ITEMS_URL_KEY),
    withdrawalsUrl: get(MICHAEL_WITHDRAWALS_URL_KEY),
    enabled: get(MICHAEL_ENABLED_KEY) === 'true',
    start: get(MICHAEL_START_KEY),
  }
}

export async function loadMichaelSettings(db: Db): Promise<MichaelSettings> {
  const { data, error } = await db.from('app_settings').select('key, value').in('key', MICHAEL_KEYS)
  if (error) throw new Error(error.message)
  return parseMichaelSettings(data ?? [])
}

/** ITEMCODE MICHAEL: the item codes in column A, under a header row. */
export function toMichaelItems(text: string): string[] {
  const seen = new Set<string>()
  const codes: string[] = []
  for (const r of parseCsv(text).slice(1)) {
    const code = (r[0] ?? '').trim()
    if (code && !seen.has(upper(code))) {
      seen.add(upper(code))
      codes.push(code)
    }
  }
  return codes
}

/** "3/11/2026" (or "2026-03-11") → "2026-03-11"; anything else → ''. */
function isoDate(value: string): string {
  const v = value.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v
  const m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  return m ? `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : ''
}

function toNumber(value: string): number | null {
  const v = value.trim().replace(/,/g, '')
  if (!v) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** Units from the SKU's size part: "…-W2-1.07M500M-…" → m, m; "24in36in" → in, in; "60cm100M" → cm, m. */
function skuUnits(sku: string): { width: string | null; length: string | null } {
  for (const part of sku.split('-')) {
    const m = part.match(/^\d*\.?\d+([a-z]+)\d*\.?\d+([a-z]+)$/i)
    if (m) return { width: m[1].toLowerCase(), length: m[2].toLowerCase() }
  }
  return { width: null, length: null }
}

export function toMichaelRows(text: string): MichaelRow[] {
  const cell = (r: string[], i: number) => (r[i] ?? '').trim()
  const rows: MichaelRow[] = []
  parseCsv(text).forEach((r, n) => {
    const date = isoDate(cell(r, COL.date))
    const itemCode = cell(r, COL.itemCode)
    if (!date || !itemCode) return // header rows, blank rows, rows still being typed
    const sku = cell(r, COL.sku)
    const units = skuUnits(sku)
    rows.push({
      line: n + 1,
      date,
      withdrawalNo: cell(r, COL.withdrawalNo),
      destination: cell(r, COL.destination),
      sku,
      width: toNumber(cell(r, COL.width)),
      widthUnit: units.width,
      length: toNumber(cell(r, COL.length)),
      lengthUnit: units.length,
      quantityText: cell(r, COL.quantity),
      salesOrder: cell(r, COL.salesOrder),
      customer: cell(r, COL.customer),
      itemCode,
    })
  })
  return rows
}

/**
 * Codes Michael writes without the roll size: the Width (column G, in metres) picks the item.
 * The first code that's on ITEMCODE MICHAEL is used — the 0.915 m VC40WB is listed there as plain VC40WB.
 */
const WIDTH_RULES: Record<string, Record<string, string[]>> = {
  VC40YB: { '0.915': ['VC40YB_36'], '1.07': ['VC40YB_42'] },
  VC40WB: { '0.915': ['VC40WB_36', 'VC40WB'], '1.07': ['VC40WB_42'] },
  VG: { '0.915': ['VG36'], '1.07': ['VG42'] },
  SPYB: { '0.915': ['SPYB_36'], '1.07': ['SPYB'], '1.22': ['SPYB_48'] },
}

export const hasWidthRule = (itemCode: string) => upper(itemCode) in WIDTH_RULES

/** The item code a row is withdrawn from, or why its width doesn't lead to one. `codes`: ITEMCODE MICHAEL, upper-cased. */
function resolveItemCode(r: MichaelRow, codes: Set<string>): { itemCode: string; problem: string } {
  const rule = WIDTH_RULES[upper(r.itemCode)]
  if (!rule) return { itemCode: r.itemCode, problem: '' }
  const options = rule[sizeKey(r.width)]
  if (!options) {
    const width = r.width === null ? 'has no width' : `is ${r.width} wide`
    return { itemCode: r.itemCode, problem: `${r.itemCode} ${width} (row ${r.line}) — only ${Object.keys(rule).join(', ')} have an item code` }
  }
  const found = options.find((c) => codes.has(c))
  return found ? { itemCode: found, problem: '' } : { itemCode: options[0], problem: `${options[0]} isn't on ITEMCODE MICHAEL (row ${r.line})` }
}

const sizeKey = (n: number | null | undefined) => (n == null ? '' : String(Number(n)))

/** Withdrawal No. + item + size → what's already withdrawn for it. */
export function michaelPostedKey(withdrawalNo: string, itemId: string, width: number | null, length: number | null) {
  return `${upper(withdrawalNo)}|${itemId}|${sizeKey(width)}|${sizeKey(length)}`
}

/** An order an ADMIN cleared: never posted. `quantity` is the sheet's total when it was cleared. */
export interface MichaelClear {
  quantity: number
  note: string
}

export interface MichaelPlanRow {
  key: string
  /** Identifies the order, item and size (or one unreadable row) in michael_clears; doesn't use line numbers, which shift. */
  clearKey: string
  /** The Sales Order No. (column L), or the Withdrawal No. (column B) when L is blank. Saved as the withdrawal's Withdrawal No. */
  ref: string
  itemCode: string
  item: PlanItem | null
  /** Latest date among its rows. */
  date: string
  customer: string
  width: number | null
  widthUnit: string | null
  length: number | null
  lengthUnit: string | null
  /** Total in the sheet for this order, item and size. */
  sheetQuantity: number
  /** Already withdrawn for it. */
  posted: number
  /** The part of `posted` under this row's own item, when that can differ. */
  expected?: number
  /** What a post adds now: sheetQuantity − posted. */
  quantity: number
  /** Withdrawal Nos. (column B) of its rows. */
  slips: string[]
  lines: number[]
  /**
   * ready = can post; blocked = can't post yet; done = already withdrawn; changed = the sheet no longer agrees with what
   * was withdrawn or cleared; cleared = an ADMIN cleared it; skipped = its code isn't on ITEMCODE MICHAEL (only with includeSkipped)
   */
  state: 'ready' | 'blocked' | 'done' | 'changed' | 'cleared' | 'skipped'
  note: string
}

export interface MichaelPlanInput {
  rows: MichaelRow[]
  codes: string[]
  from: string
  to: string
  items: PlanItem[]
  posted: Map<string, number>
  /** clearKey → what an ADMIN cleared. */
  cleared?: Map<string, MichaelClear>
  /** Also list rows whose code isn't on ITEMCODE MICHAEL, as state 'skipped'. */
  includeSkipped?: boolean
}

const round = (n: number) => Math.round(n * 1e6) / 1e6

/**
 * Michael logs each roll taken as its own row, so the rows for one order, item and size are added up
 * and compared with what's already withdrawn: only the difference posts. A roll added to the order
 * later posts on its own; a total that went down is left for a person to void and re-post.
 */
export function buildMichaelPlan(input: MichaelPlanInput): MichaelPlanRow[] {
  const { rows, from, to, items, posted } = input
  const cleared = input.cleared ?? new Map<string, MichaelClear>()
  const codes = new Set(input.codes.map(upper))
  const itemByCode = new Map(items.map((i) => [upper(i.item_code), i]))
  const stockLeft = new Map(items.map((i) => [i.item_id, Number(i.on_hand)]))
  const plan: MichaelPlanRow[] = []
  const groups = new Map<string, MichaelPlanRow>()
  /** Group key → the item of the code as typed, when the width picked another one. */
  const typedItems = new Map<string, PlanItem>()
  const isMichaels = (code: string) => codes.has(upper(code)) || hasWidthRule(code)
  // Rows that can't be added up: one unreadable row each.
  const pushSingle = (row: MichaelPlanRow, note: string) => {
    const clear = cleared.get(row.clearKey)
    if (clear) plan.push({ ...row, state: 'cleared', note: clear.note })
    else plan.push({ ...row, state: row.note || isMichaels(row.itemCode) ? 'blocked' : 'skipped', note })
  }

  const inRange = rows.filter((r) => r.date >= from && r.date <= to && (input.includeSkipped || isMichaels(r.itemCode)))
  for (const row of inRange) {
    const { itemCode, problem } = resolveItemCode(row, codes)
    const r = { ...row, itemCode }
    const ref = r.salesOrder || r.withdrawalNo
    const item = itemByCode.get(upper(r.itemCode)) ?? null
    const key = `${upper(ref)}|${upper(r.itemCode)}|${sizeKey(r.width)}|${sizeKey(r.length)}`
    const rowKey = `ROW|${r.date}|${upper(r.withdrawalNo)}|${key}|${r.quantityText}`
    const base: MichaelPlanRow = {
      key, clearKey: key,
      ref, itemCode: r.itemCode, item, date: r.date, customer: r.customer,
      width: r.width, widthUnit: r.widthUnit, length: r.length, lengthUnit: r.lengthUnit,
      sheetQuantity: 0, posted: 0, quantity: 0, slips: r.withdrawalNo ? [r.withdrawalNo] : [], lines: [r.line],
      state: 'blocked', note: problem,
    }
    const quantity = toNumber(r.quantityText)
    if (!r.quantityText) continue // still being typed
    if (quantity === null || quantity <= 0) {
      pushSingle({ ...base, key: `line ${r.line}`, clearKey: rowKey }, `Quantity "${r.quantityText}" (row ${r.line}) — enter by hand`)
      continue
    }
    if (!ref) {
      pushSingle({ ...base, key: `line ${r.line}`, clearKey: rowKey, sheetQuantity: quantity }, `No Sales Order No. or Withdrawal No. (row ${r.line})`)
      continue
    }
    const group = groups.get(base.key)
    if (!group) {
      groups.set(base.key, { ...base, sheetQuantity: quantity })
      const typed = itemByCode.get(upper(row.itemCode))
      if (typed && item && typed.item_id !== item.item_id) typedItems.set(base.key, typed)
      continue
    }
    group.sheetQuantity = round(group.sheetQuantity + quantity)
    if (r.date > group.date) group.date = r.date
    if (!group.customer) group.customer = r.customer
    if (r.withdrawalNo && !group.slips.includes(r.withdrawalNo)) group.slips.push(r.withdrawalNo)
    group.lines.push(r.line)
  }

  // Oldest first, so when stock runs short it's the later orders that wait.
  const ordered = [...groups.values()].sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref, undefined, { numeric: true }))
  for (const g of ordered) {
    const expected = g.item ? posted.get(michaelPostedKey(g.ref, g.item.item_id, g.width, g.length)) ?? 0 : 0
    // Withdrawn under the typed code before it had a width rule: counts too, or it would post twice.
    const typed = typedItems.get(g.key)
    const alreadyIn = round(expected + (typed ? posted.get(michaelPostedKey(g.ref, typed.item_id, g.width, g.length)) ?? 0 : 0))
    const clear = cleared.get(g.clearKey)
    if (clear && alreadyIn !== g.sheetQuantity) {
      const same = clear.quantity === g.sheetQuantity
      plan.push({
        ...g, posted: alreadyIn, state: same ? 'cleared' : 'changed',
        note: same ? clear.note : `Cleared when the sheet said ${clear.quantity}, now ${g.sheetQuantity} — clear it again, or undo to post it`,
      })
      continue
    }
    if (!g.note && !isMichaels(g.itemCode)) {
      plan.push({ ...g, quantity: g.sheetQuantity, state: 'skipped', note: `${g.itemCode} isn't on ITEMCODE MICHAEL` })
      continue
    }
    if (g.note) {
      plan.push({ ...g, quantity: g.sheetQuantity }) // a width with no item code
      continue
    }
    if (!g.item) {
      plan.push({ ...g, quantity: g.sheetQuantity, note: `Not added to the app's Items tab yet — click "Add missing items"` })
      continue
    }
    const done = alreadyIn
    const diff = round(g.sheetQuantity - done)
    const row = { ...g, posted: done, expected, quantity: diff }
    if (diff === 0) {
      plan.push({ ...row, state: 'done', note: 'Already withdrawn' })
      continue
    }
    if (diff < 0) {
      plan.push({ ...row, state: 'changed', note: `Sheet says ${g.sheetQuantity}, withdrawn ${done} — void it to re-post` })
      continue
    }
    const left = stockLeft.get(g.item.item_id) ?? 0
    if (diff > left) {
      plan.push({ ...row, state: 'blocked', note: `Not enough stock: ${left} on hand` })
      continue
    }
    stockLeft.set(g.item.item_id, round(left - diff))
    plan.push({ ...row, state: 'ready', note: done > 0 ? `Adds ${diff} to the ${done} already withdrawn` : '' })
  }
  return plan
}

/** Quantity already withdrawn (not voided), by michaelPostedKey, for these Withdrawal Nos. */
export async function loadMichaelPosted(db: Db, refs: string[]): Promise<Map<string, number>> {
  const done = new Map<string, number>()
  const unique = [...new Set(refs.filter(Boolean))]
  for (let i = 0; i < unique.length; i += BATCH_SIZE) {
    const { data, error } = await db
      .from('withdrawals')
      .select('withdrawal_no, item_id, width, length, quantity')
      .in('withdrawal_no', unique.slice(i, i + BATCH_SIZE))
      .is('voided_at', null)
    if (error) throw new Error(error.message)
    for (const w of data ?? []) {
      const key = michaelPostedKey(w.withdrawal_no, w.item_id, w.width, w.length)
      done.set(key, round((done.get(key) ?? 0) + Number(w.quantity)))
    }
  }
  return done
}

/** Orders an ADMIN cleared on the Michael's Sheet page, by clearKey. Empty before migration 0042. */
export async function loadMichaelClears(db: Db): Promise<Map<string, MichaelClear>> {
  const clears = new Map<string, MichaelClear>()
  for (let start = 0; ; start += 1000) {
    const { data, error } = await db
      .from('michael_clears')
      .select('clear_key, sheet_quantity, note')
      .order('clear_key')
      .range(start, start + 999)
    if (error) {
      // Before migration 0042 the table doesn't exist yet: nothing is cleared.
      if (/michael_clears/.test(error.message)) return new Map()
      throw new Error(error.message)
    }
    for (const c of data ?? []) clears.set(c.clear_key, { quantity: Number(c.sheet_quantity), note: c.note ?? '' })
    if ((data ?? []).length < 1000) return clears
  }
}

/** Arguments of post_michael_withdrawal. p_expected makes a second post of the same rows fail with "Already withdrawn". */
export function michaelParams(p: MichaelPlanRow, remark: string) {
  return {
    p_item_id: p.item!.item_id,
    p_quantity: p.quantity,
    p_expected: p.expected ?? p.posted,
    p_entry_date: p.date,
    p_withdrawal_no: p.ref,
    p_customer: p.customer || null,
    p_remarks: p.slips.length ? `${remark} — W# ${p.slips.join(', ')}` : remark,
    p_width: p.width,
    p_width_unit: p.widthUnit,
    p_length: p.length,
    p_length_unit: p.lengthUnit,
  }
}

/** Codes on ITEMCODE MICHAEL (handled here) that aren't in Items yet. */
export function missingItemCodes(codes: string[], items: { item_code: string }[]) {
  const have = new Set(items.map((i) => upper(i.item_code)))
  return codes.filter((c) => !have.has(upper(c)))
}

export interface MichaelItemSize {
  width: number | null
  width_unit: string | null
  length: number | null
  length_unit: string | null
}

/** ITEMCODE MICHAEL columns B–E: width, its unit, length, its unit (keyed by upper-cased code). */
export function toMichaelItemSizes(text: string): Map<string, MichaelItemSize> {
  const sizes = new Map<string, MichaelItemSize>()
  for (const r of parseCsv(text).slice(1)) {
    const code = upper(r[0] ?? '')
    if (!code || sizes.has(code)) continue
    const unit = (v: string | undefined) => (v ?? '').trim().toLowerCase() || null
    sizes.set(code, { width: toNumber(r[1] ?? ''), width_unit: unit(r[2]), length: toNumber(r[3] ?? ''), length_unit: unit(r[4]) })
  }
  return sizes
}

const NO_SIZE: MichaelItemSize = { width: null, width_unit: null, length: null, length_unit: null }

export async function addMissingItems(db: Db, codes: string[], sizes?: Map<string, MichaelItemSize>): Promise<number> {
  if (codes.length === 0) return 0
  const rows = codes.map((code) => ({
    item_code: code.trim().toUpperCase(),
    description: code.trim(),
    category: MICHAEL_CATEGORY,
    ...(sizes?.get(upper(code)) ?? NO_SIZE),
  }))
  const { error } = await db.from('items').insert(rows)
  if (error) throw new Error(error.message)
  return codes.length
}

/** Items already in the app with no width and no length get the size from ITEMCODE MICHAEL. Returns how many were filled. */
export async function fillMissingSizes(
  db: Db,
  items: { id: string; item_code: string; width: number | null; length: number | null }[],
  sizes: Map<string, MichaelItemSize>,
): Promise<number> {
  let n = 0
  for (const i of items) {
    const s = sizes.get(upper(i.item_code))
    if (!s || i.width != null || i.length != null || (s.width == null && s.length == null)) continue
    const { error } = await db.from('items').update(s).eq('id', i.id)
    if (error) throw new Error(`${i.item_code}: ${error.message}`)
    n++
  }
  return n
}

/**
 * From Michael's start date, his codes are withdrawn from his sheet only, so the Sales Orders
 * automation (and Apply Withdrawals) must skip orders for them. Null while his automation is off.
 */
export interface SalesHandover {
  from: string
  codes: Set<string>
}

export async function loadSalesHandover(db: Db, fetchText: (url: string) => Promise<string>): Promise<SalesHandover | null> {
  const s = await loadMichaelSettings(db)
  if (!s.enabled || !s.start || !s.itemsUrl) return null
  const items = toMichaelItems(await fetchText(s.itemsUrl))
  return { from: s.start, codes: new Set(items.map(upper)) }
}

/** Sales orders minus those Michael's sheet now handles. */
export function withoutHandedOver<T extends { itemId: string; date: string }>(orders: T[], handover: SalesHandover | null): T[] {
  if (!handover) return orders
  return orders.filter((o) => !(o.date >= handover.from && handover.codes.has(upper(o.itemId))))
}

function runDetail(kind: RunDetail['kind'], p: MichaelPlanRow, note: string): RunDetail {
  return { kind, date: p.date, job_order: p.ref, customer: p.customer, item: p.itemCode, quantity: p.quantity, unit: '', note }
}

/** One run of the job for Michael's sheet: adds new item codes to Items, then posts every ready row. */
export async function runMichaelWithdrawals(db: Db, fetchText: (url: string) => Promise<string>, today: string): Promise<RunResult> {
  const result: RunResult = { status: 'ok', posted: 0, held: 0, failed: 0, message: null }
  const s = await loadMichaelSettings(db)
  if (!s.enabled || !s.start) return { ...result, status: 'off' }
  if (today < s.start) return { ...result, status: 'waiting', message: `Starts ${s.start}` }
  if (!s.itemsUrl || !s.withdrawalsUrl) throw new Error("The ITEMCODE MICHAEL or WITHDRAWAL MICHAEL sheet link is missing")

  const [itemsText, rows] = await Promise.all([fetchText(s.itemsUrl), fetchText(s.withdrawalsUrl).then(toMichaelRows)])
  const codes = toMichaelItems(itemsText)

  const { data: allItems, error: itemsError } = await db.from('items').select('item_code')
  if (itemsError) throw new Error(itemsError.message)
  const added = await addMissingItems(db, missingItemCodes(codes, allItems ?? []), toMichaelItemSizes(itemsText))

  const { data: stock, error: stockError } = await db.from('current_stock').select('*').eq('active', true)
  if (stockError) throw new Error(stockError.message)
  const refs = rows.filter((r) => r.date >= s.start! && r.date <= today).map((r) => r.salesOrder || r.withdrawalNo)
  const posted = await loadMichaelPosted(db, refs)
  const cleared = await loadMichaelClears(db)
  const plan = buildMichaelPlan({ rows, codes, from: s.start, to: today, items: (stock as PlanItem[]) ?? [], posted, cleared })

  const ready = plan.filter((p) => p.state === 'ready')
  const held = plan.filter((p) => p.state === 'blocked' || p.state === 'changed')
  result.held = held.length
  result.details = held.map((p) => runDetail('review', p, p.note))
  if (ready.length > MAX_POSTS_PER_RUN) {
    throw new Error(`${ready.length} rows are ready at once, so nothing was posted. Check the start date and the sheet.`)
  }

  const failures: string[] = []
  for (const p of ready) {
    const { error } = await db.rpc('post_michael_withdrawal', michaelParams(p, MICHAEL_REMARK))
    if (!error) result.posted++
    else if (!error.message.startsWith('Already withdrawn')) {
      result.failed++
      failures.push(`${p.ref}: ${error.message}`)
      result.details.push(runDetail('failed', p, error.message))
    }
  }
  const notes = [added ? `Added ${added} item${added === 1 ? '' : 's'} from ITEMCODE MICHAEL` : '', ...failures.slice(0, 5)].filter(Boolean)
  if (notes.length) result.message = notes.join(' · ')
  return result
}
