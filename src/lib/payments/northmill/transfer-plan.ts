import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { physicalAccountKey } from '@/lib/cash-accounts/ledger-slots'
import { cashAccountFetchBank } from '@/lib/cash-accounts/labels'
import { resolveDomesticBankAccount } from '@/lib/payments/bank-account'
import { mappedAccounts, snapshot, routed, type TransferAccountSnapshot, type TransferRefusal } from './mapped-accounts'
export { resolveNorthmillSource } from './mapped-accounts'
export type { TransferAccountSnapshot, TransferRefusal } from './mapped-accounts'

const common = {
  from_cash_account_id: z.uuid(),
  amount_ore: z.number().int().positive().max(999_999_999_999),
  execution_date: saneIsoDateSchema,
  message: z.string().trim().min(1).max(120),
}
export const northmillTransferInput = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('internal'), to_cash_account_id: z.uuid() }).strict(),
  z.object({ ...common, kind: z.literal('external'), recipient: z.object({
    name: z.string().trim().min(1).max(140), clearing: z.string().max(12), account: z.string().max(30),
  }).strict() }).strict(),
])
export type NorthmillTransferInput = z.infer<typeof northmillTransferInput>

export type NorthmillTransferPlan = {
  company_id: string
  kind: 'internal' | 'external'
  from: TransferAccountSnapshot
  to: TransferAccountSnapshot | null
  recipient: { name: string; clearing: string; account: string } | null
  amount_ore: number
  execution_date: string
  message: string
  /** Must be revalidated against live mappings immediately before a payment can be signed. */
  digest: string
}
export type TransferPlanResult = { ok: true; plan: NorthmillTransferPlan } | { ok: false; reason: TransferRefusal }

/** Planning only: no instruction is sent to Northmill and no accounting row is changed. */
export async function planNorthmillTransfer(
  supabase: SupabaseClient, companyId: string, raw: unknown, today = todayIsoStockholm(),
): Promise<TransferPlanResult> {
  const parsed = northmillTransferInput.safeParse(raw)
  if (!parsed.success) return { ok: false, reason: 'invalid_input' }
  const input = parsed.data
  if (input.execution_date < today) return { ok: false, reason: 'past_date' }
  const ids = input.kind === 'internal' ? [input.from_cash_account_id, input.to_cash_account_id] : [input.from_cash_account_id]
  if (new Set(ids).size !== ids.length) return { ok: false, reason: 'same_account' }
  const loaded = await mappedAccounts(supabase, companyId, ids)
  if (!loaded.ok) return loaded
  const from = loaded.rows.find(row => row.id === input.from_cash_account_id)!
  const to = input.kind === 'internal' ? loaded.rows.find(row => row.id === input.to_cash_account_id)! : null
  if (cashAccountFetchBank(from) !== 'northmill') return { ok: false, reason: 'not_northmill' }
  const fromSnapshot = snapshot(from), toSnapshot = to ? snapshot(to) : null
  if (fromSnapshot.native_ocr && input.kind !== 'internal') return { ok: false, reason: 'savings_own_destination_required' }
  if (fromSnapshot.native_ocr && input.execution_date !== today) return { ok: false, reason: 'savings_immediate_only' }
  if (!routed(fromSnapshot) || (toSnapshot && !routed(toSnapshot))) return { ok: false, reason: 'routing_missing' }
  if (to && (to.ledger_account === from.ledger_account ||
    (physicalAccountKey(from) !== null && physicalAccountKey(from) === physicalAccountKey(to)) ||
    (fromSnapshot.clearing && fromSnapshot.account && fromSnapshot.clearing === toSnapshot?.clearing && fromSnapshot.account === toSnapshot.account) ||
    (fromSnapshot.native_ocr && fromSnapshot.native_ocr === toSnapshot?.native_ocr))) return { ok: false, reason: 'same_account' }
  let recipient: NorthmillTransferPlan['recipient'] = null
  if (input.kind === 'external') {
    const routing = resolveDomesticBankAccount(input.recipient.clearing, input.recipient.account)
    if (!routing.ok) return { ok: false, reason: 'recipient_invalid' }
    recipient = { name: input.recipient.name, clearing: routing.clearing, account: routing.account }
    if (recipient.clearing === fromSnapshot.clearing && recipient.account === fromSnapshot.account) return { ok: false, reason: 'same_account' }
  }
  const plan = { company_id: companyId, kind: input.kind, from: fromSnapshot, to: toSnapshot, recipient,
    amount_ore: input.amount_ore, execution_date: input.execution_date, message: input.message }
  return { ok: true, plan: { ...plan, digest: createHash('sha256').update(JSON.stringify(plan)).digest('hex') } }
}

/** Never authorize a stale review after either cash-account mapping or bank routing changes. */
export async function revalidateNorthmillTransfer(
  supabase: SupabaseClient, companyId: string, input: unknown, expectedDigest: string, today?: string,
): Promise<TransferPlanResult> {
  const result = await planNorthmillTransfer(supabase, companyId, input, today)
  return result.ok && result.plan.digest !== expectedDigest ? { ok: false, reason: 'mapping_changed' } : result
}
