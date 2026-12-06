import type { SupabaseClient } from '@supabase/supabase-js'
import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserConfigured, bankBrowserOriginAllowed, bankBrowserRequest } from '@/lib/bank-browser/client'
import { bankSessionOrganizationNumber } from '@/lib/bank-browser/start-checks'

/**
 * The company's Avanza depå: an enabled bank account named for Avanza with its account number.
 * The worker keeps only that account's rows, so a personal Avanza login never hands private
 * accounts to the app.
 */
async function avanzaAccountNumber(ctx: { supabase: SupabaseClient; companyId: string | null }) {
  const { data, error } = await ctx.supabase.from('cash_accounts')
    .select('id, account_number, bank_name, enabled, kind')
    .eq('company_id', ctx.companyId)
    .eq('enabled', true)
    .ilike('bank_name', 'avanza%')
  if (error) return { error: 'ACCOUNT_LOOKUP_FAILED' as const }
  const rows = ((data ?? []) as { id: string; account_number: string | null; kind: string | null }[])
    .filter((row) => row.kind !== 'card')
    .map((row) => ({ id: row.id, number: String(row.account_number || '').replace(/\D/g, '') }))
    .filter((row) => /^\d{4,12}$/.test(row.number))
  if (rows.length !== 1) return { error: 'AVANZA_ACCOUNT_REQUIRED' as const }
  return { accountNumber: rows[0].number, cashAccountId: rows[0].id }
}

/**
 * The day before the newest row already on the depå, so a fetch asks Avanza only for what may be
 * new (the import drops the overlap as duplicates). No rows yet: the whole history.
 */
async function fromDateFor(supabase: SupabaseClient, companyId: string, cashAccountId: string): Promise<string | undefined> {
  const { data } = await supabase.from('transactions').select('date')
    .eq('company_id', companyId).eq('cash_account_id', cashAccountId)
    .order('date', { ascending: false }).limit(1).maybeSingle()
  const newest = (data as { date?: string } | null)?.date
  if (!newest || !/^\d{4}-\d{2}-\d{2}$/.test(newest)) return undefined
  const day = new Date(`${newest}T00:00:00Z`)
  day.setUTCDate(day.getUTCDate() - 1)
  return day.toISOString().slice(0, 10)
}

export const GET = withRouteContext('avanza.available', async (_request, ctx) => {
  if (!bankBrowserConfigured()) return Response.json({ enabled: false }, { headers: { 'Cache-Control': 'no-store' } })
  const account = await avanzaAccountNumber(ctx)
  return Response.json({ enabled: true, ...('error' in account ? { error: account.error } : {}) }, { headers: { 'Cache-Control': 'no-store' } })
}, { requireWrite: true })

export const POST = withRouteContext('avanza.start', async (request, ctx) => {
  if (!bankBrowserOriginAllowed(request)) {
    return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  }
  // Sandbox companies refused, the number read and checked as everywhere else (start-checks.ts).
  const organizationNumber = await bankSessionOrganizationNumber(ctx.supabase, ctx.companyId)
  if (organizationNumber instanceof Response) return organizationNumber
  const account = await avanzaAccountNumber(ctx)
  if ('error' in account) return Response.json({ error: account.error }, { status: 400 })
  const fromDate = await fromDateFor(ctx.supabase, ctx.companyId, account.cashAccountId)
  return bankBrowserRequest(ctx.companyId, ctx.user.id, '/sessions', 'POST', {
    organizationNumber, bank: 'avanza', accountNumber: account.accountNumber, ...(fromDate ? { fromDate } : {}),
  })
}, { requireWrite: true })
