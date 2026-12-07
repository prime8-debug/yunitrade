import { useMemo, useState } from 'react'

export interface FilterOption {
  code: string
  description?: string | null
}

interface Props {
  value: string
  onChange: (text: string) => void
  /** The item code picked from the suggestions (exact match), or null for a plain text filter. */
  picked: string | null
  onPick: (code: string | null) => void
  options: FilterOption[]
  placeholder?: string
  className?: string
}

/**
 * A filter box that suggests item codes as you type. Picking one filters to that exact code
 * (so "HGYB" doesn't also show HGYB_24X36); typing again goes back to a plain text filter.
 */
export function FilterInput({ value, onChange, picked, onPick, options, placeholder, className = 'w-96 max-w-full' }: Props) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)

  const suggestions = useMemo(() => {
    const q = value.trim().toLowerCase()
    if (!q || picked) return []
    const starts = options.filter((o) => o.code.toLowerCase().startsWith(q))
    const contains = options.filter(
      (o) => !o.code.toLowerCase().startsWith(q) && (o.code.toLowerCase().includes(q) || (o.description ?? '').toLowerCase().includes(q)),
    )
    return [...starts, ...contains].slice(0, 12)
  }, [value, picked, options])

  function pick(o: FilterOption) {
    onPick(o.code)
    onChange(o.code)
    setOpen(false)
    setActive(-1)
  }

  return (
    <div className={`relative ${className}`}>
      <input
        className={`input w-full ${picked ? 'font-semibold border-blue-500' : ''}`}
        placeholder={placeholder}
        value={value}
        onChange={(e) => {
          onPick(null) // typing again goes back to a text filter
          onChange(e.target.value)
          setOpen(true)
          setActive(-1)
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            if (open && suggestions.length) setOpen(false)
            else {
              onPick(null)
              onChange('')
            }
          } else if (e.key === 'ArrowDown' && suggestions.length) {
            e.preventDefault()
            setOpen(true)
            setActive((i) => Math.min(i + 1, suggestions.length - 1))
          } else if (e.key === 'ArrowUp' && suggestions.length) {
            e.preventDefault()
            setActive((i) => Math.max(i - 1, 0))
          } else if (e.key === 'Enter' && open && suggestions.length) {
            e.preventDefault()
            pick(suggestions[Math.max(active, 0)])
          }
        }}
      />
      {open && suggestions.length > 0 && (
        <ul className="absolute z-20 mt-1 w-full max-h-72 overflow-auto rounded border border-slate-200 bg-white shadow-lg text-sm">
          {suggestions.map((o, i) => (
            <li
              key={o.code}
              className={`px-3 py-1.5 cursor-pointer ${i === active ? 'bg-blue-50' : 'hover:bg-slate-50'}`}
              onMouseDown={(e) => {
                e.preventDefault()
                pick(o)
              }}
            >
              <span className="font-mono font-semibold">{o.code}</span>
              {o.description && o.description !== o.code && <span className="ml-2 text-slate-500">{o.description}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** Distinct item codes (with a description) from a list of rows, sorted. */
export function filterOptions<T>(rows: T[], code: (r: T) => string | null | undefined, description?: (r: T) => string | null | undefined): FilterOption[] {
  const seen = new Map<string, FilterOption>()
  for (const r of rows) {
    const c = (code(r) ?? '').trim()
    if (c && !seen.has(c.toUpperCase())) seen.set(c.toUpperCase(), { code: c, description: description?.(r) ?? null })
  }
  return [...seen.values()].sort((a, b) => a.code.localeCompare(b.code))
}

/** Exact, case-insensitive item code match. */
export const sameCode = (a: string | null | undefined, b: string) => (a ?? '').trim().toUpperCase() === b.trim().toUpperCase()
