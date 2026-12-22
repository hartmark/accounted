import { describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/dates/iso', async (orig) => ({ ...(await orig<typeof import('@/lib/dates/iso')>()), todayIsoStockholm: () => '2026-12-22' }))

import { markRunAgiFiled } from '../mark-filed'

const DECL = { id: 'decl-1', status: 'pending_signature', salary_run_id: 'run-1', salary_run_ids: null, submitted_at: null }

describe('markRunAgiFiled', () => {
  it('marks the declaration submitted and stamps the run, with the date and kvittensnummer given', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: { id: 'run-1', agi_submitted_at: null }, error: null }, { data: DECL, error: null }, { data: [{ id: 'decl-1' }], error: null }, { data: null, error: null }])
    const outcome = await markRunAgiFiled(supabase as never, 'c', 'u', 'run-1', { filedOn: '2026-11-11', kvittensnummer: ' 123 ' })
    expect(outcome).toEqual({ ok: true, changed: true, submittedAt: '2026-11-11T12:00:00.000Z' })
    expect(findCall('agi_declarations', 'update')?.[0]).toEqual({ status: 'submitted', submitted_at: '2026-11-11T12:00:00.000Z', submitted_by: 'u', kvittensnummer: '123' })
    expect(findCall('salary_runs', 'update')?.[0]).toEqual({ agi_submitted_at: '2026-11-11T12:00:00.000Z' })
    expect(findCall('salary_runs', 'in')?.[1]).toEqual(['run-1'])
  })

  it('changes nothing for a run already filed', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: { id: 'run-1', agi_submitted_at: '2026-11-11T12:00:00.000Z' }, error: null }])
    expect(await markRunAgiFiled(supabase as never, 'c', 'u', 'run-1', { filedOn: '2026-12-01' })).toEqual({ ok: true, changed: false, submittedAt: '2026-11-11T12:00:00.000Z' })
    expect(findCall('agi_declarations', 'update')).toBeUndefined()
  })

  it('refuses a future date, a run without a generated AGI, and an unknown run', async () => {
    const future = createQueuedMockSupabase()
    expect(await markRunAgiFiled(future.supabase as never, 'c', 'u', 'run-1', { filedOn: '2026-12-23' })).toEqual({ ok: false, code: 'AGI_FILING_DATE_IN_FUTURE' })
    const noDecl = createQueuedMockSupabase()
    noDecl.enqueueMany([{ data: { id: 'run-1', agi_submitted_at: null }, error: null }, { data: null, error: null }])
    expect(await markRunAgiFiled(noDecl.supabase as never, 'c', 'u', 'run-1', { filedOn: '2026-12-01' })).toEqual({ ok: false, code: 'AGI_SUBMIT_NOT_GENERATED' })
    const noRun = createQueuedMockSupabase()
    noRun.enqueueMany([{ data: null, error: null }])
    expect(await markRunAgiFiled(noRun.supabase as never, 'c', 'u', 'run-1', { filedOn: '2026-12-01' })).toEqual({ ok: false, code: 'SALARY_RUN_NOT_FOUND' })
  })

  it('stamps every run a summed declaration covers, and leaves a submitted declaration as it is, on its own date', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'run-1', agi_submitted_at: null }, error: null },
      { data: { ...DECL, status: 'submitted', salary_run_ids: ['run-1', 'run-2'], submitted_at: '2026-11-12T08:30:00.000Z' }, error: null },
      { data: null, error: null },
    ])
    // A kvittens saved the declaration and failed before stamping the run:
    // the run gets the declaration's date, which the kvittens lookup matches on.
    expect(await markRunAgiFiled(supabase as never, 'c', 'u', 'run-1', { filedOn: '2026-12-01' })).toEqual({ ok: true, changed: true, submittedAt: '2026-11-12T08:30:00.000Z' })
    expect(findCall('agi_declarations', 'update')).toBeUndefined()
    expect(findCall('salary_runs', 'update')?.[0]).toEqual({ agi_submitted_at: '2026-11-12T08:30:00.000Z' })
    expect(findCall('salary_runs', 'in')?.[1]).toEqual(['run-1', 'run-2'])
  })

  it('finds a summed declaration from any run it covers, not only its primary run', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'run-2', agi_submitted_at: null }, error: null },
      { data: { ...DECL, salary_run_ids: ['run-1', 'run-2'] }, error: null },
      { data: [{ id: 'decl-1' }], error: null },
      { data: null, error: null },
    ])
    expect((await markRunAgiFiled(supabase as never, 'c', 'u', 'run-2', { filedOn: '2026-12-01' })).ok).toBe(true)
    expect(findCall('agi_declarations', 'or')?.[0]).toBe('salary_run_id.eq.run-2,salary_run_ids.cs.{run-2}')
    expect(findCall('agi_declarations', 'eq')).toEqual(['company_id', 'c'])
  })

  it('files a declaration Skatteverket rejected: the person filed it by hand afterwards', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'run-1', agi_submitted_at: null }, error: null },
      { data: { ...DECL, status: 'rejected' }, error: null },
      { data: [{ id: 'decl-1' }], error: null },
      { data: null, error: null },
    ])
    expect(await markRunAgiFiled(supabase as never, 'c', 'u', 'run-1', { filedOn: '2026-12-01' })).toEqual({ ok: true, changed: true, submittedAt: '2026-12-01T12:00:00.000Z' })
    expect(findCall('agi_declarations', 'update')?.[0]).toMatchObject({ status: 'submitted' })
    expect(findCall('agi_declarations', 'in')?.[1]).toContain('rejected')
  })

  it('refuses a declaration in a status it cannot be filed from, and stamps no run', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([{ data: { id: 'run-1', agi_submitted_at: null }, error: null }, { data: { ...DECL, status: 'unknown_status' }, error: null }])
    expect(await markRunAgiFiled(supabase as never, 'c', 'u', 'run-1', { filedOn: '2026-12-01' })).toEqual({ ok: false, code: 'AGI_FILING_MARK_FAILED' })
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })

  it('keeps the date of a request that filed the declaration first, and stamps the runs with it', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'run-1', agi_submitted_at: null }, error: null },
      { data: DECL, error: null },
      // The update matched no row: the status moved on since the read.
      { data: [], error: null },
      { data: { status: 'submitted', submitted_at: '2026-11-30T12:00:00.000Z' }, error: null },
      { data: null, error: null },
    ])
    expect(await markRunAgiFiled(supabase as never, 'c', 'u', 'run-1', { filedOn: '2026-12-01', kvittensnummer: '9' })).toEqual({ ok: true, changed: false, submittedAt: '2026-11-30T12:00:00.000Z' })
    // That request may have stopped before stamping: the runs get its date, never this one's.
    expect(findCall('salary_runs', 'update')?.[0]).toEqual({ agi_submitted_at: '2026-11-30T12:00:00.000Z' })
  })

  it('refuses when the update matched no row and the declaration is still not filed', async () => {
    const { supabase, enqueueMany, findCall } = createQueuedMockSupabase()
    enqueueMany([
      { data: { id: 'run-1', agi_submitted_at: null }, error: null },
      { data: DECL, error: null },
      { data: [], error: null },
      { data: { status: 'generated', submitted_at: null }, error: null },
    ])
    expect(await markRunAgiFiled(supabase as never, 'c', 'u', 'run-1', { filedOn: '2026-12-01' })).toEqual({ ok: false, code: 'AGI_FILING_MARK_FAILED' })
    expect(findCall('salary_runs', 'update')).toBeUndefined()
  })
})
