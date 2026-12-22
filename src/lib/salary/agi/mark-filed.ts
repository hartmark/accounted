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
import { AGI_RECEIPT_STATUSES } from '@/lib/deadlines/agi-filed'

export type MarkAgiFiledOutcome =
  | { ok: true; changed: boolean; submittedAt: string }
  | { ok: false; code: 'SALARY_RUN_NOT_FOUND' | 'AGI_SUBMIT_NOT_GENERATED' | 'AGI_FILING_DATE_IN_FUTURE' | 'AGI_FILING_MARK_FAILED' }

/**
 * Statuses a declaration is filed from by hand. rejected too: Skatteverket
 * refused what Accounted sent, and the person then filed it themselves (the
 * same statuses a new signing starts from, agi-submit's pending_signature
 * flip). submitted and accepted are filed already.
 */
const OPEN_STATUSES = ['generated', 'pending_signature', 'exported', 'rejected']

/** A date stored as a timestamp: midday UTC keeps it on the same Swedish calendar day. */
const atMidday = (date: string) => `${date}T12:00:00.000Z`

interface DeclarationRow {
  id: string
  status: string
  salary_run_id: string
  salary_run_ids: string[] | null
  submitted_at: string | null
}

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

  // The run's own declaration, or a month's declaration summed over several
  // runs, which names the others in salary_run_ids (generation stamps
  // agi_generated_at on every run it covers, so each offers this form).
  const { data: declaration, error: declError } = await supabase
    .from('agi_declarations')
    .select('id, status, salary_run_id, salary_run_ids, submitted_at')
    .eq('company_id', companyId)
    .or(`salary_run_id.eq.${runId},salary_run_ids.cs.{${runId}}`)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (declError) return { ok: false, code: 'AGI_FILING_MARK_FAILED' }
  if (!declaration) return { ok: false, code: 'AGI_SUBMIT_NOT_GENERATED' }
  const decl = declaration as DeclarationRow

  let submittedAt: string
  let changed: boolean
  if (OPEN_STATUSES.includes(decl.status)) {
    submittedAt = atMidday(args.filedOn)
    const kvittens = args.kvittensnummer?.trim() || null
    const { data: updated, error: updateError } = await supabase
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
      .select('id')
    if (updateError) return { ok: false, code: 'AGI_FILING_MARK_FAILED' }
    if (!updated || (updated as unknown[]).length === 0) {
      // Another mark (or a kvittens) filed it between the read and this
      // update. Its date stands; the runs are stamped with it below, in case
      // that request stopped before stamping them.
      const stored = await storedFiling(supabase, companyId, decl.id)
      if (!stored) return { ok: false, code: 'AGI_FILING_MARK_FAILED' }
      submittedAt = stored
      changed = false
    } else {
      changed = true
    }
  } else if (AGI_RECEIPT_STATUSES.includes(decl.status)) {
    // Filed already, the run's stamp missing (a kvittens reconcile saved the
    // declaration and failed before stamping): stamp the runs with the
    // declaration's own date, which the kvittens lookup matches the run on
    // (agi-submission-state).
    submittedAt = decl.submitted_at ?? atMidday(args.filedOn)
    changed = true
  } else {
    return { ok: false, code: 'AGI_FILING_MARK_FAILED' }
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
  return { ok: true, changed, submittedAt }
}

/** The declaration's stored filing date, after another request filed it first; null when it is not filed. */
async function storedFiling(supabase: SupabaseClient, companyId: string, declarationId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('agi_declarations')
    .select('status, submitted_at')
    .eq('id', declarationId)
    .eq('company_id', companyId)
    .maybeSingle()
  const row = data as { status: string; submitted_at: string | null } | null
  if (error || !row || !AGI_RECEIPT_STATUSES.includes(row.status) || !row.submitted_at) return null
  return row.submitted_at
}
