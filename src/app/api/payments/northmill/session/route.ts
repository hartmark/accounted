import { z } from 'zod'
import { createAttempts } from '@/lib/payments/orders/create-attempts'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { bankBrowserOriginAllowed, bankBrowserRequest } from '@/lib/bank-browser/client'
import { companyOrgNumber } from '@/lib/company/org-number'
import { createServiceClient } from '@/lib/supabase/server'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { northmillPaymentsEnabled } from '@/lib/payments/northmill/provider'
import { northmillOrderIntent } from '@/lib/payments/northmill/order-intent'
import { nativeInvoiceSourceCurrent } from '@/lib/payments/northmill/debtor'
import { revalidateNorthmillOrder } from '@/lib/payments/northmill/revalidate-order'

export const GET = withRouteContext('northmill.payment.available', async (_request, ctx) =>
  Response.json({ enabled: northmillPaymentsEnabled(ctx.companyId) }, { headers: { 'Cache-Control': 'no-store' } }), { requireWrite: true })

export const POST = withRouteContext('northmill.payment.login', async (request, ctx) => {
  if (!bankBrowserOriginAllowed(request)) return Response.json({ error: 'ORIGIN_REFUSED' }, { status: 403 })
  if (!northmillPaymentsEnabled(ctx.companyId) || await isSandboxCompany(ctx.supabase, ctx.companyId)) return Response.json({ error: 'NORTHMILL_UNAVAILABLE' }, { status: 403 })
  const parsed = await validateBody(request, z.object({ order_id: z.uuid() }).strict())
  if (!parsed.success) return parsed.response
  const { data, error } = await ctx.supabase.from('payment_orders').select('*').eq('company_id', ctx.companyId).eq('id', parsed.data.order_id).maybeSingle()
  if (error) throw error
  if (!data) return Response.json({ error: 'NOT_FOUND' }, { status: 404 })
  const order = data as PaymentOrderRow
  if (order.provider !== 'northmill' || !['approved', 'submitted', 'awaiting_signature', 'accepted'].includes(order.status)) return Response.json({ error: 'ORDER_NOT_SIGNABLE' }, { status: 409 })
  if (order.status === 'approved' && order.purpose === 'supplier_invoice' && !(await nativeInvoiceSourceCurrent(ctx.supabase, ctx.companyId, order))) return Response.json({ error: 'NORTHMILL_REVIEW_REQUIRED' }, { status: 409 })
  if (order.status === 'approved' && order.purpose === 'account_transfer') {
    const review = await revalidateNorthmillOrder(ctx.supabase, ctx.companyId, order)
    if (!review.ok) return Response.json({ error: 'NORTHMILL_REVIEW_REQUIRED' }, { status: 409 })
  }
  const org = await companyOrgNumber(ctx.supabase, ctx.companyId)
  if (!org) return Response.json({ error: 'ORG_NUMBER_REQUIRED' }, { status: 400 })
  const writer = createServiceClient()
  const attempt = (await createAttempts(writer, ctx.companyId, [order])).get(order.id) ?? 1
  const intent = northmillOrderIntent(order, org, attempt)
  const previous = await writer.from('payment_order_native_bindings').select('session_id,user_id,expires_at,input_digest').eq('company_id', ctx.companyId).eq('payment_order_id', order.id).maybeSingle()
  if (previous.error) throw previous.error
  if (previous.data && Date.parse(previous.data.expires_at) > Date.now()) {
    if (previous.data.user_id !== ctx.user.id) return Response.json({ error: 'SESSION_ACTIVE' }, { status: 409 })
    const alive = await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${previous.data.session_id}`)
    const priorReport = alive.ok ? await alive.json() as { payment?: { state?: string } } : null
    const replaceCancelled = previous.data.input_digest !== intent.digest && order.status === 'approved' && priorReport?.payment?.state === 'cancelled'
    if (replaceCancelled) await bankBrowserRequest(ctx.companyId, ctx.user.id, `/sessions/${previous.data.session_id}`, 'DELETE')
    if (replaceCancelled || [404, 410].includes(alive.status)) {
      const expired = await writer.from('payment_order_native_bindings').update({ expires_at: new Date().toISOString() }).eq('company_id', ctx.companyId).eq('payment_order_id', order.id).eq('session_id', previous.data.session_id)
      if (expired.error) throw expired.error
    }
  }
  const response = await bankBrowserRequest(ctx.companyId, ctx.user.id, '/sessions', 'POST', {
    organizationNumber: org, bank: 'northmill-payment', ...intent.payload,
  })
  if (!response.ok) return response
  const body = await response.json() as { id: string; expiresAt: string }
  const bound = await createServiceClient().rpc('bind_northmill_payment_session', {
    p_company_id: ctx.companyId, p_user_id: ctx.user.id, p_order_id: order.id,
    p_session_id: body.id, p_expires_at: body.expiresAt, p_input_digest: intent.digest,
  })
  if (bound.error) throw bound.error
  if (bound.data !== true) return Response.json({ error: 'SESSION_ACTIVE' }, { status: 409 })
  return Response.json(body, { status: 201, headers: { 'Cache-Control': 'no-store' } })
}, { requireWrite: true })
