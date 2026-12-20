import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import type { SupabaseClient } from '@supabase/supabase-js'
import { invoiceDatePeriodRefusal, type InvoiceDatePeriodRefusal } from '@/lib/invoices/invoice-date-period-refusal'
import { createInvoiceJournalEntry } from '@/lib/bookkeeping/invoice-entries'
import { issueBooksDocument } from '@/lib/bookkeeping/booking-mode'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { NON_ISSUED_INVOICE_STATUSES } from '@/lib/bookkeeping/matchable-statuses'
import {
  ACCRUAL_RELEASE_FAILED_WARNING,
  createSchedulesForCustomerInvoice,
} from '@/lib/bookkeeping/accruals/from-invoices'
import { emitInvoiceSent } from '@/lib/invoices/invoice-sent-event'
import { ensureInvoiceNumber, invoiceNumberingFailure } from '@/lib/invoices/ensure-invoice-number'
import type { CustomIssuanceLine } from '@/lib/invoices/issuance-custom-lines'
import { paidAtIssueBlockReason } from '@/lib/invoices/paid-at-issue'
import { paidAtIssueAccountRefusal, paidAtIssueOrderSeries } from '@/lib/invoices/paid-at-issue-accounts'
import { settleInvoicePayment } from '@/lib/invoices/settle-invoice-payment'
import { recordManualInvoiceDelivery } from '@/lib/invoices/invoice-deliveries'
import { renderInvoicePdfBuffer } from '@/lib/invoices/render-invoice-pdf'
import { standingSaleOf } from '@/lib/invoices/book-invoice-deferred'
import { snapshotInvoicePayee, type PrintedDefaultPayee } from '@/lib/invoices/invoice-payee'
import { invoicePdfFilename } from '@/lib/invoices/pdf-filename'
import { invoiceRequiresPaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { issuable, type IssueRefusal } from '@/lib/invoices/issuable'
import { invoiceLacksCustomer } from '@/lib/invoices/invoice-customer'
import { unlinkedVerifikatRefusal } from '@/lib/invoices/unlinked-verifikat'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { dbError } from '@/lib/errors/db-error'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { roundOre } from '@/lib/money'
import { createServiceClient } from '@/lib/supabase/server'
import type { Logger } from '@/lib/logger'
import type {
  CompanySettings,
  Customer,
  EntityType,
  Invoice,
  InvoiceItem,
} from '@/types'
import { linkBasisColumns } from '@/lib/links/stamp'

export interface IssuePartialFailure {
  step: string
  reason: string
}

/** Joined invoice row as the issuance flows fetch it. */
export type IssuableInvoice = Invoice & {
  customer?: (Customer & { name?: string }) | null
  items?: InvoiceItem[] | null
}

// issuable and IssueRefusal live in lib/invoices/issuable.ts (client-safe, so a
// confirm can ask before a number is taken); the doors read them from here.
export { issuable, type IssueRefusal }

/**
 * Whether a document can go out by email. A följesedel travels with the goods:
 * it is marked sent, never emailed (emailBlockReason, the editor's reading).
 */
export function emailRefusal(invoice: Pick<Invoice, 'document_type'>): IssueRefusal | null {
  return invoice.document_type === 'delivery_note' ? { code: 'INVOICE_SEND_DELIVERY_NOTE' } : null
}

/**
 * Which refusal a credit note gets at a door that issues ordinary invoices
 * (the agent's send and mark-sent): a credit note has its own issue step.
 */
export function creditNoteDoorRefusal(
  invoice: Pick<Invoice, 'status' | 'credited_invoice_id'>,
): IssueRefusal {
  // A cancelled credit note is not a valid document: no PDF goes to anyone.
  if (invoice.status === 'cancelled') return { code: 'INVOICE_SEND_CANCELLED' }
  if (invoice.status !== 'draft') return { code: 'INVOICE_SEND_CREDIT_NOTE_ISSUED' }
  return {
    code: invoice.credited_invoice_id ? 'INVOICE_SEND_CREDIT_NOTE_DRAFT' : 'INVOICE_CREDIT_NOTE_NOT_ISSUABLE',
  }
}

/**
 * Which refusal the agent's email send (gnubok_send_invoice) gives this
 * document: the code its staging and its approval (commitSendInvoice) both
 * refuse with, so the agent hears it before a person approves, not after.
 * That send emails and issues a draft. A credit note has its own step, a
 * följesedel is marked sent (emailRefusal), an issued invoice is issued
 * already, and a cancelled one is no faktura.
 */
export function emailSendRefusal(
  invoice: Pick<Invoice, 'status' | 'document_type' | 'credited_invoice_id' | 'total'>,
): IssueRefusal | null {
  if (isCreditNoteDocument(invoice)) return creditNoteDoorRefusal(invoice)
  const notEmailed = emailRefusal(invoice)
  if (notEmailed) return notEmailed
  if (invoice.status === 'cancelled') return { code: 'INVOICE_SEND_CANCELLED' }
  if (!(NON_ISSUED_INVOICE_STATUSES as readonly string[]).includes(invoice.status)) {
    return { code: 'INVOICE_ALREADY_SENT', details: { currentStatus: invoice.status } }
  }
  return null
}

/**
 * A draft with no moms_ruta that is not a sale with no ruta to state: an
 * imported draft, as every write path stamps one. Two sales have none. A
 * momsfri sale: a seller outside the VAT register and no VAT on the row;
 * deriveInvoiceVatHeader writes null for it, and recreating it writes null
 * again. And an outside_scope row without VAT (a räntefaktura): not a supply
 * made in Sweden, so no ruta whoever sells. The treatment alone does not say
 * the first: `exempt` also comes from an imported 0 % line, which the mapper
 * cannot tell from reverse charge or export, and from a seller leaving the
 * register with a VAT-bearing draft open. PATCH with items re-derives the
 * header, so those have a way out.
 *
 * v1 mark-sent and v1 send refuse it. No other door reads the column (nor do
 * the books or the declaration, which follow the accounts), so it is not part
 * of issuable.
 */
export function lacksMomsRuta(
  invoice: Pick<Invoice, 'moms_ruta' | 'vat_amount' | 'vat_treatment'>,
  settings: Pick<CompanySettings, 'vat_registered'>,
): boolean {
  if (invoice.moms_ruta) return false
  const noVat = Number(invoice.vat_amount) === 0
  const momsfriSale = settings.vat_registered === false && invoice.vat_treatment === 'exempt' && noVat
  const outsideScope = invoice.vat_treatment === 'outside_scope' && noVat
  return !momsfriSale && !outsideScope
}

export type IssueAndBookResult =
  | {
      ok: true
      journalEntryId: string | null
      partialFailures: IssuePartialFailure[]
    }
  | {
      ok: false
      errorCode: string
      details?: Record<string, unknown>
      /** A sentence written for the user (the series refusal names its numbers). */
      messageSv?: string
      messageEn?: string
      /**
       * INVOICE_MARK_SENT_BOOK_FAILED only: why no verifikat was posted, in
       * Swedish, and the engine's thrown refusal (see MarkSentAndBookResult),
       * so a door can answer with the engine's own code.
       */
      reason?: string
      bookingError?: unknown
    }

export interface IssueAndBookOptions {
  supabase: SupabaseClient
  companyId: string
  userId: string
  /**
   * The draft invoice (with customer + items joined). Never a credit note:
   * credit-note issuance lives in issue-credit-note.ts and stays on the
   * mark-sent route.
   */
  invoice: IssuableInvoice
  settings: CompanySettings
  log: Logger
  /**
   * User-edited journal lines from the mark-sent body. Bulk paths pass none:
   * generated lines book as-is.
   */
  customLines?: CustomIssuanceLine[] | null
  /**
   * The kontantfaktura (crm#1281, lib/invoices/paid-at-issue.ts): the invoice
   * is paid when it is issued, to this account on the fakturadatum.
   * The issue books no registration verifikat; the payment books the one
   * cash verifikat, in either accounting method. issueAndBookInvoice refuses
   * it before anything changes: a document that cannot be issued paid
   * (INVOICE_PAID_AT_ISSUE_NOT_ALLOWED, paidAtIssueBlockReason) and an
   * account outside 19xx, 1686 and the company's store payment-method
   * accounts (INVOICE_PAID_AT_ISSUE_ACCOUNT_NOT_ALLOWED,
   * paidAtIssueAccountRefusal). The dashboard and v1 mark-sent and the MCP
   * mark_invoice_sent approval all pass it here.
   */
  paidAtIssue?: { settlementAccountNumber: string } | null
  /**
   * The company default the sent document was rendered with
   * (readPrintedDefaultPayee): the status flip pins it, and the database
   * refuses the flip (INVOICE_PAYEE_CHANGED) when the default changed or was
   * removed after the render, so no invoice goes out printing an account its
   * row does not hold.
   */
  printedDefaultPayee?: PrintedDefaultPayee | null
}

/**
 * Archive the issued invoice's PDF as underlag so it remains retrievable even
 * if the invoice row is later cancelled. Shared between the mark-sent route
 * (real invoices and credit notes) and the bulk Bokför flow. Returns a partial
 * failure instead of throwing: the issuance itself already committed.
 */
export async function archiveIssuedInvoicePdf(args: {
  supabase: SupabaseClient
  companyId: string
  userId: string
  invoice: IssuableInvoice
  settings: CompanySettings
  journalEntryId: string | null
  originalInvoiceNumber?: string
  log: Logger
}): Promise<IssuePartialFailure | null> {
  const { supabase, companyId, userId, invoice, settings, journalEntryId, log } = args
  try {
    const items = ((invoice.items as InvoiceItem[] | null) ?? [])
      .slice()
      .sort((a, b) => a.sort_order - b.sort_order)

    // The DB status flip already happened, but the in-memory `invoice` is
    // stale and still reads 'draft': override here so the archived underlag
    // isn't stamped "UTKAST".
    // A kontantfaktura (crm#1281) was settled at issue: its underlag is the
    // paid receipt, BETALD with the date.
    const renderableInvoice = {
      ...(invoice as Invoice),
      status: invoice.status === 'paid' ? ('paid' as const) : ('sent' as const),
    }
    // The same render entry point as the send route, so the archived
    // underlag carries the same QR code as the document the customer holds
    // (and the preview): it used to archive no payment-link code at all.
    const { buffer: pdfBuffer } = await renderInvoicePdfBuffer({
      supabase,
      companyId,
      invoice: renderableInvoice,
      customer: invoice.customer as Customer,
      items,
      company: settings,
      originalInvoiceNumber: args.originalInvoiceNumber,
      paymentAccountRequired: invoiceRequiresPaymentAccount(invoice as Invoice),
    })

    const filename = invoicePdfFilename({
      companyName: settings.company_name,
      customerName: (invoice.customer as Customer).name,
      invoiceNumber: invoice.invoice_number,
      invoiceId: invoice.id,
      invoiceDate: invoice.invoice_date,
      documentType: invoice.document_type,
      isCreditNote: isCreditNoteDocument(invoice),
    })

    const pdfArrayBuffer = new Uint8Array(pdfBuffer).buffer as ArrayBuffer
    await uploadDocument(
      supabase,
      userId,
      companyId,
      {
        name: filename,
        buffer: pdfArrayBuffer,
        type: 'application/pdf',
      },
      {
        upload_source: 'system',
        journal_entry_id: journalEntryId ?? undefined,
        // The invoice's own PDF on the invoice's own verifikat.
        linkBasis: linkBasisColumns('system_derived'),
      },
    )
    return null
  } catch (err) {
    log.error('failed to archive invoice PDF on mark-sent', err as Error)
    return {
      step: 'pdf_archive',
      reason: 'Fakturans PDF kunde inte arkiveras.',
    }
  }
}

export type MarkSentAndBookResult =
  | {
      ok: true
      journalEntryId: string | null
      partialFailures: IssuePartialFailure[]
    }
  | {
      ok: false
      errorCode:
        | 'INVOICE_MARK_SENT_STATUS_FAILED'
        | 'INVOICE_MARK_SENT_RACE'
        | 'INVOICE_MARK_SENT_BOOK_FAILED'
        /** Issued, and whether its verifikat was posted could not be read: Bokför finishes it. */
        | 'INVOICE_MARK_SENT_BOOKING_UNREAD'
        /**
         * A verifikat for it is posted and the invoice does not name it: a
         * draft stays a draft, and a kontantfaktura whose own payment left
         * one stays issued. details.journal_entry_id.
         */
        | 'VOUCHER_POSTED_NOT_LINKED'
        | 'INVOICE_CUSTOMER_MISSING'
        /** printedDefaultPayee: the default account changed or was removed after the render. */
        | 'INVOICE_PAYEE_CHANGED'
        /** No open fiscal period on the invoice date (invoiceDatePeriodRefusal). */
        | InvoiceDatePeriodRefusal['errorCode']
        /** paidAtIssue only: the payment at issue was refused (settleInvoicePayment's code). */
        | PaidAtIssueSettleFailureCode
      /** INVOICE_BOOK_NO_FISCAL_PERIOD and PERIOD_LOCKED: the invoice date, as the Bokför step answers them. */
      details?: Record<string, unknown>
      /** INVOICE_BOOK_NO_FISCAL_PERIOD: the sentence that names the date and what to do. */
      messageSv?: string
      messageEn?: string
      /**
       * INVOICE_MARK_SENT_BOOK_FAILED only: why no verifikat was posted, in
       * Swedish (the engine's refusal, such as a required dimension or an
       * archived dimension value), so the caller can show it where the user
       * can fix it.
       */
      reason?: string
      /** INVOICE_MARK_SENT_BOOK_FAILED only: the engine's thrown refusal. */
      bookingError?: unknown
    }

/** The settleInvoicePayment refusals a kontantfaktura's payment at issue can answer with. */
export type PaidAtIssueSettleFailureCode =
  | 'MATCH_AMOUNT_EXCEEDS_REMAINING'
  | 'INVOICE_PAID_CASH_PARTIAL_UNSUPPORTED'
  | 'INVOICE_PAID_NO_FISCAL_PERIOD'
  | 'INVOICE_PAID_BOOK_FAILED'
  | 'INVOICE_PAID_NOT_PAYABLE'
  | 'INVOICE_QUOTE_NOT_PAYABLE'
  | 'INVOICE_PAID_RACE'
  | 'PAYMENT_DATE_IN_FUTURE'

/**
 * The issue step every path runs BEFORE an invoice reaches anyone: compare-
 * and-set the numbered draft to 'sent', then (a real invoice that books at
 * issue under faktureringsmetoden) post and link its revenue verifikat.
 *
 * Fail closed: when the verifikat is not posted, the status goes back to
 * draft and the result is ok:false, so no caller delivers, or reports as
 * sent, an invoice the ledger does not have. One whose booking failed when the
 * books could not be read either stays issued
 * (INVOICE_MARK_SENT_BOOKING_UNREAD). Callers deliver only after
 * ok:true: mark-sent and bulk Bokför (issueAndBookInvoice below), the email
 * send route and the recurring auto-send. Deferred booking (#967) and
 * kontantmetoden flip the status without a verifikat, as mark-sent always
 * has. The compare-and-set is also the single-winner lock: of two concurrent
 * issuers only one gets past it, so the verifikat is never posted twice.
 */
export async function markInvoiceSentAndBook(
  opts: IssueAndBookOptions,
): Promise<MarkSentAndBookResult> {
  const { supabase, companyId, userId, invoice, settings, log } = opts
  const customLines = opts.customLines ?? null
  const id = invoice.id

  // No buyer, no invoice (crm#263): a draft whose customer was deleted is
  // never issued, whichever path tries. Checked before the status flip, so
  // nothing has changed when it refuses.
  if (invoiceLacksCustomer(invoice)) {
    return { ok: false, errorCode: 'INVOICE_CUSTOMER_MISSING' }
  }

  const entityType = await resolveCompanyEntityType(supabase, companyId, settings.entity_type)

  // Only a faktura books at issue (not proformas, quotes or delivery notes):
  // the same predicate the send dialog describes the outcome with.
  const booksOnIssue = issueBooksDocument(invoice, settings)

  // A draft can have a verifikat: one whose answer was lost landed after the
  // invoice was put back to draft. Refused before anything changes, never
  // linked: a draft can be edited, and the verifikat books what it was.
  if (booksOnIssue || opts.paidAtIssue) {
    try {
      const refusal = await unlinkedVerifikatRefusal(supabase, companyId, [id], 'payment_with_sale')
      if (refusal) return { ok: false, errorCode: refusal.code, details: { ...refusal.details } }
    } catch (err) {
      log.error('issue stopped: a verifikat already posted could not be ruled out', err as Error, { invoiceId: id })
      return { ok: false, errorCode: 'INVOICE_MARK_SENT_BOOK_FAILED' }
    }
  }

  // Compare-and-set prevents two concurrent requests from posting two journal
  // entries for the same draft.
  const printed = opts.printedDefaultPayee ?? null
  // Compare the account selection that was used to prepare the issue.
  const expectedAccount = (invoice as Invoice).payment_cash_account_id ?? null
  const draft = (printed
    ? supabase.from('invoices').update({
        status: 'sent', payment_cash_account_id: printed.cashAccountId, payment_details: printed.payee,
      })
    : supabase.from('invoices').update({ status: 'sent' }))
    .eq('id', id)
    .eq('company_id', companyId)
    .eq('status', 'draft')
  const matchingAccount = expectedAccount
    ? draft.eq('payment_cash_account_id', expectedAccount)
    : draft.is('payment_cash_account_id', null)
  const { data: updatedRows, error: updateError } = await (printed
    ? matchingAccount.is('payment_details', null)
    : matchingAccount).select('id')

  if (updateError) {
    // The trigger's refusal, or the pinned account deleted under it (FK).
    if (updateError.message?.includes('INVOICE_PAYEE_CHANGED') || (printed && updateError.code === '23503')) {
