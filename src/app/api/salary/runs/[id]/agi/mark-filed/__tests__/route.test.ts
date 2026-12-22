import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createQueuedMockSupabase, createMockRequest, parseJsonResponse, createMockRouteParams } from '@/tests/helpers'

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/auth/require-write', () => ({ requireWritePermission: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/dates/iso', async (orig) => ({
  ...(await orig<typeof import('@/lib/dates/iso')>()),
  todayIsoStockholm: () => '2026-12-22',
}))

import { POST } from '../route'
import { requireAuth } from '@/lib/auth/require-auth'

const RUN_ID = '11111111-1111-4111-8111-111111111111'
const url = `/api/salary/runs/${RUN_ID}/agi/mark-filed`

function post(body: unknown, id = RUN_ID) {
  return POST(createMockRequest(url, { method: 'POST', body }), createMockRouteParams({ id }))
}

describe('POST /api/salary/runs/[id]/agi/mark-filed', () => {
  let mock: ReturnType<typeof createQueuedMockSupabase>

  beforeEach(() => {
    vi.clearAllMocks()
    mock = createQueuedMockSupabase()
    vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1' } as never, supabase: mock.supabase as never, error: null })
  })

  it('returns 401 without a session', async () => {
    vi.mocked(requireAuth).mockResolvedValue({
      user: null as never,
      supabase: mock.supabase as never,
      error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    })
    expect((await post({ filed_on: '2026-12-01' })).status).toBe(401)
  })

  it('returns 400 for a missing or invalid filing date, or an unknown field', async () => {
    expect((await post({})).status).toBe(400)
    expect((await post({ filed_on: '2026-02-31' })).status).toBe(400)
    expect((await post({ filed_on: '2026-12-01', status: 'accepted' })).status).toBe(400)
  })

  it('returns 400 for a filing date in the future', async () => {
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post({ filed_on: '2026-12-23' }))
    expect(status).toBe(400)
    expect(body.error.code).toBe('AGI_FILING_DATE_IN_FUTURE')
  })

  it('returns 404 for a run that is not the company\'s, and for an id that is not one', async () => {
    mock.enqueue({ data: null, error: null })
    const { status, body } = await parseJsonResponse<{ error: { code: string } }>(await post({ filed_on: '2026-12-01' }))
    expect(status).toBe(404)
    expect(body.error.code).toBe('SALARY_RUN_NOT_FOUND')
    expect((await post({ filed_on: '2026-12-01' }, 'not-a-uuid')).status).toBe(404)
  })

  it('marks the AGI filed and answers with the run\'s new stamp', async () => {
    mock.enqueueMany([
      { data: { id: RUN_ID, agi_submitted_at: null }, error: null },
      { data: { id: 'decl-1', status: 'generated', salary_run_id: RUN_ID, salary_run_ids: null, submitted_at: null }, error: null },
      { data: [{ id: 'decl-1' }], error: null },
      { data: null, error: null },
    ])
    const { status, body } = await parseJsonResponse<{ data: { changed: boolean; agi_submitted_at: string } }>(
      await post({ filed_on: '2026-12-01', kvittensnummer: 'K-1' }),
    )
    expect(status).toBe(200)
    expect(body.data).toEqual({ changed: true, agi_submitted_at: '2026-12-01T12:00:00.000Z' })
    expect(mock.findCall('salary_runs', 'eq')).toEqual(['id', RUN_ID])
  })
})
