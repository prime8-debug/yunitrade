import { useEffect, useState, type Dispatch, type SetStateAction } from 'react'
import { supabase } from './supabase'
import type { StockRow } from './types'

// Values kept while the app is open, so leaving a tab and coming back shows the same filter,
// sub-tab and half-filled form. In memory only: a page reload or sign-out starts fresh.
const kept = new Map<string, unknown>()

/** useState that survives switching tabs. `key` must be unique per screen and field. */
export function useKeptState<T>(key: string, initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() =>
    kept.has(key) ? (kept.get(key) as T) : typeof initial === 'function' ? (initial as () => T)() : initial,
  )
  useEffect(() => {
    kept.set(key, value)
  }, [key, value])
  return [value, setValue]
}

/** Forget everything kept (e.g. on sign-out). */
export function clearKeptState() {
  kept.clear()
}

/**
 * A kept item selection. The stock figures on a kept item would be out of date when you come
 * back, so it is reloaded from current_stock once on return.
 */
export function useKeptItem(key: string): [StockRow | null, Dispatch<SetStateAction<StockRow | null>>] {
  const [item, setItem] = useKeptState<StockRow | null>(key, null)
  useEffect(() => {
    const id = (kept.get(key) as StockRow | null | undefined)?.item_id
    if (!id) return
    supabase
      .from('current_stock')
      .select('*')
      .eq('item_id', id)
      .maybeSingle()
      .then(({ data }) => setItem((cur) => (cur?.item_id === id ? ((data as StockRow | null) ?? cur) : cur)))
    // Only on return to the screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return [item, setItem]
}
