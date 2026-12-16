import { parseCsv } from './csv.ts'
import type { Db, RunDetail, RunResult } from './autoWithdrawals.ts'
import type { PlanItem } from './salesWithdrawals.ts'

/**
 * Automatic withdrawals from the warehouse's own log, the "WITHDRAWAL MICHAEL" tab.
 * Only item codes on the "ITEMCODE MICHAEL" tab (column A) are handled;
 * each row of the sheet is its own withdrawal, voided again when the row is deleted;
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
const BATCH_SIZE = 100
/** A withdrawal is voided once its sheet row has been gone this long (the job runs every 5 minutes). */
export const DELETED_AFTER_MINUTES = 15
/** More than this gone at once looks like a broken sheet, not deleted rows: nothing is voided. */
export const MAX_DELETED_AT_ONCE = 10
/** Google now and then serves a published sheet as it was 20+ minutes ago, so changes are checked against this many copies. */
const SHEET_COPIES = 5

const upper = (s: string) => (s ?? '').trim().toUpperCase().replace(/\s+/g, ' ')

// Columns of WITHDRAWAL MICHAEL (A = 0).
const COL = { date: 0, withdrawalNo: 1, destination: 2, sku: 3, shipment: 4, width: 6, length: 7, quantity: 9, salesOrder: 11, customer: 13, itemCode: 14 }

