import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  createMockRequest,
  parseJsonResponse,
  createMockRouteParams,
  makeJournalEntry,
} from '@/tests/helpers'

const mockCreateClient = vi.fn()
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => mockCreateClient(),
}))

vi.mock('@/lib/company/context', () => ({
  requireCompanyId: vi.fn().mockResolvedValue('company-1'),
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))

import { GET } from '../route'

function buildMockSupabase({
  user = { id: 'user-1', email: 'test@test.se' },
  singleResult = null as ReturnType<typeof makeJournalEntry> | null,
  singleError = null as { message: string } | null,
  referencingIds = [] as { id: string }[],
  chainEntries = [] as ReturnType<typeof makeJournalEntry>[],
} = {}) {
  const fromCalls: string[] = []

  const mockFrom = vi.fn().mockImplementation((table: string) => {
    fromCalls.push(table)
    const callIndex = fromCalls.length

    const builder: Record<string, ReturnType<typeof vi.fn>> = {}
    const chainFn = (name: string) => {
      builder[name] = vi.fn().mockReturnValue(builder)
      return builder[name]
    }

    chainFn('select')
    chainFn('eq')
    chainFn('or')
    chainFn('in')
    chainFn('order')
    chainFn('limit')

    // First call: single entry fetch (the main entry)
    if (callIndex === 1) {
      builder.maybeSingle = vi.fn().mockResolvedValue({
        data: singleResult,
        error: singleError,
      })
    }

    // Second call: reverse lookup for referencing entries
    if (callIndex === 2) {
      const orResult = { data: referencingIds }
      builder.or = vi.fn().mockResolvedValue(orResult)
    }

    // Third+ calls: chain entries fetch or is_last_in_series check
    if (callIndex >= 3) {
      builder.order = vi.fn().mockReturnValue(builder)
      builder.single = vi.fn().mockResolvedValue({
        data: singleResult ? { voucher_number: singleResult.voucher_number } : null,
      })
      // Also handle when .order resolves directly (chain entries fetch)
      const orderResult = { data: chainEntries }
      builder.order = vi.fn().mockImplementation(() => {
        const obj = { ...builder, ...orderResult }
        obj.then = (fn: (v: unknown) => void) => Promise.resolve(fn(orderResult))
        // Support both .limit().single() and direct resolution
        obj.limit = vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue({
            data: singleResult ? { voucher_number: singleResult.voucher_number } : null,
          }),
        })
        return obj
      })
    }

    return builder
  })

  return {
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
    from: mockFrom,
  }
}

describe('GET /api/bookkeeping/journal-entries/[id]/chain', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns 401 when not authenticated', async () => {
    mockCreateClient.mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }), mfa: { listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }) } },
    })

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(401)
    expect(body).toEqual({ error: 'Unauthorized' })
  })

  it('answers a malformed id as not found before any query', async () => {
    mockCreateClient.mockResolvedValue(buildMockSupabase())
    const request = createMockRequest('/api/bookkeeping/journal-entries/not-an-id/chain')
    const response = await GET(request, createMockRouteParams({ id: 'not-an-id' }))
    expect(response.status).toBe(404)
    expect((await response.json()).error).toMatchObject({ code: 'JOURNAL_ENTRY_NOT_FOUND' })
  })

  it('returns 404 when entry not found', async () => {
    mockCreateClient.mockResolvedValue(buildMockSupabase())

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { status, body } = await parseJsonResponse(response)

    expect(status).toBe(404)
    expect(body).toEqual({ error: 'Entry not found' })
  })

  it('answers a failed entry read as a server error, not as a missing entry', async () => {
    mockCreateClient.mockResolvedValue(
      buildMockSupabase({ singleError: { message: 'connection reset' } })
    )

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))

    expect(response.status).toBe(500)
  })

  it('returns entry with empty chain for standalone entry', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted' })
    mockCreateClient.mockResolvedValue(
      buildMockSupabase({ singleResult: entry, referencingIds: [] })
    )

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { status, body } = await parseJsonResponse<{ data: { entry: unknown; chain: unknown[] } }>(response)

    expect(status).toBe(200)
    expect(body.data.entry).toEqual(entry)
    expect(body.data.chain).toEqual([])
  })

  it('returns entry with chain for corrected entry', async () => {
    const original = makeJournalEntry({
      id: '11111111-1111-4111-8111-111111111111',
      status: 'reversed',
      reversed_by_id: '22222222-2222-4222-8222-222222222222',
    })
    const storno = makeJournalEntry({
      id: '22222222-2222-4222-8222-222222222222',
      source_type: 'storno',
      reverses_id: '11111111-1111-4111-8111-111111111111',
    })
    const correction = makeJournalEntry({
      id: '33333333-3333-4333-8333-333333333333',
      source_type: 'correction',
      correction_of_id: '11111111-1111-4111-8111-111111111111',
    })

    mockCreateClient.mockResolvedValue(
      buildMockSupabase({
        singleResult: original,
        referencingIds: [{ id: '22222222-2222-4222-8222-222222222222' }, { id: '33333333-3333-4333-8333-333333333333' }],
        chainEntries: [storno, correction],
      })
    )

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { status, body } = await parseJsonResponse<{ data: { entry: unknown; chain: unknown[] } }>(response)

    expect(status).toBe(200)
    expect(body.data.entry).toEqual(original)
    expect(body.data.chain).toHaveLength(2)
  })
  // PH 212, crm#1438: "Radera verifikat" is offered on the last verifikat of a
  // series, but the database never deletes an SIE-imported one. The page
  // reads delete_block and offers no delete then.
  it('flags an SIE-imported verifikat that is last in its series', async () => {
    const entry = Object.assign(makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted' }), { import_batch_id: 'imp-1' })
    mockCreateClient.mockResolvedValue(buildMockSupabase({ singleResult: entry }))

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { status, body } = await parseJsonResponse<{
      data: { is_last_in_series: boolean; delete_block: string | null }
    }>(response)

    expect(status).toBe(200)
    expect(body.data.is_last_in_series).toBe(true)
    expect(body.data.delete_block).toBe('sie_batch_entry')
  })

  it('leaves delete_block empty for an ordinary last verifikat', async () => {
    const entry = makeJournalEntry({ id: '11111111-1111-4111-8111-111111111111', status: 'posted' })
    mockCreateClient.mockResolvedValue(buildMockSupabase({ singleResult: entry }))

    const request = createMockRequest('/api/bookkeeping/journal-entries/entry-1/chain')
    const response = await GET(request, createMockRouteParams({ id: '11111111-1111-4111-8111-111111111111' }))
    const { body } = await parseJsonResponse<{
      data: { is_last_in_series: boolean; delete_block: string | null }
    }>(response)

    expect(body.data.is_last_in_series).toBe(true)
    expect(body.data.delete_block).toBeNull()
  })
})
