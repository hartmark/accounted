import 'server-only'
import { z } from 'zod'
import { isoDateSchema } from '@/lib/invariants/zod'
import { archiveBankDocument, bankDocumentName, bankRowsSince, matchBankItems, toOre, type ArchiveContext } from './bank-row-documents'

/**
 * Avanza's contract notes (notor) for the depå rows a sync brought in: the worker read them in
 * the same login (collectDocuments in services/northmill-browser/avanza.mjs), each with the row's
 * date and amount as the statement states them. A buy, sell or dividend gets its nota as underlag.
 */
const notes = z.object({ documents: z.array(z.object({
  noteId: z.string().regex(/^[A-Za-z0-9_]{1,40}$/),
  accountId: z.string(),
  type: z.string().max(40),
  date: isoDateSchema,
  amount: z.number().finite(),
  currency: z.string().max(10).nullable(),
  description: z.string().max(200),
  pdf: z.base64(),
})).max(60) })

const KIND: Record<string, string> = { BUY: 'köpnota', SELL: 'säljnota', DIVIDEND: 'utdelning', FOREX: 'valutaväxling', FOREIGN_TAX: 'källskatt' }

/** Archive each nota on the row it belongs to; returns how many rows got one. */
export async function attachAvanzaNotes(ctx: ArchiveContext, cashAccountId: string, report: unknown): Promise<number> {
  const parsed = notes.safeParse(report)
  if (!parsed.success) { ctx.log.warn('avanza notes unreadable'); return 0 }
  // Matched on the statement's own amount: a nota in another currency finds no row and stays out.
  const documents = parsed.data.documents
  if (documents.length === 0) return 0
  const from = documents.reduce((min, d) => (d.date < min ? d.date : min), documents[0].date)
  const rows = await bankRowsSince(ctx.supabase, ctx.companyId, cashAccountId, from)
  const matched = matchBankItems(rows, documents.map((d) => ({ ...d, amountOre: toOre(d.amount), text: d.description })))
  let attached = 0
  for (const row of rows) {
    const note = matched.get(row.id)
    if (!note || row.document_id) continue
    const pdf = Buffer.from(note.pdf, 'base64')
    if (pdf.subarray(0, 5).toString() !== '%PDF-') continue
    if (await archiveBankDocument(ctx, row, {
      key: `avanza-note:${note.accountId}:${note.noteId}`,
      name: bankDocumentName('Avanza', KIND[note.type] ?? 'nota', note.date, note.description),
      pdf,
    })) attached++
  }
  return attached
}
