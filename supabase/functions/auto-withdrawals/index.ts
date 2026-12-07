// Called every 5 minutes by pg_cron. See AUTO_WITHDRAWAL_SETUP.md.
// Runs two jobs: sales orders, then the warehouse's WITHDRAWAL MICHAEL sheet. Each records its own run.
import { createClient } from 'npm:@supabase/supabase-js@2'
import { runAutoWithdrawals, type RunResult } from '../_shared/autoWithdrawals.ts'
import { runMichaelWithdrawals } from '../_shared/michaelWithdrawals.ts'

const RUNS_KEPT_DAYS = 30
const DETAILS_KEPT_DAYS = 1

async function fetchText(url: string) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Google Sheets returned ${res.status} — is the sheet still published to the web?`)
  return res.text()
}

async function safely(job: () => Promise<RunResult>): Promise<RunResult> {
  try {
    return await job()
  } catch (e) {
    return { status: 'error', posted: 0, held: 0, failed: 0, message: e instanceof Error ? e.message : String(e) }
  }
}

Deno.serve(async (req) => {
  const secret = Deno.env.get('CRON_SECRET')
  if (!secret || req.headers.get('x-cron-secret') !== secret) return new Response('Unauthorized', { status: 401 })

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' })

  const sales = await safely(() => runAutoWithdrawals(db, fetchText, today))
  await db.from('auto_withdrawal_runs').insert({ ...sales, source: 'sales' })
  const michael = await safely(() => runMichaelWithdrawals(db, fetchText, today))
  await db.from('auto_withdrawal_runs').insert({ ...michael, source: 'michael' })

  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
  await db.from('auto_withdrawal_runs').delete().lt('ran_at', daysAgo(RUNS_KEPT_DAYS))
  await db.from('auto_withdrawal_runs').update({ details: null }).lt('ran_at', daysAgo(DETAILS_KEPT_DAYS)).not('details', 'is', null)

  return Response.json({ sales, michael })
})
