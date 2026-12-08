import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { supabase, enqueue, reset } = createQueuedMockSupabase()
const auth = vi.fn()
const write = vi.fn()
const browser = vi.fn()
const orgCheck = vi.fn()
vi.mock('@/lib/bank-browser/start-checks', () => ({ bankSessionOrganizationNumber: (...args: unknown[]) => orgCheck(...args) }))
vi.mock('@/lib/auth/require-auth', () => ({ requireAuth: (...args: unknown[]) => auth(...args) }))
vi.mock('@/lib/company/context', () => ({ getActiveCompanyId: vi.fn().mockResolvedValue('company-1') }))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: (...args: unknown[]) => write(...args),
}))
vi.mock('@/lib/bank-browser/client', () => ({ bankBrowserConfigured: () => true,
  bankBrowserOriginAllowed: (request: Request) => request.headers.get('origin') === 'https://accounted-dev.example.test',
  bankBrowserRequest: (...args: unknown[]) => browser(...args),
}))
import { GET as available, POST as start } from '../route'

const origin = 'https://accounted-dev.example.test'
const request = (method = 'GET', requestOrigin = origin) => new Request(`${origin}/api/import/avanza`, {
  method, headers: { Origin: requestOrigin, 'Content-Type': 'application/json' },
})
const params = () => ({ params: Promise.resolve({}) }) as never
const depa = { id: 'acct-1', account_number: '3100456', bank_name: 'Avanza Bank', enabled: true, kind: 'bank' }

beforeEach(() => {
  vi.clearAllMocks(); reset()
  vi.stubEnv('NEXT_PUBLIC_APP_URL', origin)
  auth.mockResolvedValue({ user: { id: 'user-1' }, supabase })
  write.mockResolvedValue({ ok: true })
  browser.mockImplementation(() => Promise.resolve(Response.json({ id: 'x' }, { status: 201 })))
})

describe('Avanza browser routes', () => {
  it('starts an Avanza session with the company depå number only', async () => {
    orgCheck.mockResolvedValueOnce('5566778899')
    enqueue({ data: [depa], error: null })
    enqueue({ data: null, error: null })
    expect((await start(request('POST'), params())).status).toBe(201)
    expect(browser).toHaveBeenCalledWith('company-1', 'user-1', '/sessions', 'POST',
      { organizationNumber: '5566778899', bank: 'avanza', accountNumber: '3100456' })
  })
  it('takes a kapitalförsäkring\'s five-digit number', async () => {
    orgCheck.mockResolvedValueOnce('5566778899')
    enqueue({ data: [{ ...depa, account_number: '12345' }], error: null })
    enqueue({ data: null, error: null })
    expect((await start(request('POST'), params())).status).toBe(201)
    expect(browser).toHaveBeenCalledWith('company-1', 'user-1', '/sessions', 'POST',
      { organizationNumber: '5566778899', bank: 'avanza', accountNumber: '12345' })
  })
  it('asks only for rows from the day before the newest one on the depå', async () => {
    orgCheck.mockResolvedValueOnce('5566778899')
    enqueue({ data: [depa], error: null })
    enqueue({ data: { date: '2026-11-30' }, error: null })
    await start(request('POST'), params())
    expect(browser).toHaveBeenCalledWith('company-1', 'user-1', '/sessions', 'POST',
      { organizationNumber: '5566778899', bank: 'avanza', accountNumber: '3100456', fromDate: '2026-11-29' })
  })
  it('requires exactly one Avanza bank account with an account number', async () => {
    orgCheck.mockResolvedValueOnce('5566778899')
    enqueue({ data: [], error: null })
    const response = await start(request('POST'), params())
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'AVANZA_ACCOUNT_REQUIRED' })
    expect(browser).not.toHaveBeenCalled()
  })
  it('refuses a foreign origin before creating a bank session', async () => {
    expect((await start(request('POST', 'https://evil.test'), params())).status).toBe(403)
    expect(browser).not.toHaveBeenCalled()
  })
  it('reports availability and a missing depå account', async () => {
    enqueue({ data: [], error: null })
    expect(await (await available(request(), params())).json()).toEqual({ enabled: true, error: 'AVANZA_ACCOUNT_REQUIRED' })
  })
})
