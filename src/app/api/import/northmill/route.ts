import { withRouteContext } from '@/lib/api/with-route-context'
import { bankBrowserConfigured, bankBrowserOriginAllowed, bankBrowserRequest } from '@/lib/bank-browser/client'
import { bankSessionOrganizationNumber } from '@/lib/bank-browser/start-checks'

export const GET = withRouteContext('northmill.available', async () =>
  Response.json({ enabled: bankBrowserConfigured() }, { headers: { 'Cache-Control': 'no-store' } }), { requireWrite: true })

export const POST = withRouteContext('northmill.start', async (request, ctx) => {
  if (!bankBrowserOriginAllowed(request)) {
    return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  }
  // Sandbox companies refused, the number read and checked as everywhere else (start-checks.ts).
  const organizationNumber = await bankSessionOrganizationNumber(ctx.supabase, ctx.companyId)
  if (organizationNumber instanceof Response) return organizationNumber
  return bankBrowserRequest(ctx.companyId, ctx.user.id, '/sessions', 'POST', { organizationNumber })
}, { requireWrite: true })
