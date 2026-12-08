import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchBankStartRoutes, type StartOptions } from '@/lib/bank-browser/routes'

/**
 * The company's Avanza depå: an enabled bank account named for Avanza with its account number
 * (four or more digits: a kapitalförsäkring has five). The worker keeps only that account's rows,
 * so a personal Avanza login never hands private accounts to the app.
 */
async function avanzaAccount(
  supabase: SupabaseClient,
  companyId: string,
): Promise<{ error: 'ACCOUNT_LOOKUP_FAILED' | 'AVANZA_ACCOUNT_REQUIRED' } | { accountNumber: string; cashAccountId: string }> {
  const { data, error } = await supabase.from('cash_accounts')
    .select('id, account_number, bank_name, enabled, kind')
    .eq('company_id', companyId)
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

const startOptions: StartOptions = async ({ supabase, companyId }) => {
  const account = await avanzaAccount(supabase, companyId)
  if ('error' in account) return { error: account.error }
  const options: Record<string, string> = { accountNumber: account.accountNumber }
  const fromDate = await fromDateFor(supabase, companyId, account.cashAccountId)
  if (fromDate) options.fromDate = fromDate
  return { options }
}

const routes = fetchBankStartRoutes('avanza', startOptions)
export const GET = routes.GET
export const POST = routes.POST
