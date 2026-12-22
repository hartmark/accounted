/**
 * Recording that a salary run's AGI was filed without Accounted seeing the
 * kvittens: filed in Skatteverket's e-tjänst or from another system, or
 * signed on Mina sidor while the connection cannot read kvittenser (it lacks
 * agdredovisningperiod, AGIPanel's kvittens notice). Until then the run's AGI
 * step never completes: only an observed kvittens stamps agi_submitted_at
 * (skatteverket/lib/agi-kvittens-reconcile.ts).
 *
 * Marks the run's latest declaration submitted (with the filing date, and the
 * kvittensnummer when one is given) and stamps agi_submitted_at on every run
 * it covers, the same two writes a kvittens makes. Sends nothing to
 * Skatteverket. Already filed is not an error: nothing changes.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'

export type MarkAgiFiledOutcome =
  | { ok: true; changed: boolean; submittedAt: string }
  | { ok: false; code: 'SALARY_RUN_NOT_FOUND' | 'AGI_SUBMIT_NOT_GENERATED' | 'AGI_FILING_DATE_IN_FUTURE' | 'AGI_FILING_MARK_FAILED' }

/** Statuses a declaration is filed from by hand; submitted and accepted are filed already. */
const OPEN_STATUSES = ['generated', 'pending_signature', 'exported']

/** A date stored as a timestamp: midday UTC keeps it on the same Swedish calendar day. */
const atMidday = (date: string) => `${date}T12:00:00.000Z`

export async function markRunAgiFiled(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  runId: string,
  args: { filedOn: string; kvittensnummer?: string | null },
): Promise<MarkAgiFiledOutcome> {
  if (args.filedOn > todayIsoStockholm()) return { ok: false, code: 'AGI_FILING_DATE_IN_FUTURE' }

  const { data: run, error: runError } = await supabase
    .from('salary_runs')
    .select('id, agi_submitted_at')
    .eq('id', runId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (runError) return { ok: false, code: 'AGI_FILING_MARK_FAILED' }
  if (!run) return { ok: false, code: 'SALARY_RUN_NOT_FOUND' }
  const stamped = (run as { agi_submitted_at: string | null }).agi_submitted_at
  if (stamped) return { ok: true, changed: false, submittedAt: stamped }

  const { data: declaration, error: declError } = await supabase
    .from('agi_declarations')
    .select('id, status, salary_run_id, salary_run_ids')
    .eq('company_id', companyId)
    .eq('salary_run_id', runId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (declError) return { ok: false, code: 'AGI_FILING_MARK_FAILED' }
  if (!declaration) return { ok: false, code: 'AGI_SUBMIT_NOT_GENERATED' }
  const decl = declaration as { id: string; status: string; salary_run_id: string; salary_run_ids: string[] | null }

  const submittedAt = atMidday(args.filedOn)
  if (OPEN_STATUSES.includes(decl.status)) {
    const kvittens = args.kvittensnummer?.trim() || null
    const { error: updateError } = await supabase
      .from('agi_declarations')
      .update({
        status: 'submitted',
        submitted_at: submittedAt,
        submitted_by: userId,
        // undefined is left out of the request: a mark without a number keeps the one stored.
        kvittensnummer: kvittens ?? undefined,
      })
      .eq('id', decl.id)
      .eq('company_id', companyId)
      .in('status', OPEN_STATUSES)
    if (updateError) return { ok: false, code: 'AGI_FILING_MARK_FAILED' }
  }

  // Every run the declaration covers (a month summed over several runs).
  const runIds = [...new Set([decl.salary_run_id, ...(decl.salary_run_ids ?? [])])]
  const { error: stampError } = await supabase
    .from('salary_runs')
    .update({ agi_submitted_at: submittedAt })
    .in('id', runIds)
    .eq('company_id', companyId)
    .is('agi_submitted_at', null)
  if (stampError) return { ok: false, code: 'AGI_FILING_MARK_FAILED' }
  return { ok: true, changed: true, submittedAt }
}
