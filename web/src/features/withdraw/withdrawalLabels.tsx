import { AUTO_REMARK } from '../../../../supabase/functions/_shared/autoWithdrawals.ts'
import { MICHAEL_REMARK } from '../../../../supabase/functions/_shared/michaelWithdrawals.ts'

/**
 * How a withdrawal was made, from its remarks: the automation writes "Auto from Sales Orders",
 * and "Auto from Sales Orders — <Job Order>" when it split a wider roll for the order.
 * The WITHDRAWAL MICHAEL sheet writes "Auto from Withdrawal Michael" (plus its slip numbers).
 * Anything else was entered by a person; its own remark (if any) is kept as the note.
 */
export function withdrawalSource(remarks: unknown): { label: 'Auto' | 'Auto split' | 'Auto (Michael)' | 'Manual'; note: string } {
  const text = String(remarks ?? '').trim()
  if (text.startsWith(MICHAEL_REMARK)) return { label: 'Auto (Michael)', note: text.slice(MICHAEL_REMARK.length).replace(/^\s*—\s*/, '') }
  if (text.startsWith(AUTO_REMARK)) return { label: text.slice(AUTO_REMARK.length).trim() ? 'Auto split' : 'Auto', note: '' }
  return { label: 'Manual', note: text }
}

export const SOURCE_STYLE = {
  Auto: 'bg-blue-50 text-blue-700',
  'Auto split': 'bg-violet-50 text-violet-700',
  'Auto (Michael)': 'bg-teal-50 text-teal-700',
  Manual: 'bg-slate-100 text-slate-700',
}

export function WithdrawalSource({ remarks, showNote = true }: { remarks: unknown; showNote?: boolean }) {
  const { label, note } = withdrawalSource(remarks)
  return (
    <span className="whitespace-nowrap">
      <span className={`badge ${SOURCE_STYLE[label]}`}>{label}</span>
      {showNote && note && <span className="ml-2 whitespace-normal text-slate-600">{note}</span>}
    </span>
  )
}

export type CheckStatus = 'unchecked' | 'verified' | 'mismatch'

export interface CheckInfo {
  check_status?: CheckStatus | null
  checked_at?: string | null
  check_note?: string | null
  checker?: { display_name: string | null } | null
}

/** Columns to select for CheckBadge (the checker's name comes from profiles). */
export const CHECK_SELECT = 'check_status, checked_at, check_note, checker:profiles!withdrawals_checked_by_fkey(display_name)'

/** Verified ✓ / Mismatch ⚠ / Unchecked, with who checked it and when on hover. */
export function CheckBadge({ row }: { row: CheckInfo }) {
  const status = row.check_status ?? 'unchecked'
  const who = [row.checker?.display_name, row.checked_at && new Date(row.checked_at).toLocaleString()].filter(Boolean).join(', ')
  if (status === 'verified') {
    return (
      <span className="badge bg-green-100 text-green-800 whitespace-nowrap" title={who ? `Verified by ${who}` : 'Verified'}>
        ✓ Verified
      </span>
    )
  }
  if (status === 'mismatch') {
    return (
      <span className="whitespace-normal" title={who ? `Marked by ${who}` : undefined}>
        <span className="badge bg-amber-100 text-amber-800 whitespace-nowrap">⚠ Mismatch</span>
        {row.check_note && <span className="ml-2 text-xs text-amber-800">{row.check_note}</span>}
      </span>
    )
  }
  return <span className="badge bg-slate-100 text-slate-500 whitespace-nowrap">Unchecked</span>
}
