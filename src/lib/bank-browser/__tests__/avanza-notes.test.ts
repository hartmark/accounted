import { beforeEach, describe, expect, it, vi } from 'vitest'
const { upload, attach } = vi.hoisted(() => ({ upload: vi.fn(), attach: vi.fn() }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/core/documents/document-service', () => ({ uploadDocument: upload }))
vi.mock('@/lib/transactions/document-attach', () => ({ attachDocumentToTransaction: attach }))
import { attachAvanzaNotes } from '../avanza-notes'

const pdf = Buffer.from('%PDF-1.4 nota').toString('base64')
const note = (over = {}) => ({ noteId: '1700000001', accountId: '1234567', type: 'BUY', date: '2026-12-03', amount: -500, currency: 'SEK', description: 'Exempel AB', pdf, ...over })
const row = (id: string, over = {}) => ({ id, date: '2026-12-03', amount: -500, description: 'Exempel AB', document_id: null, merchant_name: null, counterparty_account: null, counterparty_iban: null, journal_entry_id: null, ...over })
const supabase = (rows: unknown[]) => ({ from: () => ({ select: () => { const q = { eq: () => q, gte: () => q, order: () => q, limit: async () => ({ data: rows, error: null }) }; return q } }) })
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  upload.mockResolvedValue({ id: 'doc-1' })
  attach.mockResolvedValue({ ok: true, data: {} })
})

describe('Avanza notor on the depå rows', () => {
  it('archives the nota of a buy on its row, once per nota', async () => {
    const ctx = { supabase: supabase([row('r1'), row('r2', { date: '2026-12-04', amount: 12.5 })]) as never, companyId: 'c', userId: 'u', log: log as never }
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [note()] })).toBe(1)
    expect(upload.mock.calls[0][3]).toMatchObject({ name: 'Avanza köpnota 2026-12-03 Exempel AB.pdf' })
    expect(upload.mock.calls[0][4]).toMatchObject({ idempotency_key: 'avanza-note:1234567:1700000001', extractionOwner: 'none' })
    expect(attach).toHaveBeenCalledWith(expect.anything(), 'r1', 'doc-1')
  })

  it('leaves a row that has underlag, a nota of another amount and an unreadable answer alone', async () => {
    const ctx = { supabase: supabase([row('r1', { document_id: 'd' })]) as never, companyId: 'c', userId: 'u', log: log as never }
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [note()] })).toBe(0)
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [note({ amount: -50, currency: 'USD' })] })).toBe(0)
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: [note({ pdf: Buffer.from('<html>').toString('base64') })] })).toBe(0)
    expect(await attachAvanzaNotes(ctx, 'acc', { documents: 'x' })).toBe(0)
    expect(upload).not.toHaveBeenCalled()
  })
})
