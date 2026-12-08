import 'server-only'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { inboxServices } from '@/lib/digital-mailboxes/receive'
import { recordDocumentArrival } from '@/lib/intake/arrivals'
import type { Logger } from '@/lib/logger'
import { isoDateSchema as isoDate } from '@/lib/invariants/zod'

/**
 * Tele2 invoices fetched by the private browser worker (Mitt Tele2, BankID), filed in the Inkorg
 * the way a Kivra document is: each PDF goes through the invoice-inbox pipeline as a supplier
 * invoice from Tele2 (content dedupe, reading, Arkiv), nothing is booked, and the person matches
 * it to the invoice already registered or registers it there. Each filed invoice is an arrival
 * under the door 'portal' with source_ref `tele2:<key>` (its invoice number, or the PDF's hash
 * when none was read), so one invoice is filed once however often it is fetched.
 */
export const TELE2_PORTAL_SOURCE = 'portal'
export const TELE2_SENDER = 'Tele2'
const REF_PREFIX = 'tele2:'

const money = z.number().finite().min(-1_000_000).max(1_000_000)

export const Tele2BundleSchema = z.object({
  source: z.literal('tele2'),
  invoices: z.array(z.object({
    key: z.string().regex(/^(?:\d{5,20}|sha256:[0-9a-f]{64})$/),
    number: z.string().regex(/^\d{5,20}$/).nullable(),
    date: isoDate.nullable(),
    dueDate: isoDate.nullable(),
    total: money.nullable(),
    vat: money.nullable(),
    ocr: z.string().regex(/^\d{5,25}$/).nullable(),
    fileName: z.string().min(1).max(200),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    pdf: z.string().min(1),
  })).max(100),
})
export type Tele2Bundle = z.infer<typeof Tele2BundleSchema>
export type Tele2Invoice = Tele2Bundle['invoices'][number]

export const tele2SourceRef = (key: string) => `${REF_PREFIX}${key}`

/** Keys of the Tele2 invoices this company's Inkorg already received. */
export async function filedTele2Keys(supabase: SupabaseClient, companyId: string): Promise<Set<string>> {
  const { data, error } = await supabase.from('arrivals').select('source_ref')
    .eq('company_id', companyId).eq('source', TELE2_PORTAL_SOURCE).like('source_ref', `${REF_PREFIX}%`)
  if (error) throw new Error(`Tele2 arrival lookup failed: ${error.message}`)
  return new Set(((data ?? []) as { source_ref: string | null }[])
    .map(r => r.source_ref?.slice(REF_PREFIX.length) ?? '').filter(Boolean))
}

/** Invoice numbers already filed, newest first, at most 200 (the worker's limit): it skips those rows. */
export async function tele2KnownNumbers(supabase: SupabaseClient, companyId: string): Promise<string[]> {
  const { data, error } = await supabase.from('arrivals').select('source_ref')
    .eq('company_id', companyId).eq('source', TELE2_PORTAL_SOURCE).like('source_ref', `${REF_PREFIX}%`)
    .order('received_at', { ascending: false }).limit(400)
  if (error) return []
  return ((data ?? []) as { source_ref: string | null }[])
    .map(r => r.source_ref?.slice(REF_PREFIX.length) ?? '')
    .filter(key => /^\d{5,20}$/.test(key))
    .slice(0, 200)
}

const byDate = (a: Tele2Invoice, b: Tele2Invoice) => (a.date ?? '').localeCompare(b.date ?? '') || a.key.localeCompare(b.key)

/** What the review shows: the facts of each fetched invoice, without its PDF bytes. */
export async function tele2InvoiceReview(supabase: SupabaseClient, companyId: string, bundle: Tele2Bundle) {
  const filed = await filedTele2Keys(supabase, companyId)
  return [...bundle.invoices].sort(byDate)
    .map(({ pdf: _pdf, sha256: _sha, ...facts }) => ({ ...facts, filed: filed.has(facts.key) }))
}

export interface Tele2Filing {
  key: string
  number: string | null
  date: string | null
  total: number | null
  fileName: string
  /** filed: a new Inkorg item; already: filed before (or the same PDF was already in the Inkorg). */
  outcome: 'filed' | 'already' | 'failed'
  inboxItemId?: string
  error?: string
}

/**
 * File the chosen invoices of the bundle (all when `keys` is omitted) in the Inkorg. Each
 * invoice stands alone: one failure does not stop the others.
 */
export async function fileTele2Invoices(
  ctx: { supabase: SupabaseClient; companyId: string; userId: string; log: Pick<Logger, 'warn' | 'error'> },
  bundle: Tele2Bundle,
  keys?: readonly string[],
): Promise<Tele2Filing[]> {
  const { supabase, companyId, userId, log } = ctx
  const filed = await filedTele2Keys(supabase, companyId)
  const chosen = keys ? new Set(keys) : null
  const services = await inboxServices()
  const results: Tele2Filing[] = []
  for (const invoice of [...bundle.invoices].sort(byDate)) {
    if (chosen && !chosen.has(invoice.key)) continue
    const base = { key: invoice.key, number: invoice.number, date: invoice.date, total: invoice.total, fileName: invoice.fileName }
    if (filed.has(invoice.key)) { results.push({ ...base, outcome: 'already' }); continue }
    try {
      const pdf = Buffer.from(invoice.pdf, 'base64')
      if (pdf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('not a PDF')
      if (createHash('sha256').update(pdf).digest('hex') !== invoice.sha256) throw new Error('checksum mismatch')
      const subject = invoice.number ? `Faktura ${invoice.number}` : null
      const delivered = await services.fileInboxDelivery(supabase, {
        userId,
        companyId,
        file: { name: invoice.fileName, buffer: pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer, type: 'application/pdf' },
        kindHint: 'supplier_invoice',
        senderName: TELE2_SENDER,
        subject,
        channelContext: { intake_source: TELE2_PORTAL_SOURCE, external_ref: invoice.key },
      })
      await recordDocumentArrival(supabase, {
        companyId,
        source: TELE2_PORTAL_SOURCE,
        documentId: delivered.document_id,
        inboxItemId: delivered.inbox_item_id,
        sourceRef: tele2SourceRef(invoice.key),
        fetchedBy: { type: 'user', user_id: userId },
        sender: { name: TELE2_SENDER },
        subject,
        sourceMeta: { portal: 'tele2', invoice_number: invoice.number, invoice_date: invoice.date, due_date: invoice.dueDate, total: invoice.total, ocr: invoice.ocr },
      })
      filed.add(invoice.key)
      results.push({ ...base, outcome: delivered.deduplicated ? 'already' : 'filed', inboxItemId: delivered.inbox_item_id })
    } catch (failure) {
      log.error('tele2 invoice filing failed', failure as Error, { key: invoice.key })
      results.push({ ...base, outcome: 'failed', error: 'FILING_FAILED' })
    }
  }
  return results
}
