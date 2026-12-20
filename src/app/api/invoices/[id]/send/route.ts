import { NextResponse } from 'next/server'
import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import { emitInvoiceSent } from '@/lib/invoices/invoice-sent-event'
import { renderInvoicePdfBuffer } from '@/lib/invoices/render-invoice-pdf'
import { readPrintedDefaultPayee, snapshotInvoicePayee } from '@/lib/invoices/invoice-payee'
import { getEmailService } from '@/lib/email/service'
import { sendOutcome } from '@/lib/email/send-outcome'
import { resolveInvoiceSender } from '@/lib/email/invoice-sender'
import {
  generateInvoiceEmailHtml,
  generateInvoiceEmailText,
  generateInvoiceEmailSubject,
} from '@/lib/email/invoice-templates'
import { isBookkeepingError } from '@/lib/bookkeeping/errors'
import {
  archiveIssuedInvoicePdf,
  emailRefusal,
  issuable,
  markInvoiceSentAndBook,
  restoreUnbookedDraft,
  type IssuableInvoice,
} from '@/lib/invoices/issue-and-book-invoice'
import { linkToJournalEntry } from '@/lib/core/documents/document-service'
import { ensureInvoiceNumber, invoiceNumberingFailure } from '@/lib/invoices/ensure-invoice-number'
import { invoicePdfFilename } from '@/lib/invoices/pdf-filename'
import {
  creditIssueFailureCode,
  issueCreditNote,
  type CreditNoteOriginalInvoice,
} from '@/lib/invoices/issue-credit-note'
import { applyPaymentLinkToInvoice } from '@/lib/extensions/payment-links'
import {
  reserveInvoiceDelivery,
  sendTrackedInvoiceEmail,
  InvoiceDeliverySnapshotError,
} from '@/lib/invoices/invoice-deliveries'
import { loadInvoiceEmailAttachments } from '@/lib/invoices/invoice-attachments'
import { withRouteContext } from '@/lib/api/with-route-context'
import { getActor } from '@/lib/bookkeeping/actor-context'
import { runWithActor } from '@/lib/bookkeeping/actor-context-node'
import { SendInvoiceSchema } from '@/lib/api/schemas'
import { parseCustomIssuanceLines } from '@/lib/invoices/issuance-custom-lines'
import {
  EMAIL_PATTERN,
  exceedsInvoiceEmailRecipientLimit,
  findAdditionalInvoiceRecipientCollisions,
  invoiceEmailRecipientCount,
  resolveInvoiceEmailRecipients,
  resolveInvoiceReplyTo,
} from '@/lib/invoices/email-recipients'
import { invoiceRequiresPaymentAccount, resolveInvoicePaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { invoiceLacksCustomer } from '@/lib/invoices/invoice-customer'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { guardSandbox } from '@/lib/sandbox/guard'
import type {
  AccountingMethod,
  CompanySettings,
  CreditNote,
  Customer,
  Invoice,
  InvoiceItem,
} from '@/types'
import { scheduleCollectionForwardDrain } from '@/lib/collections/forward-hook'
import { linkBasisColumns } from '@/lib/links/stamp'
import { freeEmailLimitResponse } from '@/lib/usage/free-email-response'

export const POST = withRouteContext(
  'invoice.send',
  async (request, ctx, { params }: { params: Promise<{ id: string }> }) => {
    const { id } = await params
    const { user, supabase, companyId, log, requestId } = ctx
    const opLog = log.child({ invoiceId: id })

    // Optional body: user-edited issuance lines. Read here; validated after
    // the ownership fetch below (no payload feedback for foreign invoices)
    // but still long BEFORE the email leaves: after delivery the pipeline
    // only degrades to PARTIAL. Same contract as mark-sent.
    let rawBody: unknown
    const bodyText = await request.text()
    if (bodyText) {
      try {
        rawBody = JSON.parse(bodyText)
      } catch {
        // Malformed JSON must not silently fall back to generated lines.
        return NextResponse.json({ error: 'Ogiltig förfrågan' }, { status: 400 })
      }
    }

    // The sandbox must never deliver a real email to a real customer: block
    // the entire send pipeline (PDF render + Resend send + status flip).
    const blocked = await guardSandbox(supabase, companyId)
    if (blocked) return blocked

    // Every plan emails: without email_send, up to the month's free emails (lib/usage/free-email.ts).
    const emailLimit = await freeEmailLimitResponse(companyId, opLog, requestId)
    if (emailLimit) return emailLimit

    const emailService = await getEmailService()
    if (!emailService.isConfigured()) {
      return errorResponseFromCode('INVOICE_SEND_EMAIL_NOT_CONFIGURED', opLog, { requestId })
    }

    const { data: invoice, error: invoiceError } = await supabase
      .from('invoices')
      .select(`
        *,
        customer:customers(*),
        items:invoice_items(*)
      `)
      .eq('id', id)
      .eq('company_id', companyId)
      .single()

    if (invoiceError || !invoice) {
      return errorResponseFromCode('INVOICE_PAID_NOT_FOUND', opLog, { requestId })
    }

    const isCreditNote = !!invoice.credited_invoice_id
    const isCreditDeliveryRetry = isCreditNote && invoice.status === 'sent'

    // A cancelled invoice keeps its F-series number for compliance with ML 17
    // kap 24§ but is not a valid faktura: sending it would deliver a
    // "MAKULERAD" PDF as if it were live. Checked before the generic draft
    // guard below for the more specific error message.
    if (invoice.status === 'cancelled') {
      return errorResponseFromCode('INVOICE_SEND_CANCELLED', opLog, { requestId })
    }

    const notEmailed = emailRefusal(invoice)
    if (notEmailed) return errorResponseFromCode(notEmailed.code, opLog, { requestId })

    // Only drafts may enter the send pipeline. The UI already hides Send for
    // non-drafts, but a direct POST against an issued invoice would re-email
    // the customer and post a SECOND revenue verifikat
    // (createInvoiceJournalEntry has no dedup), overwriting journal_entry_id
    // and orphaning the first entry. Mirrors the v1 route and the MCP commit
    // executor, which both reject non-drafts.
    if (invoice.status !== 'draft' && !isCreditDeliveryRetry) {
      return errorResponseFromCode('INVOICE_ALREADY_SENT', opLog, {
        requestId,
        details: { currentStatus: invoice.status },
      })
    }

    const bodyResult = SendInvoiceSchema.safeParse(rawBody ?? {})
    if (!bodyResult.success) {
      opLog.warn('send validation failed')
      return NextResponse.json(
        { error: 'Ogiltig förfrågan', details: bodyResult.error.flatten() },
        { status: 400 },
      )
    }

    const linesResult = parseCustomIssuanceLines(
      bodyResult.data.lines ? { lines: bodyResult.data.lines } : undefined,
    )
    if (!linesResult.ok) {
      if (linesResult.error === 'invalid_body') {
        opLog.warn('send validation failed')
        return NextResponse.json(
          { error: 'Ogiltig förfrågan', details: linesResult.details },
          { status: 400 },
        )
      }
      return errorResponseFromCode(
        linesResult.error === 'unbalanced'
          ? 'INVOICE_MARK_SENT_LINES_UNBALANCED'
          : 'INVOICE_MARK_SENT_LINES_INVALID',
        opLog,
        { requestId, details: linesResult.details },
      )
    }
    const customLines = linesResult.lines

    // Custom lines only apply where send books inline; elsewhere they are
    // deliberately ignored (documented in MarkInvoiceSentSchema). Logged for
    // audit visibility instead of vanishing silently.
    if (customLines && isCreditNote) {
      opLog.warn('send: custom lines ignored (credit notes book via issueCreditNote)', {
        lineCount: customLines.length,
      })
    }

    // The customer was deleted while the draft pointed at it (crm#263):
    // there is nobody to send it to, and reading its email would throw.
    if (invoiceLacksCustomer(invoice)) {
      return errorResponseFromCode('INVOICE_CUSTOMER_MISSING', opLog, { requestId })
    }
    const customer = invoice.customer as Customer
    if (!customer.email?.trim() || !EMAIL_PATTERN.test(customer.email.trim())) {
      return errorResponseFromCode('INVOICE_SEND_NO_CUSTOMER_EMAIL', opLog, {
        requestId,
        details: { customerId: customer.id },
      })
    }

    // Read the default first so a removed default cannot fall back to older company settings.
    const configuredPayee = isCreditNote ? null : await readPrintedDefaultPayee(supabase, companyId!, invoice as Invoice)

    const { data: company, error: companyError } = await supabase
      .from('company_settings')
      .select('*')
      .eq('company_id', companyId)
      .single()

    if (companyError || !company) {
      return errorResponseFromCode('INVOICE_SEND_COMPANY_SETTINGS_MISSING', opLog, { requestId })
    }

    // Freeze the chosen bank account's payee at issue (no-op without a choice).
    const payeeSnapshot = await snapshotInvoicePayee(supabase, companyId, invoice as Invoice)
    if (!payeeSnapshot.ok) {
      return errorResponseFromCode(payeeSnapshot.code, opLog, { requestId, details: payeeSnapshot.details })
    }
    ;(invoice as Invoice).payment_details = payeeSnapshot.payee
    // A linked credit note takes its own issue step below.
    const refused = isCreditNote ? null : issuable(invoice as Invoice, company as CompanySettings)
    if (refused) return errorResponseFromCode(refused.code, opLog, { requestId, details: refused.details })
    const paymentAccountRequired = invoiceRequiresPaymentAccount(invoice as Invoice)

    const hasAdditionalRecipients =
      (bodyResult.data.additional_cc?.length ?? 0) > 0
      || (bodyResult.data.additional_bcc?.length ?? 0) > 0
    // Fixed recipients are owner/admin-approved company routing and apply to
    // every writable sender. Only a new per-send disclosure needs this fresh
    // role check.
    if (hasAdditionalRecipients) {
      const { data: membership, error: membershipError } = await supabase
        .from('company_members')
        .select('role')
        .eq('company_id', companyId)
        .eq('user_id', user.id)
        .maybeSingle()

      if (membershipError) {
        opLog.error('failed to authorize custom invoice recipients', membershipError)
        return errorResponseFromCode('INTERNAL_ERROR', opLog, { requestId })
      }
      if (!membership || !['owner', 'admin'].includes(membership.role)) {
        return errorResponseFromCode('FORBIDDEN', opLog, {
          requestId,
          details: { required_roles: ['owner', 'admin'] },
        })
      }
    }

    const recipientInput = {
      to: customer.email,
      configuredCc: company.invoice_email_cc_addresses,
      configuredBcc: company.invoice_email_bcc_addresses,
      customerCc: customer.invoice_email_cc_addresses,
      customerBcc: customer.invoice_email_bcc_addresses,
      additionalCc: bodyResult.data.additional_cc,
      additionalBcc: bodyResult.data.additional_bcc,
    }
    const recipientCollisions = findAdditionalInvoiceRecipientCollisions(recipientInput)
    if (recipientCollisions.length > 0) {
      return errorResponseFromCode('VALIDATION_ERROR', opLog, {
        requestId,
        details: { field: 'recipients', collisions: recipientCollisions },
      })
    }
    const recipients = resolveInvoiceEmailRecipients(recipientInput)
    if (recipients.to.length === 0) {
      return errorResponseFromCode('INVOICE_SEND_NO_CUSTOMER_EMAIL', opLog, {
        requestId,
        details: { customerId: customer.id },
      })
    }
    if (exceedsInvoiceEmailRecipientLimit(recipients)) {
      return errorResponseFromCode('INVOICE_SEND_TOO_MANY_RECIPIENTS', opLog, {
        requestId,
        details: { recipient_count: invoiceEmailRecipientCount(recipients) },
      })
    }

    const items = (invoice.items as InvoiceItem[]).sort((a, b) => a.sort_order - b.sort_order)

    let originalInvoice: CreditNoteOriginalInvoice | undefined
    let originalInvoiceNumber: string | undefined
    if (invoice.credited_invoice_id) {
      const { data: original, error: originalError } = await supabase
        .from('invoices')
        .select('id, invoice_number, external_invoice_number, status, journal_entry_id, paid_at, paid_amount, total')
        .eq('id', invoice.credited_invoice_id)
        .eq('company_id', companyId)
        .maybeSingle()

      if (originalError) return errorResponse(originalError, opLog, { requestId })
      if (!original) {
        return errorResponseFromCode('INVOICE_CREDIT_ORIGINAL_NOT_FOUND', opLog, { requestId })
      }

      originalInvoice = original as CreditNoteOriginalInvoice
      // Self-billed originals carry their number in external_invoice_number
      // (invoice_number is null by design); without the fallback the
      // credit-note PDF loses its ML 17 kap 22 reference to the original
      // (issue #1820).
      originalInvoiceNumber =
        original.invoice_number ?? original.external_invoice_number ?? undefined
    }

    // Preflight render: validate the PDF pipeline BEFORE consuming an F-series
    // number. If the row is already numbered (retry path), skip: we'd just
    // render twice for no gain.
    const isFreshAllocation = !invoice.invoice_number
    if (isFreshAllocation) {
      try {
        await renderInvoicePdfBuffer({
          supabase,
          companyId,
          invoice: { ...(invoice as Invoice), invoice_number: 'F-PREVIEW' },
          customer,
          items,
          company: company as CompanySettings,
          originalInvoiceNumber,
          paymentAccountRequired,
        })
      } catch (err) {
        opLog.error('preflight PDF render failed before invoice number assignment', err as Error)
        return errorResponseFromCode('INVOICE_SEND_PDF_RENDER_FAILED', opLog, { requestId })
      }
    }

    // The files the invoice carries (crm#1269), read before a number is
    // allocated or anything is issued: a missing or oversized file stops the
    // send while nothing irreversible has happened.
    const extraAttachments = await loadInvoiceEmailAttachments(supabase, companyId!, id)
    if (!extraAttachments.ok) {
      return errorResponseFromCode(extraAttachments.code, opLog, { requestId })
    }

    let deliveryId: string
    try {
      deliveryId = await reserveInvoiceDelivery({
        supabase,
        companyId: companyId!,
        userId: user.id,
        invoiceId: id,
      })
    } catch (err) {
      opLog.error('failed to reserve invoice delivery before number assignment', err as Error)
      return errorResponseFromCode('INVOICE_SEND_SNAPSHOT_FAILED', opLog, {
        requestId,
        details: { retryable: err instanceof InvoiceDeliverySnapshotError },
      })
    }

    // Allocate the F-series number. Idempotent: retries reuse the same number.
    try {
      await ensureInvoiceNumber(supabase, companyId!, invoice as Invoice)
    } catch (err) {
      // A series refusal used up nothing; the reservation above is reused by
      // this user's retry once the company has set where its series continues.
      opLog.error('failed to assign invoice number on send', err as Error)
      const failure = invoiceNumberingFailure(err, 'INVOICE_SEND_NUMBER_ASSIGN_FAILED')
      return errorResponseFromCode(failure.code, opLog, {
        requestId,
        messageSv: failure.messageSv,
        messageEn: failure.messageEn,
        details: failure.details,
      })
    }

    // Auto-create an online payment link (extension-provided, e.g. Stripe) now
    // that the number exists, so the email button and PDF QR carry it. A
    // failure never blocks the send: the faktura is legally valid without a
    // link, so it degrades to a PARTIAL warning instead.
    const { failure: paymentLinkFailure } = isCreditNote
      ? { failure: undefined }
      : await applyPaymentLinkToInvoice(
          supabase,
          companyId!,
          user.id,
          invoice as Invoice,
          opLog,
        )

    // Final render with the assigned number: this is the buffer attached to
    // the email and later archived as underlag. Override status to 'sent' on
    // the in-memory copy: the DB flip happens when the invoice is issued,
    // right before the email, but if we render with the stale 'draft' status
    // the customer receives a PDF stamped "UTKAST".
    // An invoice without a chosen account prints the company default: read it
    // once here, render with exactly it, and issue with it pinned, so the
    // email and the stored invoice name the same account (or the issue is
    // refused when the default changed in between).
    const typedInvoice = invoice as Invoice
    const legacyPayee = paymentAccountRequired && !typedInvoice.payment_cash_account_id && !typedInvoice.payment_details
      ? resolveInvoicePaymentAccount(company as CompanySettings, typedInvoice.currency)
      : null
    const printedDefaultPayee = configuredPayee ?? (legacyPayee ? { cashAccountId: null, payee: legacyPayee } : null)
