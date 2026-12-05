import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserConfigured, bankBrowserOriginAllowed, bankBrowserRequest } from '@/lib/bank-browser/client'
import { bankSessionOrganizationNumber } from '@/lib/bank-browser/start-checks'
import { hallonFromDate, hallonKnownNumbersSince } from '@/lib/expenses/hallon-receipts'

/**
 * Hallon receipts through the private browser worker: BankID login on Hallon's Mina sidor, then
 * the worker fetches the receipt PDFs from the newest date not yet registered here.
 */
export const GET = withRouteContext('hallon.available', async () =>
  Response.json({ enabled: bankBrowserConfigured() }, { headers: { 'Cache-Control': 'no-store' } }), { requireWrite: true })

export const POST = withRouteContext('hallon.start', async (request, ctx) => {
  if (!bankBrowserOriginAllowed(request)) {
    return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  }
  // Sandbox companies refused, the number read and checked as everywhere else (start-checks.ts).
  const organizationNumber = await bankSessionOrganizationNumber(ctx.supabase, ctx.companyId)
  if (organizationNumber instanceof Response) return organizationNumber
  // Only payments newer than the last run: rows before fromDate and receipts already registered
  // are not opened again.
  const fromDate = await hallonFromDate(ctx.supabase, ctx.companyId)
  const knownNumbers = await hallonKnownNumbersSince(ctx.supabase, ctx.companyId, fromDate)
  return bankBrowserRequest(ctx.companyId, ctx.user.id, '/sessions', 'POST', {
    organizationNumber, bank: 'hallon', ...(fromDate ? { fromDate } : {}), ...(knownNumbers.length ? { knownNumbers } : {}),
  })
}, { requireWrite: true })
