import type { SupabaseClient } from '@supabase/supabase-js'
import type { PaymentOrderRow } from '@/lib/payments/orders/types'
import { revalidateNorthmillTransfer, type TransferPlanResult } from './transfer-plan'

/** A stored review is never authorization to use mappings that have since changed. */
export async function revalidateNorthmillOrder(
  supabase: SupabaseClient, companyId: string, order: PaymentOrderRow, today?: string,
): Promise<TransferPlanResult> {
  const plan = order.transfer_snapshot
  if (order.purpose !== 'account_transfer' || order.provider !== 'northmill' || !plan || plan.company_id !== companyId) {
    return { ok: false, reason: 'invalid_input' }
  }
  const input = { kind: plan.kind, from_cash_account_id: plan.from.cash_account_id,
    amount_ore: plan.amount_ore, execution_date: plan.execution_date, message: plan.message,
    ...(plan.kind === 'internal' ? { to_cash_account_id: plan.to?.cash_account_id } : { recipient: plan.recipient, payout_type: plan.payout_type }) }
  return revalidateNorthmillTransfer(supabase, companyId, input, plan.digest, today, { orderId: order.id })
}