export interface MichaelRow {
  /** Row number in the sheet, for messages. */
  line: number
  date: string
  withdrawalNo: string
  destination: string
  sku: string
  /** Column E ("Invoice No" in the sheet): the shipment the roll came in, like FH26004. */
  shipment: string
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
      shipment: cell(r, COL.shipment).replace(/^#.*/, ''), // #N/A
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

/** Order and Withdrawal Nos. with a row still being typed (no readable date, item code or quantity): nothing of theirs counts as deleted. */
export function toUnfinishedRefs(text: string): Set<string> {
  const refs = new Set<string>()
  for (const r of parseCsv(text)) {
    const cell = (i: number) => (r[i] ?? '').trim()
    const code = cell(COL.itemCode)
    if (isoDate(cell(COL.date)) && code && !code.startsWith('#') && toNumber(cell(COL.quantity)) !== null) continue
    for (const ref of [cell(COL.salesOrder), cell(COL.withdrawalNo)]) if (ref) refs.add(upper(ref))
  }
  return refs
}

/**
 * Codes Michael writes without the roll size: the Width (column G), or "Width x Length" (G and H), picks the item.
 * The first code that's on ITEMCODE MICHAEL is used — the 0.915 m VC40WB is listed there as plain VC40WB.
 */
const WIDTH_RULES: Record<string, Record<string, string[]>> = {
  VC40YB: { '0.915': ['VC40YB_36'], '1.07': ['VC40YB_42'] },
  VC40WB: { '0.915': ['VC40WB_36', 'VC40WB'], '1.07': ['VC40WB_42'] },
  VG: { '0.915': ['VG36'], '1.07': ['VG42'] },
  SPYB: { '0.915': ['SPYB_36'], '1.07': ['SPYB'], '1.22': ['SPYB_48'] },
  // 1000 (mm) and 1 (m) are the same width.
  LAMFILM_GLOS: {
    '0.61x400': ['LAMFILM_GLOS_24'],
    '1000x500': ['LAMFILM_GLOS_39'], '1x500': ['LAMFILM_GLOS_39'],
    '1x1000': ['LAMFILM_GLOS_39X1000'], '1000x1000': ['LAMFILM_GLOS_39X1000'],
  },
}

export const hasWidthRule = (itemCode: string) => upper(itemCode) in WIDTH_RULES

/** The item code a row is withdrawn from, or why its size doesn't lead to one. `codes`: ITEMCODE MICHAEL, upper-cased; `inApp`: is it an item in the app? */
function resolveItemCode(r: MichaelRow, codes: Set<string>, inApp: (code: string) => boolean = () => false): { itemCode: string; problem: string } {
  const rule = WIDTH_RULES[upper(r.itemCode)]
  if (!rule) return { itemCode: r.itemCode, problem: '' }
  const options = rule[`${sizeKey(r.width)}x${sizeKey(r.length)}`] ?? rule[sizeKey(r.width)]
  if (!options) {
    const byLength = Object.keys(rule).some((k) => k.includes('x'))
    const width = r.width === null ? 'has no width' : byLength ? `is ${r.width} x ${r.length ?? '?'}` : `is ${r.width} wide`
    return { itemCode: r.itemCode, problem: `${r.itemCode} ${width} (row ${r.line}) — only ${Object.keys(rule).join(', ')} have an item code` }
  }
  const found = options.find((c) => codes.has(c)) ?? options.find(inApp)
  return found ? { itemCode: found, problem: '' } : { itemCode: options[0], problem: `${options[0]} isn't on ITEMCODE MICHAEL or in Items (row ${r.line})` }
}

const sizeKey = (n: number | null | undefined) => (n == null ? '' : String(Number(n)))

/** A withdrawal (not voided) already in the app. */
export interface MichaelPosted {
  id: string
  withdrawal_no: string
  item_code: string
  entry_date: string
  customer: string | null
  width: number | null
  length: number | null
  quantity: number
  remarks: string | null
  check_status: string | null
  /** Missing before migration 0045. */
  shipment?: string | null
}

const isAuto = (w: MichaelPosted) => (w.remarks ?? '').startsWith(MICHAEL_REMARK)
/** "Auto from Withdrawal Michael — W# 39087, 39090" → the slip numbers. */
const slipsOf = (w: MichaelPosted) => ((w.remarks ?? '').match(/W# (.+)$/)?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean)

const groupKey = (ref: string, itemCode: string, width: number | null, length: number | null) =>
  `${upper(ref)}|${upper(itemCode)}|${sizeKey(width)}|${sizeKey(length)}`

function groupPosted(posted: MichaelPosted[]) {
  const map = new Map<string, MichaelPosted[]>()
  for (const w of posted) {
    const key = groupKey(w.withdrawal_no, w.item_code, w.width, w.length)
    map.set(key, [...(map.get(key) ?? []), w])
  }
  return map
}

/** One row of the sheet. */
export interface MichaelLine {
  line: number
  date: string
  slip: string
  shipment: string
  quantity: number
}

/** A withdrawal that was posted as one total, and the sheet rows it's made of. */
export interface MichaelSplit {
  withdrawal: MichaelPosted
  lines: MichaelLine[]
}

/** Pairs sheet rows with withdrawals of the same order, item and size: by slip, shipment and quantity, then with less to go by. */
function matchLines(lines: MichaelLine[], withdrawals: MichaelPosted[]) {
  const done: MichaelLine[] = []
  const pairs: { line: MichaelLine; withdrawal: MichaelPosted }[] = []
  let restLines = [...lines]
  let rest = [...withdrawals].sort((a, b) => Number(isAuto(b)) - Number(isAuto(a)))
  const pair = (same: (l: MichaelLine, w: MichaelPosted) => boolean) => {
    for (const l of [...restLines]) {
      const w = rest.find((x) => Number(x.quantity) === l.quantity && same(l, x))
      if (!w) continue
      done.push(l)
      pairs.push({ line: l, withdrawal: w })
      restLines = restLines.filter((x) => x !== l)
      rest = rest.filter((x) => x !== w)
    }
  }
  const sameSlip = (l: MichaelLine, w: MichaelPosted) => (l.slip ? slipsOf(w).length === 1 && slipsOf(w)[0] === l.slip : slipsOf(w).length === 0)
  pair((l, w) => sameSlip(l, w) && l.shipment === (w.shipment ?? ''))
  pair(sameSlip)
  pair((l, w) => slipsOf(w).includes(l.slip))
  pair(() => true)

  // Posted as one total before rows were posted one by one.
  const splits: MichaelSplit[] = []
  const sum = (ls: MichaelLine[]) => round(ls.reduce((n, l) => n + l.quantity, 0))
  for (const w of [...rest]) {
    const own = restLines.filter((l) => slipsOf(w).includes(l.slip))
    const parts = [restLines, own].find((ls) => ls.length > 1 && sum(ls) === Number(w.quantity))
    if (!parts) continue
    if (isAuto(w)) splits.push({ withdrawal: w, lines: parts })
    done.push(...parts)
    restLines = restLines.filter((l) => !parts.includes(l))
    rest = rest.filter((x) => x !== w)
  }

  // Left over on both sides with the same slip (or none to go by): its quantity was changed.
  // Otherwise the row was deleted, or it's a new one.
  const related = (l: MichaelLine, w: MichaelPosted) => !isAuto(w) || !l.slip || slipsOf(w).length === 0 || slipsOf(w).includes(l.slip)
  const changed = rest.filter((w) => !isAuto(w) || restLines.some((l) => related(l, w)))
  const changedLines = restLines.filter((l) => changed.some((w) => related(l, w)))
  return {
    done,
    pairs,
    splits,
    changed,
    changedLines,
    newLines: restLines.filter((l) => !changedLines.includes(l)),
    gone: rest.filter((w) => !changed.includes(w)),
  }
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
  shipment: string
  /** Latest date among its rows. */
  date: string
  customer: string
  width: number | null
  widthUnit: string | null
  length: number | null
  lengthUnit: string | null
  /** The sheet row's quantity (the total, when its rows are shown together). */
  sheetQuantity: number
  /** The sheet's total for this order, item and size: what Clear covers. */
  total: number
  /** Already withdrawn for it. */
  posted: number
  /** Already withdrawn from this item for this order and size at the moment this row posts. */
  expected: number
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
  posted: MichaelPosted[]
  /** clearKey → what an ADMIN cleared. */
  cleared?: Map<string, MichaelClear>
  /** Also list rows whose code isn't on ITEMCODE MICHAEL, as state 'skipped'. */
  includeSkipped?: boolean
}

export interface MichaelPlan {
  rows: MichaelPlanRow[]
  /** Withdrawals to break up into one per sheet row. */
  splits: MichaelSplit[]
  /** Withdrawals whose Shipment isn't what the sheet says. */
  shipments: { id: string; shipment: string }[]
}

const round = (n: number) => Math.round(n * 1e6) / 1e6

/**
 * Each row of the sheet is its own withdrawal. Rows for one order, item and size are matched with
 * what's already withdrawn for it, and only rows without a match post. When the two can't be paired up
 * (a quantity was changed), the totals decide: more posts the difference, less is left for a person.
 */
export function buildMichaelPlan(input: MichaelPlanInput): MichaelPlan {
  const { rows, from, to, items } = input
  const posted = groupPosted(input.posted)
  const splits: MichaelSplit[] = []
  const shipments: MichaelPlan['shipments'] = []
  const cleared = input.cleared ?? new Map<string, MichaelClear>()
  const codes = new Set(input.codes.map(upper))
  const itemByCode = new Map(items.map((i) => [upper(i.item_code), i]))
  const stockLeft = new Map(items.map((i) => [i.item_id, Number(i.on_hand)]))
  const plan: MichaelPlanRow[] = []
  const groups = new Map<string, MichaelPlanRow>()
  const linesOf = new Map<string, MichaelLine[]>()
  /** Group key → the code as typed, when the width picked another one. */
  const typedCodes = new Map<string, string>()
  const isMichaels = (code: string) => codes.has(upper(code)) || hasWidthRule(code)
  // Rows that can't be added up: one unreadable row each.
  const pushSingle = (row: MichaelPlanRow, note: string) => {
    const clear = cleared.get(row.clearKey)
    if (clear) plan.push({ ...row, state: 'cleared', note: clear.note })
    else plan.push({ ...row, state: row.note || isMichaels(row.itemCode) ? 'blocked' : 'skipped', note })
  }

  const inRange = rows.filter((r) => r.date >= from && r.date <= to && (input.includeSkipped || isMichaels(r.itemCode)))
  for (const row of inRange) {
    const { itemCode, problem } = resolveItemCode(row, codes, (c) => itemByCode.has(c))
    const r = { ...row, itemCode }
    const ref = r.salesOrder || r.withdrawalNo
    const item = itemByCode.get(upper(r.itemCode)) ?? null
    const key = groupKey(ref, r.itemCode, r.width, r.length)
    const rowKey = `ROW|${r.date}|${upper(r.withdrawalNo)}|${key}|${r.quantityText}`
    const base: MichaelPlanRow = {
      key, clearKey: key,
      ref, itemCode: r.itemCode, item, shipment: r.shipment, date: r.date, customer: r.customer,
      width: r.width, widthUnit: r.widthUnit, length: r.length, lengthUnit: r.lengthUnit,
      sheetQuantity: 0, total: 0, posted: 0, expected: 0, quantity: 0, slips: r.withdrawalNo ? [r.withdrawalNo] : [], lines: [r.line],
      state: 'blocked', note: problem,
    }
    const quantity = toNumber(r.quantityText)
    if (!r.quantityText) continue // still being typed
    if (quantity === null || quantity <= 0) {
      pushSingle({ ...base, key: `line ${r.line}`, clearKey: rowKey }, `Quantity "${r.quantityText}" (row ${r.line}) — enter by hand`)
      continue
    }
    if (!ref) {
      pushSingle({ ...base, key: `line ${r.line}`, clearKey: rowKey, sheetQuantity: quantity, total: quantity }, `No Sales Order No. or Withdrawal No. (row ${r.line})`)
      continue
    }
    const line = { line: r.line, date: r.date, slip: r.withdrawalNo, shipment: r.shipment, quantity }
    linesOf.set(key, [...(linesOf.get(key) ?? []), line])
    const group = groups.get(base.key)
    if (!group) {
      groups.set(base.key, { ...base, sheetQuantity: quantity })
      if (upper(row.itemCode) !== upper(r.itemCode)) typedCodes.set(key, row.itemCode)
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
    g.total = g.sheetQuantity
    const own = posted.get(g.key) ?? []
    // Withdrawn under the typed code before it had a width rule: counts too, or it would post twice.
    const typed = typedCodes.get(g.key)
    const others = typed ? posted.get(groupKey(g.ref, typed, g.width, g.length)) ?? [] : []
    let expected = total(own)
    const alreadyIn = round(expected + total(others))
    const clear = cleared.get(g.clearKey)
    if (clear && alreadyIn !== g.sheetQuantity) {
      const same = clear.quantity === g.sheetQuantity
      plan.push({
        ...g, posted: alreadyIn, state: same ? 'cleared' : 'changed',
        note: same ? clear.note : `Cleared when the sheet said ${clear.quantity}, now ${g.sheetQuantity} — clear it again, or undo to post it`,
      })
      continue
    }
    if (!g.note && !isMichaels(g.itemCode) && !typedCodes.has(g.key)) {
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
    const lines = linesOf.get(g.key) ?? []
    const match = matchLines(lines, [...own, ...others])
    splits.push(...match.splits)
    for (const { line, withdrawal: w } of match.pairs) if (line.shipment && line.shipment !== w.shipment) shipments.push({ id: w.id, shipment: line.shipment })
    const lineRow = (l: MichaelLine) => ({ ...g, key: `${g.key}|${l.line}`, shipment: l.shipment, date: l.date, slips: l.slip ? [l.slip] : [], lines: [l.line], sheetQuantity: l.quantity })
    const post = (row: MichaelPlanRow, note: string) => {
      const left = stockLeft.get(g.item!.item_id) ?? 0
      if (row.quantity > left) {
        plan.push({ ...row, state: 'blocked', note: `Not enough stock: ${left} on hand` })
        return
      }
      stockLeft.set(g.item!.item_id, round(left - row.quantity))
      plan.push({ ...row, expected, state: 'ready', note })
      expected = round(expected + row.quantity)
    }
    for (const l of match.done) plan.push({ ...lineRow(l), posted: l.quantity, state: 'done', note: 'Already withdrawn' })
    // match.gone: deleted from the sheet, see findDeleted.
    for (const l of match.newLines) post({ ...lineRow(l), quantity: l.quantity }, '')
    if (match.changed.length === 0) continue
    const inSheet = round(match.changedLines.reduce((n, l) => n + l.quantity, 0))
    const withdrawn = total(match.changed)
    const diff = round(inSheet - withdrawn)
    const slips = [...new Set(match.changedLines.map((l) => l.slip).filter(Boolean))]
    const row = { ...g, shipment: match.changedLines[0]?.shipment ?? '', slips, sheetQuantity: inSheet, posted: withdrawn, quantity: diff }
    if (diff > 0) post(row, `Adds ${diff} to the ${withdrawn} already withdrawn`)
    else if (diff === 0) plan.push({ ...row, state: 'done', note: 'Already withdrawn' })
    else plan.push({ ...row, state: 'changed', note: `Sheet says ${inSheet}, withdrawn ${withdrawn} — void it to re-post` })
  }
  return { rows: plan, splits, shipments }
}

const total = (ws: MichaelPosted[]) => round(ws.reduce((n, w) => n + Number(w.quantity), 0))

/** A withdrawal from the sheet whose row is gone. `hold`: why it isn't voided automatically. */
export interface MichaelDeleted {
  withdrawal: MichaelPosted
  hold: string
}

/**
 * Automatic withdrawals whose row is no longer in the sheet: deleted, or its order no., item code or size was changed.
 * Looks at every row of the sheet, whatever its date, and whether or not its code is on ITEMCODE MICHAEL.
 */
export function findDeleted(input: {
  rows: MichaelRow[]
  codes: string[]
  posted: MichaelPosted[]
  unfinished: Set<string>
  from: string
  to: string
}): MichaelDeleted[] {
  const codes = new Set(input.codes.map(upper))
  const groupOf = new Map<string, string>()
  const linesOf = new Map<string, MichaelLine[]>()
  const unreadable = new Set<string>()
  for (const r of input.rows) {
    const ref = r.salesOrder || r.withdrawalNo
    const key = groupKey(ref, resolveItemCode(r, codes).itemCode, r.width, r.length)
    groupOf.set(key, key)
    const typedKey = groupKey(ref, r.itemCode, r.width, r.length)
    if (!groupOf.has(typedKey)) groupOf.set(typedKey, key)
    const quantity = toNumber(r.quantityText)
    if (quantity === null || quantity <= 0) unreadable.add(key)
    else linesOf.set(key, [...(linesOf.get(key) ?? []), { line: r.line, date: r.date, slip: r.withdrawalNo, shipment: r.shipment, quantity }])
  }

  const gone: MichaelPosted[] = []
  const groups = new Map<string, MichaelPosted[]>()
  for (const w of input.posted) {
    const key = groupOf.get(groupKey(w.withdrawal_no, w.item_code, w.width, w.length))
    if (key) groups.set(key, [...(groups.get(key) ?? []), w])
    else gone.push(w)
  }
  for (const [key, ws] of groups) {
    if (unreadable.has(key)) continue
    gone.push(...matchLines(linesOf.get(key) ?? [], ws).gone) // a changed quantity is the plan's business
  }

  return gone
    .filter((w) => isAuto(w) && w.entry_date >= input.from && w.entry_date <= input.to)
    .map((withdrawal) => {
      const typing = [withdrawal.withdrawal_no, ...slipsOf(withdrawal)].some((ref) => input.unfinished.has(upper(ref)))
      return {
        withdrawal,
        hold: withdrawal.check_status === 'verified' ? 'already Verified — void it by hand if it was cancelled' : typing ? 'a row with this number is still being typed' : '',
      }
    })
}

/** Withdrawals (not voided) with these Withdrawal Nos., plus every automatic one from Michael's sheet dated from–to. */
export async function loadMichaelPosted(db: Db, refs: string[], from: string, to: string): Promise<MichaelPosted[]> {
  const columns = '*, item:items(item_code)' // *: shipment only exists after migration 0045
  const found = new Map<string, MichaelPosted>()
  // deno-lint-ignore no-explicit-any
  const add = (data: any[] | null) => {
    for (const { item, ...w } of data ?? []) found.set(w.id, { ...w, withdrawal_no: w.withdrawal_no ?? '', item_code: item?.item_code ?? '' })
  }
  // deno-lint-ignore no-explicit-any
  const readAll = async (query: () => any) => {
    for (let start = 0; ; start += 1000) {
      const { data, error } = await query().is('voided_at', null).order('id').range(start, start + 999)
      if (error) throw new Error(error.message)
      add(data)
      if ((data ?? []).length < 1000) return
    }
  }
  const unique = [...new Set(refs.filter(Boolean))]
  for (let i = 0; i < unique.length; i += BATCH_SIZE) {
    await readAll(() => db.from('withdrawals').select(columns).in('withdrawal_no', unique.slice(i, i + BATCH_SIZE)))
  }
  await readAll(() => db.from('withdrawals').select(columns).like('remarks', `${MICHAEL_REMARK}%`).gte('entry_date', from).lte('entry_date', to))
  return [...found.values()]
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
    p_expected: p.expected,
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

const goneLabel = (w: MichaelPosted) => `${w.withdrawal_no} ${w.item_code} ${w.quantity}`

function goneDetail({ withdrawal: w }: MichaelDeleted, note: string): RunDetail {
  return { kind: 'review', date: w.entry_date, job_order: w.withdrawal_no, customer: w.customer ?? '', item: w.item_code, quantity: Number(w.quantity), unit: '', note }
}

/** Voids withdrawals whose sheet row has been gone for DELETED_AFTER_MINUTES. Until then, and when held, they're listed for review. */
async function voidDeleted(db: Db, deleted: MichaelDeleted[]): Promise<{ voided: string[]; details: RunDetail[]; problem: string }> {
  const out = { voided: [] as string[], details: [] as RunDetail[], problem: '' }
  const { data: marked, error } = await db.from('withdrawals').select('id, sheet_missing_since').not('sheet_missing_since', 'is', null).is('voided_at', null)
  if (error) return { ...out, problem: /sheet_missing_since/.test(error.message) ? 'Run migration 0044 to void withdrawals deleted from the sheet' : error.message }

  const since = new Map<string, string>()
  for (const m of marked ?? []) since.set(m.id, m.sheet_missing_since)
  const mark = async (ids: string[], value: string | null) => {
    if (ids.length === 0) return
    const { error } = await db.from('withdrawals').update({ sheet_missing_since: value }).in('id', ids)
    if (error) throw new Error(error.message)
  }
  const toVoid = deleted.filter((d) => !d.hold)
  if (toVoid.length > MAX_DELETED_AT_ONCE) {
    // The wait starts again once the sheet is back to normal.
    await mark([...since.keys()], null)
    return {
      ...out,
      details: deleted.map((d) => goneDetail(d, 'No longer in the sheet — too many at once to void automatically')),
      problem: `${toVoid.length} withdrawals are no longer in the sheet, so none were voided. Check the sheet, then void them by hand if they were cancelled.`,
    }
  }
  const ids = new Set(deleted.map((d) => d.withdrawal.id))
  await mark([...since.keys()].filter((id) => !ids.has(id)), null)
  if (deleted.length === 0) return out

  // An ADMIN's correction in the app isn't undone by the sheet.
  const { data: edits, error: editsError } = await db.from('audit_logs').select('entity_id, new_data').eq('action', 'UPDATE').in('entity_id', [...ids])
  if (editsError) throw new Error(editsError.message)
  const edited = new Set(((edits ?? []) as { entity_id: string; new_data: { reason?: string } | null }[]).filter((e) => e.new_data?.reason).map((e) => e.entity_id))

  const now = Date.now()
  // Held ones don't use up the wait.
  await mark(deleted.filter((d) => d.hold && since.has(d.withdrawal.id)).map((d) => d.withdrawal.id), null)
  await mark(toVoid.filter((d) => !since.has(d.withdrawal.id)).map((d) => d.withdrawal.id), new Date(now).toISOString())

  for (const d of deleted) {
    const w = d.withdrawal
    const hold = d.hold || (edited.has(w.id) ? 'it was edited in the app — void it by hand if it was cancelled' : '')
    const first = since.get(w.id)
    if (hold) {
      out.details.push(goneDetail(d, `No longer in the sheet, but ${hold}`))
    } else if (!first || now - new Date(first).getTime() < (DELETED_AFTER_MINUTES - 1) * 60_000) {
      out.details.push(goneDetail(d, `No longer in the sheet — voided if it's still gone after ${DELETED_AFTER_MINUTES} minutes`))
    } else {
      const { error } = await db.rpc('void_michael_withdrawal', { p_id: w.id, p_reason: 'Deleted from WITHDRAWAL MICHAEL' })
      if (error) out.details.push(goneDetail(d, `No longer in the sheet, but couldn't be voided: ${error.message}`))
      else out.voided.push(goneLabel(w))
    }
  }
  return out
}

/** Breaks withdrawals posted as one total into one per sheet row. Stock doesn't change. */
export async function splitMichaelWithdrawals(db: Db, splits: MichaelSplit[]): Promise<{ split: number; problem: string }> {
  let split = 0
  for (const { withdrawal: w, lines } of splits) {
    const p_parts = lines.map((l) => ({ quantity: l.quantity, entry_date: l.date, remarks: l.slip ? `${MICHAEL_REMARK} — W# ${l.slip}` : MICHAEL_REMARK }))
    const { error } = await db.rpc('split_michael_withdrawal', { p_id: w.id, p_parts })
    if (error) return { split, problem: /split_michael_withdrawal/.test(error.message) ? 'Run migration 0044 to show one withdrawal per sheet row' : `${w.withdrawal_no}: ${error.message}` }
    split++
  }
  return { split, problem: '' }
}

/** Copies the Shipment (column E) onto withdrawals already posted. */
async function saveShipments(db: Db, shipments: MichaelPlan['shipments']): Promise<string> {
  const ids = new Map<string, string[]>()
  for (const s of shipments) ids.set(s.shipment, [...(ids.get(s.shipment) ?? []), s.id])
  for (const [shipment, all] of ids) {
    for (let i = 0; i < all.length; i += BATCH_SIZE) {
      const { error } = await db.from('withdrawals').update({ shipment }).in('id', all.slice(i, i + BATCH_SIZE))
      if (error) return /shipment/.test(error.message) ? 'Run migration 0045 to fill in the Shipment column' : error.message
    }
  }
  return ''
}

/** A sheet row regardless of its position, which shifts between copies. */
const rowSignature = (r: MichaelRow) =>
  [r.date, r.withdrawalNo, r.sku, r.width, r.length, r.quantityText, r.salesOrder, r.itemCode].map((v) => upper(String(v ?? ''))).join('|')

/** More downloads of the sheet, without the ones identical to `first`. */
async function otherCopies(fetchText: (url: string) => Promise<string>, url: string, first: string): Promise<string[]> {
  const texts = await Promise.all(
    Array.from({ length: SHEET_COPIES - 1 }, async (_, i) => {
      await new Promise((resolve) => setTimeout(resolve, i * 300))
      return fetchText(`${url}&copy=${i + 1}`)
    }),
  )
  return [...new Set(texts)].filter((t) => t !== first)
}

/** One run of the job for Michael's sheet: adds new item codes to Items, posts every ready row, then voids what was deleted from it. */
export async function runMichaelWithdrawals(db: Db, fetchText: (url: string) => Promise<string>, today: string): Promise<RunResult> {
  const result: RunResult = { status: 'ok', posted: 0, held: 0, failed: 0, message: null }
  const s = await loadMichaelSettings(db)
  if (!s.enabled || !s.start) return { ...result, status: 'off' }
  if (today < s.start) return { ...result, status: 'waiting', message: `Starts ${s.start}` }
  if (!s.itemsUrl || !s.withdrawalsUrl) throw new Error("The ITEMCODE MICHAEL or WITHDRAWAL MICHAEL sheet link is missing")

  const [itemsText, sheetText] = await Promise.all([fetchText(s.itemsUrl), fetchText(s.withdrawalsUrl)])
  const rows = toMichaelRows(sheetText)
  const codes = toMichaelItems(itemsText)

  const { data: allItems, error: itemsError } = await db.from('items').select('item_code')
  if (itemsError) throw new Error(itemsError.message)
  const added = await addMissingItems(db, missingItemCodes(codes, allItems ?? []), toMichaelItemSizes(itemsText))

  const { data: stock, error: stockError } = await db.from('current_stock').select('*').eq('active', true)
  if (stockError) throw new Error(stockError.message)
  const refs = rows.filter((r) => r.date >= s.start! && r.date <= today).map((r) => r.salesOrder || r.withdrawalNo)
  const posted = await loadMichaelPosted(db, refs, s.start, today)
  const cleared = await loadMichaelClears(db)
  const { rows: plan, splits, shipments } = buildMichaelPlan({ rows, codes, from: s.start, to: today, items: (stock as PlanItem[]) ?? [], posted, cleared })

  let ready = plan.filter((p) => p.state === 'ready')
  const held = plan.filter((p) => p.state === 'blocked' || p.state === 'changed')
  result.held = held.length
  result.details = held.map((p) => runDetail('review', p, p.note))
  if (ready.length > MAX_POSTS_PER_RUN) {
    throw new Error(`${ready.length} rows are ready at once, so nothing was posted. Check the start date and the sheet.`)
  }

  const findIn = (text: string, copyRows: MichaelRow[]) =>
    findDeleted({ rows: copyRows, codes, posted, unfinished: toUnfinishedRefs(text), from: s.start!, to: today })
  let deleted = findIn(sheetText, rows)
  if (ready.length > 0 || deleted.length > 0) {
    // Post only rows that are in every copy, and void only what's missing from every copy.
    const rowAt = new Map(rows.map((r) => [r.line, r]))
    for (const text of await otherCopies(fetchText, s.withdrawalsUrl, sheetText)) {
      const copyRows = toMichaelRows(text)
      const signatures = new Set(copyRows.map(rowSignature))
      ready = ready.filter((p) => p.lines.every((line) => signatures.has(rowSignature(rowAt.get(line)!))))
      const missing = new Map(findIn(text, copyRows).map((d) => [d.withdrawal.id, d]))
      deleted = deleted.filter((d) => missing.has(d.withdrawal.id)).map((d) => ({ ...d, hold: d.hold || missing.get(d.withdrawal.id)!.hold }))
    }
  }

  const failures: string[] = []
  for (const p of ready) {
    const { data: id, error } = await db.rpc('post_michael_withdrawal', michaelParams(p, MICHAEL_REMARK))
    if (!error) {
      result.posted++
      if (p.shipment) shipments.push({ id, shipment: p.shipment })
    }
    else if (!error.message.startsWith('Already withdrawn')) {
      result.failed++
      failures.push(`${p.ref}: ${error.message}`)
      result.details.push(runDetail('failed', p, error.message))
    }
  }
  const shipmentProblem = await saveShipments(db, shipments)
  const split = await splitMichaelWithdrawals(db, splits)
  if (deleted.length > 0 && refs.length === 0) throw new Error(`WITHDRAWAL MICHAEL has no rows from ${s.start} on. Check the sheet.`)
  const gone = await voidDeleted(db, deleted)
  result.held += gone.details.length
  result.details.push(...gone.details)

  const notes = [
    gone.voided.length ? `Voided ${gone.voided.length} deleted from the sheet: ${gone.voided.join(', ')}` : '',
    split.split ? `Split ${split.split} into one per sheet row` : '',
    gone.problem,
    split.problem,
    shipmentProblem,
    added ? `Added ${added} item${added === 1 ? '' : 's'} from ITEMCODE MICHAEL` : '',
    ...failures.slice(0, 5),
  ].filter(Boolean)
  if (notes.length) result.message = notes.join(' · ')
  return result
}
