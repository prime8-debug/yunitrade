import { parseCsv } from './csv.ts'
import type { OrderRow } from './salesSheet.ts'

/** One row of the "ITEMCODE V2 SBASE" lookup tab: a sheet Item ID + size → our item code. */
export interface LookupRow {
  itemId: string
  description: string
  width: number | null
  length: number | null
  itemCode: string
}

/** The columns of current_stock used here. */
export interface PlanItem {
  item_id: string
  item_code: string
  description: string
  width: number | null
  width_unit: string | null
  length: number | null
  length_unit: string | null
  on_hand: number
}

export interface YardsRoll {
  roll_id: string
  roll_no: string | null
  item_id: string
  item_code: string
  active: boolean
  remaining_yards: number
}

export interface PlanRow {
  order: OrderRow
  /** ready = can post; input = waiting on a choice; blocked = can't post; done = already withdrawn; changed = sheet no longer matches the withdrawal */
  state: 'ready' | 'input' | 'blocked' | 'done' | 'changed'
  note: string
  target: 'stock' | 'yards'
  candidates: string[]
  item: PlanItem | null
  roll: YardsRoll | null
  quantity: number
  /** Cleared by an ADMIN in Apply Withdrawals: settled another way, never posted. */
  cleared?: boolean
  /** A roll/PC order the warehouse filled from Yards Stock instead (Yards withdrawals under its Job Order). */
  viaYards?: boolean
  /**
   * Set when `item` is short of stock and a wider roll of the same product is split for it,
   * e.g. 1 × 3431-EGP-YEL-48 → 2 × 3431-EGP-YEL-24: the customer gets `quantity`, the rest
   * goes into stock. Posted with post_sales_order_split instead of a plain withdrawal.
   */
  split?: { source: PlanItem; sourceQuantity: number; produced: number }
}

export interface PlanInput {
  orders: OrderRow[]
  lookup: LookupRow[]
  /** First and last sales order date to include (YYYY-MM-DD). */
  from: string
  to: string
  items: PlanItem[]
  rolls: YardsRoll[]
  /** "JOBORDER|item_id" → quantity on live withdrawals */
  withdrawn: Map<string, number>
  /** clearKey(jobOrder, Item ID) → note, for lines an ADMIN cleared (settled another way). */
  cleared?: Map<string, string>
  itemChoice: Record<string, string>
  coreChoice: Record<string, string>
  excluded: Set<string>
  /** Sheet Item IDs tagged in "Size Exceptions": withdrawn even with no size or a size not on the lookup. */
  sizeExceptions?: Set<string>
}

/** The "Size Exceptions" setting (a JSON list of sheet Item IDs) → a set of upper-cased Item IDs. */
export function parseSizeExceptions(value: string | null | undefined): Set<string> {
  try {
    const list = JSON.parse(value || '[]')
    return new Set(Array.isArray(list) ? list.map((s) => upper(String(s))).filter(Boolean) : [])
  } catch {
    return new Set()
  }
}

const APPLIED_STATUSES = new Set(['DELIVERY', 'PICK-UP', 'WAITING'])

/** Sheet Item IDs that can still be withdrawn when sales leaves the width and length blank. */
const NO_SIZE_ITEM_IDS = /^(SR|NR)_|^DTF$/

/**
 * MAGNET: sales writes the 24 in roll as 24 or 24.4 in. A whole roll (24 × 30 M, Unit ROLLS) is
 * withdrawn like any roll; an order with no length is a cut under 30 m, so it waits for a Core No.
 * and comes off that roll's yards like a Yards order, by its Quantity (column L).
 */
const MAGNET_ITEM_IDS = /^MAGNET/
const MAGNET_WIDTH_SLACK = 0.5

const upper = (s: string) => s.trim().toUpperCase().replace(/\s+/g, ' ')

