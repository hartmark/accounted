import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))
const fileInboxDelivery = vi.hoisted(() => vi.fn())
const recordDocumentArrival = vi.hoisted(() => vi.fn())
vi.mock('@/lib/digital-mailboxes/receive', () => ({ inboxServices: async () => ({ fileInboxDelivery }) }))
vi.mock('@/lib/intake/arrivals', () => ({ recordDocumentArrival }))

import { Tele2BundleSchema, fileTele2Invoices, tele2InvoiceReview, tele2KnownNumbers, type Tele2Bundle } from '../tele2'

const log = { warn: vi.fn(), error: vi.fn() }

/** arrivals reads answer from `refs` (source_ref values of earlier Tele2 filings). */
function supabaseStub(refs: string[]) {
  const filters: Array<[string, string, unknown]> = []
  const chain: Record<string, unknown> = {}
  const self = () => chain
  chain.select = self
  chain.order = self
  chain.limit = self
  chain.eq = (col: string, val: unknown) => { filters.push(['eq', col, val]); return chain }
  chain.like = (col: string, val: unknown) => { filters.push(['like', col, val]); return chain }
  chain.then = (resolve: (v: unknown) => unknown) => resolve({ data: refs.map(source_ref => ({ source_ref })), error: null })
  return { client: { from: () => chain } as unknown as SupabaseClient, filters }
}

const pdf = (n: string) => Buffer.from(`%PDF-1.4 invoice ${n}`)
const invoice = (key: string, date: string | null, body = pdf(key)) => ({
  key, number: /^\d+$/.test(key) ? key : null, date, dueDate: null, total: 1249, vat: 249.8, ocr: null,
  fileName: `Tele2 - ${key}.pdf`, sha256: createHash('sha256').update(body).digest('hex'), pdf: body.toString('base64'),
})
const ctx = (supabase: SupabaseClient) => ({ supabase, companyId: 'company-1', userId: 'user-1', log })

describe('Tele2 invoices into the Inkorg', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    let n = 0
    fileInboxDelivery.mockImplementation(async () => ({ document_id: `doc-${++n}`, inbox_item_id: `item-${n}`, deduplicated: false }))
  })

  it('the bundle schema takes what the worker sends, with unread fields as null', () => {
    const bundle: Tele2Bundle = { source: 'tele2', invoices: [invoice('9100000001', '2026-11-05'), invoice(`sha256:${'a'.repeat(64)}`, null)] }
    expect(Tele2BundleSchema.safeParse(bundle).success).toBe(true)
    expect(Tele2BundleSchema.safeParse({ ...bundle, invoices: [{ ...bundle.invoices[0], key: '12' }] }).success).toBe(false)
  })

  it('files each chosen invoice once, as a supplier invoice from Tele2 with a portal arrival keyed tele2:<key>', async () => {
    const { client } = supabaseStub(['tele2:9100000002'])
    const bundle: Tele2Bundle = { source: 'tele2', invoices: [invoice('9100000003', '2026-12-05'), invoice('9100000001', '2026-10-05'), invoice('9100000002', '2026-11-05')] }
    const results = await fileTele2Invoices(ctx(client), bundle, ['9100000001', '9100000002'])
    expect(results.map(r => [r.key, r.outcome])).toEqual([['9100000001', 'filed'], ['9100000002', 'already']])
    expect(fileInboxDelivery).toHaveBeenCalledTimes(1)
    expect(fileInboxDelivery.mock.calls[0]![1]).toMatchObject({
      userId: 'user-1', companyId: 'company-1', kindHint: 'supplier_invoice', senderName: 'Tele2',
      file: { name: 'Tele2 - 9100000001.pdf', type: 'application/pdf' },
      channelContext: { intake_source: 'portal', external_ref: '9100000001' },
    })
    expect(recordDocumentArrival.mock.calls[0]![1]).toMatchObject({
      source: 'portal', sourceRef: 'tele2:9100000001', documentId: 'doc-1', inboxItemId: 'item-1', fetchedBy: { type: 'user', user_id: 'user-1' },
    })
  })

  it('refuses a PDF whose bytes do not match its checksum, and goes on with the others', async () => {
    const { client } = supabaseStub([])
    const tampered = { ...invoice('9100000001', '2026-10-05'), pdf: pdf('other').toString('base64') }
    const results = await fileTele2Invoices(ctx(client), { source: 'tele2', invoices: [tampered, invoice('9100000002', '2026-11-05')] })
    expect(results.map(r => [r.key, r.outcome])).toEqual([['9100000001', 'failed'], ['9100000002', 'filed']])
    expect(fileInboxDelivery).toHaveBeenCalledTimes(1)
  })

  it('a PDF the Inkorg already holds counts as already there', async () => {
    const { client } = supabaseStub([])
    fileInboxDelivery.mockResolvedValueOnce({ document_id: 'doc-9', inbox_item_id: 'item-9', deduplicated: true })
    const results = await fileTele2Invoices(ctx(client), { source: 'tele2', invoices: [invoice('9100000001', '2026-10-05')] })
    expect(results[0]!.outcome).toBe('already')
    // Recorded anyway, so the next fetch skips it without asking the Inkorg.
    expect(recordDocumentArrival).toHaveBeenCalledTimes(1)
  })

  it('the review marks invoices already filed, sorted by date, without PDF bytes', async () => {
    const { client } = supabaseStub(['tele2:9100000002'])
    const rows = await tele2InvoiceReview(client, 'company-1', { source: 'tele2', invoices: [invoice('9100000002', '2026-11-05'), invoice('9100000001', '2026-10-05')] })
    expect(rows.map(r => [r.key, r.filed])).toEqual([['9100000001', false], ['9100000002', true]])
    expect(rows.every(r => !('pdf' in r) && !('sha256' in r))).toBe(true)
  })

  it('the worker is told only the invoice numbers already filed, never PDF hashes', async () => {
    const { client, filters } = supabaseStub(['tele2:9100000002', `tele2:sha256:${'b'.repeat(64)}`, 'tele2:9100000001'])
    expect(await tele2KnownNumbers(client, 'company-1')).toEqual(['9100000002', '9100000001'])
    expect(filters).toContainEqual(['eq', 'source', 'portal'])
    expect(filters).toContainEqual(['like', 'source_ref', 'tele2:%'])
  })
})
