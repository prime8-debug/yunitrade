import { supabase } from './supabase'
import { inYear, type StockYear } from './useStockYear'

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
 * as of its own date. Takes the entries' item ids; keyed by the entry's id.
 */
export async function loadEndingBalances(items: string[], year: StockYear | null): Promise<Record<string, number>> {
  const itemIds = [...new Set(items.filter(Boolean))]
  // In batches: a long list of ids would overflow the request URL.
  const BATCH = 100
  const after: Record<string, number> = {}
  for (let i = 0; i < itemIds.length; i += BATCH) Object.assign(after, await balancesOf(itemIds.slice(i, i + BATCH), year))
  return after
}

async function balancesOf(itemIds: string[], year: StockYear | null): Promise<Record<string, number>> {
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
