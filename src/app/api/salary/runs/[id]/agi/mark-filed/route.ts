import { NextResponse } from 'next/server'
import { z } from 'zod'
import { withRouteContext } from '@/lib/api/with-route-context'
import { validateBody } from '@/lib/api/validate'
import { errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { saneIsoDateSchema } from '@/lib/invariants/zod'
import { markRunAgiFiled } from '@/lib/salary/agi/mark-filed'

const Body = z
  .object({
    filed_on: saneIsoDateSchema,
    kvittensnummer: z.string().max(100).nullable().optional(),
  })
  .strict()

/**
 * POST /api/salary/runs/{id}/agi/mark-filed: the run's AGI was filed without
 * Accounted seeing the kvittens (lib/salary/agi/mark-filed.ts). Completes the
 * run's AGI step; sends nothing to Skatteverket.
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'salary.run.agi.mark_filed',
  async (request, ctx, { params }) => {
    const { id } = await params
    const validation = await validateBody(request, Body)
    if (!validation.success) return validation.response
    const outcome = await markRunAgiFiled(ctx.supabase, ctx.companyId, ctx.user.id, id, {
      filedOn: validation.data.filed_on,
      kvittensnummer: validation.data.kvittensnummer ?? null,
    })
    if (!outcome.ok) return errorResponseFromCode(outcome.code, ctx.log, { requestId: ctx.requestId })
    return NextResponse.json({ data: { changed: outcome.changed, agi_submitted_at: outcome.submittedAt } })
  },
  { requireWrite: true, uuidParams: { id: 'SALARY_RUN_NOT_FOUND' } },
)
