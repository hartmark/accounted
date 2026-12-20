import { ACTIVE_COMPANY_HEADER } from '@/lib/company/tab-guard'
import type { ListedBalance } from './listed-balance'

export async function fetchListedBalances([url, companyId]: readonly [string, string]): Promise<Map<string, ListedBalance>> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} ${res.status}`)
  if (res.headers.get(ACTIVE_COMPANY_HEADER) !== companyId) throw new Error('Listed balances belong to a different active company')
  const json = (await res.json()) as { data?: { accounts?: Array<{ account_key: string; balance?: number | null; balance_at?: string | null; booked_balance?: number | null; balance_with_unbooked?: number | null }> } }