/** "48", "0.375", "3/8" and "1-1/4" → a number; blank or anything else → null. */
export function parseSize(value: string): number | null {
  const v = value.trim()
  if (!v) return null
  const fraction = v.match(/^(?:(\d+)[-\s])?(\d+)\/(\d+)$/)
  if (fraction) {
    const [, whole, top, bottom] = fraction
    return Number(bottom) ? Number(whole ?? 0) + Number(top) / Number(bottom) : null
  }
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** Key of a cleared sales order line: the sheet's Job Order and Item ID. */
export function clearKey(jobOrder: string, itemId: string) {
  return `${upper(jobOrder)}|${upper(itemId)}`
}

export function withdrawnKey(jobOrder: string, itemId: string) {
  return `${upper(jobOrder)}|${itemId}`
}

/** In the withdrawn map: the part of withdrawnKey(jobOrder, itemId) that came out of Yards Stock. */
export function yardsWithdrawnKey(jobOrder: string, itemId: string) {
  return `YARDS|${withdrawnKey(jobOrder, itemId)}`
}

export function toLookup(text: string): LookupRow[] {
  const [headers = [], ...rows] = parseCsv(text)
  // WIDTH / LENGTH appear twice in this tab: C, D are the ones to match, and they come first.
  const col = (name: string) => {
    const i = headers.findIndex((h) => h.trim().toLowerCase() === name.toLowerCase())
    if (i === -1) throw new Error(`The lookup sheet has no "${name}" column — was it renamed or moved?`)
    return i
  }
  const idx = {
    itemId: col('ITEMCODE'),
    description: col('ITEM DESCRIPTION'),
    width: col('WIDTH'),
    length: col('LENGTH'),
    itemCode: col('ITEMCODE IN FRONTEND'),
  }
  const cell = (r: string[], i: number) => (r[i] ?? '').trim()
  return rows
    .filter((r) => cell(r, idx.itemId))
    .map((r) => ({
      itemId: cell(r, idx.itemId),
      description: cell(r, idx.description),
      width: parseSize(cell(r, idx.width)),
      length: parseSize(cell(r, idx.length)),
      itemCode: cell(r, idx.itemCode),
    }))
}

type Match =
  | { kind: 'stock' | 'yards'; candidates: string[]; quantity: number }
  | { kind: 'manual'; note: string; quantity: number }

/**
 * Applies the lookup rules to one sales order. Returns null for orders that aren't ours to
 * apply: Item IDs not on the lookup tab, and cancelled orders.
 * `sizeException` (tagged in "Size Exceptions") lets the order through when it has no size or a size
 * that isn't on the lookup: it's matched by description, else to the Item ID's item code(s).
 */
export function matchOrder(order: OrderRow, lookup: LookupRow[], sizeException = false): Match | null {
  const id = upper(order.itemId)
  const rows = lookup.filter((l) => upper(l.itemId) === id)
  if (rows.length === 0) return null

  const status = upper(order.status ?? '')
  if (status === 'CANCELLED') return null
  const quantity = Number((order.quantity ?? '').replace(/,/g, ''))
  const manual = (note: string): Match => ({ kind: 'manual', note, quantity })
  if (!status) return manual('Sales order has no status')
  if (!APPLIED_STATUSES.has(status)) return manual(`Status "${order.status}"`)
  if (!(quantity > 0)) return manual(`Quantity "${order.quantity}" isn't a number`)

  const codes = (found: LookupRow[]) => [...new Set(found.map((l) => l.itemCode).filter(Boolean))]
  const width = parseSize(order.width)
  const length = parseSize(order.length)
  const unit = upper(order.unit ?? '')
  const magnet = MAGNET_ITEM_IDS.test(id)
  const sameWidth = (w: number | null) =>
    w === width || (magnet && w !== null && width !== null && Math.abs(w - width) <= MAGNET_WIDTH_SLACK)

  // A MAGNET cut (no length): its Quantity comes off the roll picked by Core No.
  if (magnet && length === null) {
    const fit = codes(width === null ? rows : rows.filter((l) => sameWidth(l.width)))
    const candidates = fit.length ? fit : codes(rows)
    return candidates.length ? { kind: 'yards', candidates, quantity } : manual('Lookup row has no ITEMCODE IN FRONTEND')
  }

  // Part of a roll: comes out of Yards Stock. The Core No. picks the exact roll, so a width
  // that isn't on the lookup falls back to any of this item's codes instead of stopping here.
  if (unit === 'YDS') {
    const widthCodes = codes(width === null ? rows : rows.filter((l) => l.width === width))
    const candidates = widthCodes.length ? widthCodes : codes(rows)
    return candidates.length ? { kind: 'yards', candidates, quantity } : manual('Lookup row has no ITEMCODE IN FRONTEND')
  }
  if (!unit) return manual('Sales order has no unit')
  if (unit === 'M') return manual('Unit M — enter by hand')

  const byDescription = () => rows.filter((l) => upper(l.description) === upper(order.itemDescription))

  if (width !== null && length !== null) {
    let found = rows.filter((l) => sameWidth(l.width) && l.length === length)
    if (found.length === 0) {
      if (!sizeException) return manual(`Size ${order.width} × ${order.length} isn't on the lookup`)
      found = byDescription()
      if (found.length === 0) found = rows
    }
    const candidates = codes(found)
    return candidates.length ? { kind: 'stock', candidates, quantity } : manual('Lookup row has no ITEMCODE IN FRONTEND')
  }

  // No size on the order: only SR_, NR_, DTF and tagged items may go ahead, matched by description —
  // or, when the Item ID has just one item code on the lookup (DTF), by that code.
  // A tagged item with several codes and no description match lets the person choose among them all.
  if (!sizeException && !NO_SIZE_ITEM_IDS.test(id)) return manual('No width and length on the sales order')
  const found = byDescription()
  const onlyCode = codes(rows).length === 1
  if (found.length === 0 && !onlyCode && !sizeException) return manual(`Description isn't on the lookup`)
  const candidates = codes(found.length ? found : rows)
  return candidates.length ? { kind: 'stock', candidates, quantity } : manual('Lookup row has no ITEMCODE IN FRONTEND')
}

/** Arguments of post_sales_order_withdrawal for a stock row. */
export function withdrawalParams(p: PlanRow, remark: string) {
  const { order: o, item, quantity } = p
  return {
    p_item_id: item!.item_id,
    p_quantity: quantity,
    p_entry_date: o.date,
    p_job_order: o.jobOrder,
    p_customer: o.customer || null,
    p_remarks: remark,
    p_width: parseSize(o.width) ?? item!.width,
    p_width_unit: o.widthUnit || item!.width_unit,
    p_length: parseSize(o.length) ?? item!.length,
    p_length_unit: o.lengthUnit || item!.length_unit,
    p_description: o.itemDescription || item!.description,
  }
}

/** Arguments of post_sales_order_split for a row with `split` set. */
export function splitParams(p: PlanRow, remark: string) {
  const { order: o, item, quantity, split } = p
  return {
    p_source_item_id: split!.source.item_id,
    p_output_item_id: item!.item_id,
    p_source_quantity: split!.sourceQuantity,
    p_customer_quantity: quantity,
    p_entry_date: o.date,
    p_job_order: o.jobOrder,
    p_customer: o.customer || null,
    // The Job Order goes in the remarks too, so the split operation names the order it was cut for.
    p_remarks: `${remark} — ${o.jobOrder}`,
  }
}

const sameUnit = (a: string | null, b: string | null) => upper(a ?? '') === upper(b ?? '')

/**
 * A wider roll of the same product that can be split to cover `quantity` of `output`:
 * same item code apart from the trailing width (3431-EGP-YEL-48 for 3431-EGP-YEL-24), a width
 * that divides evenly into the output's in the same unit, the same length, and enough on hand.
 * The same checks post_split_withdrawal makes. Fewest pieces per roll first (least cutting).
 */
/** Why a wider roll of the same product (e.g. TM-BLACK-48 for TM-BLACK-24) can't be split for it, or '' if there's none. */
export function whyNoSplit(output: PlanItem, quantity: number, items: PlanItem[], stockLeft: Map<string, number>): string {
  const m = output.item_code.match(/^(.*)-\d+$/)
  if (!m) return ''
  const prefix = upper(m[1]) + '-'
  const unit = (u: string | null) => u || '(no unit)'
  const reasons = items
    .filter((s) => s.item_id !== output.item_id && upper(s.item_code).startsWith(prefix) && /^\d+$/.test(upper(s.item_code).slice(prefix.length)))
    .map((s) => {
      const code = s.item_code
      if (output.width == null) return `${output.item_code} has no width in Items`
      if (s.width == null) return `${code} has no width in Items`
      if (!sameUnit(s.width_unit, output.width_unit)) return `width units differ (${code} ${unit(s.width_unit)}, ${output.item_code} ${unit(output.width_unit)})`
      const ratio = s.width / output.width
      if (!Number.isInteger(ratio) || ratio < 2) return ''
      if (s.length != null && output.length != null && s.length !== output.length) return `lengths differ (${code} ${s.length}, ${output.item_code} ${output.length})`
      if (s.length != null && output.length != null && !sameUnit(s.length_unit, output.length_unit)) return `length units differ (${code} ${unit(s.length_unit)}, ${output.item_code} ${unit(output.length_unit)})`
      if (!Number.isInteger(quantity)) return ''
      const need = Math.ceil(quantity / ratio)
      const have = stockLeft.get(s.item_id) ?? 0
      return need > have ? `${code} has ${have} on hand, needs ${need}` : ''
    })
    .filter(Boolean)
  return reasons[0] ?? ''
}

export function findSplitSource(output: PlanItem, quantity: number, items: PlanItem[], stockLeft: Map<string, number>) {
  const m = output.item_code.match(/^(.*)-\d+$/)
  if (!m || !Number.isInteger(quantity) || output.width == null || !(output.width > 0)) return null
  const prefix = upper(m[1]) + '-'
  const options = items
    .filter((s) => {
      const code = upper(s.item_code)
      if (s.item_id === output.item_id || !code.startsWith(prefix) || !/^\d+$/.test(code.slice(prefix.length))) return false
      if (s.width == null || !sameUnit(s.width_unit, output.width_unit)) return false
      const ratio = s.width / output.width!
      if (!Number.isInteger(ratio) || ratio < 2) return false
      if (s.length != null && output.length != null && (s.length !== output.length || !sameUnit(s.length_unit, output.length_unit))) return false
      return true
    })
    .map((s) => {
      const perRoll = s.width! / output.width!
      const sourceQuantity = Math.ceil(quantity / perRoll)
      return { source: s, sourceQuantity, produced: sourceQuantity * perRoll, perRoll }
    })
    .filter((o) => o.sourceQuantity <= (stockLeft.get(o.source.item_id) ?? 0))
    .sort((a, b) => a.perRoll - b.perRoll || a.source.item_code.localeCompare(b.source.item_code))
  const best = options[0]
  return best ? { source: best.source, sourceQuantity: best.sourceQuantity, produced: best.produced } : null
}

/** One screen's worth of decisions for a date range: what can post, and why the rest can't. */
export function buildPlan(input: PlanInput): PlanRow[] {
  const { orders, lookup, from, to, items, rolls, withdrawn, itemChoice, coreChoice, excluded } = input
  const cleared = input.cleared ?? new Map<string, string>()
  const sizeExceptions = input.sizeExceptions ?? new Set<string>()
  const itemByCode = new Map(items.map((i) => [upper(i.item_code), i]))
  const stockLeft = new Map(items.map((i) => [i.item_id, Number(i.on_hand)]))
  const rollLeft = new Map(rolls.map((r) => [r.roll_id, Number(r.remaining_yards)]))
  const seen = new Set<string>()
  const plan: PlanRow[] = []

  const lookupById = new Map<string, LookupRow[]>()
  for (const l of lookup) {
    const id = upper(l.itemId)
    lookupById.set(id, [...(lookupById.get(id) ?? []), l])
  }

  // Oldest first, so when stock runs short it's the later orders that wait.
  const rangeOrders = orders
    .filter((o) => o.date >= from && o.date <= to)
    .sort((a, b) => a.date.localeCompare(b.date) || a.jobOrder.localeCompare(b.jobOrder, undefined, { numeric: true }))

  for (const order of rangeOrders) {
    const orderLookup = lookupById.get(upper(order.itemId)) ?? []
    const clearNote = cleared.get(clearKey(order.jobOrder, order.itemId))
    if (clearNote !== undefined && orderLookup.length) {
      const quantity = Number((order.quantity ?? '').replace(/,/g, '')) || 0
      plan.push({
        order, quantity, item: null, roll: null, candidates: [...new Set(orderLookup.map((l) => l.itemCode).filter(Boolean))],
        target: 'stock', state: 'done', cleared: true, note: clearNote || 'Cleared',
      })
      continue
    }
    const liveQuantity = (lookupRows: { itemCode: string }[]) => {
      const keys = lookupRows.flatMap((l) => itemByCode.get(upper(l.itemCode)) ?? []).map((i) => withdrawnKey(order.jobOrder, i.item_id))
      return keys.map((k) => withdrawn.get(k)).find((q) => q !== undefined)
    }
    // Of that, what came out of Yards Stock.
    const yardsQuantity = (lookupRows: { itemCode: string }[]) =>
      lookupRows
        .flatMap((l) => itemByCode.get(upper(l.itemCode)) ?? [])
        .reduce((sum, i) => sum + (withdrawn.get(yardsWithdrawnKey(order.jobOrder, i.item_id)) ?? 0), 0)

    const match = matchOrder(order, orderLookup, sizeExceptions.has(upper(order.itemId)))
    if (!match) {
      const posted = upper(order.status ?? '') === 'CANCELLED' ? liveQuantity(orderLookup) : undefined
      if (posted !== undefined) {
        plan.push({
          order, quantity: posted, item: null, roll: null, candidates: [], target: 'stock', state: 'changed',
          note: 'Cancelled in the sheet — void this withdrawal',
        })
      }
      continue
    }
    const { quantity } = match
    const base = { order, quantity, item: null, roll: null, candidates: [] as string[] }

    if (match.kind === 'manual') {
      plan.push({ ...base, target: 'stock', state: 'blocked', note: match.note })
      continue
    }

    const { candidates, kind: target } = match
    const row = { ...base, target, candidates }
    const posted = liveQuantity(candidates.map((itemCode) => ({ itemCode })))
    // A roll/PC order the warehouse filled by joining rolls from Yards Stock, logged there under
    // the same Job Order: settled, once the stock withdrawal (if any) is voided.
    const fromYards = target === 'stock' && posted !== undefined ? yardsQuantity(candidates.map((itemCode) => ({ itemCode }))) : 0
    if (fromYards > 0) {
      const fromStock = posted! - fromYards
      if (Math.abs(fromStock) < 1e-9) {
        plan.push({ ...row, state: 'done', viaYards: true, note: `Withdrawn from Yards Stock instead (${fromYards} yd)` })
      } else {
        plan.push({ ...row, state: 'changed', note: `Also withdrawn from Yards Stock (${fromYards} yd) — void the stock withdrawal of ${fromStock}` })
      }
      continue
    }
    if (posted === quantity) {
      plan.push({ ...row, state: 'done', note: 'Already withdrawn' })
      continue
    }
    if (posted !== undefined) {
      plan.push({ ...row, state: 'changed', note: `Sheet says ${quantity}, withdrawn ${posted} — void it to re-post` })
      continue
    }

    const claim = (itemId: string) => {
      const key = withdrawnKey(order.jobOrder, itemId)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }
    const isIn = !excluded.has(order.key)

    if (target === 'yards') {
      const core = (coreChoice[order.key] ?? '').trim()
      if (!core) {
        plan.push({ ...row, state: 'input', note: 'Enter the Core No.' })
        continue
      }
      const roll = rolls.find((r) => r.active && upper(r.roll_no ?? '') === upper(core)) ?? null
      if (!roll) {
        plan.push({ ...row, state: 'input', note: `No active roll with Core No. ${core}` })
        continue
      }
      if (!candidates.some((c) => upper(c) === upper(roll.item_code))) {
        plan.push({ ...row, state: 'input', note: `Core No. ${core} is ${roll.item_code}, not this item` })
        continue
      }
      const left = rollLeft.get(roll.roll_id) ?? 0
      if (quantity > left) {
        plan.push({ ...row, roll, state: 'blocked', note: `Only ${left} yd left on this roll` })
        continue
      }
      if (!claim(roll.item_id)) {
        plan.push({ ...row, roll, state: 'blocked', note: 'Same job order and item twice in the sheet' })
        continue
      }
      if (isIn) rollLeft.set(roll.roll_id, left - quantity)
      plan.push({ ...row, roll, state: 'ready', note: '' })
      continue
    }

    const code = candidates.length === 1 ? candidates[0] : itemChoice[order.key]
    if (!code) {
      plan.push({ ...row, state: 'input', note: 'Choose the item' })
      continue
    }
    const item = itemByCode.get(upper(code)) ?? null
    if (!item) {
      plan.push({ ...row, state: 'blocked', note: `${code} isn't in Items` })
      continue
    }
    const left = stockLeft.get(item.item_id) ?? 0
    if (quantity > left) {
      // Short of this size: split a wider roll of the same product for it, if there's one in stock.
      const split = findSplitSource(item, quantity, items, stockLeft)
      if (!split) {
        const why = whyNoSplit(item, quantity, items, stockLeft)
        plan.push({ ...row, item, state: 'blocked', note: `Not enough stock: ${left} on hand${why ? ` — ${why}` : ''}` })
        continue
      }
      if (!claim(item.item_id)) {
        plan.push({ ...row, item, state: 'blocked', note: 'Same job order and item twice in the sheet' })
        continue
      }
      if (isIn) {
        // The customer's pieces come out of the split; the rest of it goes into stock.
        stockLeft.set(split.source.item_id, (stockLeft.get(split.source.item_id) ?? 0) - split.sourceQuantity)
        stockLeft.set(item.item_id, left + split.produced - quantity)
      }
      plan.push({
        ...row, item, split, state: 'ready',
        note: `Split ${split.sourceQuantity} × ${split.source.item_code} → ${split.produced} × ${item.item_code} (${left} on hand)`,
      })
      continue
    }
    if (!claim(item.item_id)) {
      plan.push({ ...row, item, state: 'blocked', note: 'Same job order and item twice in the sheet' })
      continue
    }
    if (isIn) stockLeft.set(item.item_id, left - quantity)
    plan.push({ ...row, item, state: 'ready', note: '' })
  }
  return plan
}
