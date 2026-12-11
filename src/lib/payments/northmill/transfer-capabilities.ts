import { fetchBankFromText } from '@/lib/cash-accounts/fetch-banks'

/** Northmill's native Swedish transfer product has no currency parameter or FX quote. */
export const NORTHMILL_TRANSFER_CAPABILITIES = Object.freeze({ currency: 'SEK' as const })

type BankIdentity = { kind?: string | null; bank_name?: string | null; external_uid?: string | null; bank_connection?: { bank_name: string | null } | null }

/** A Northmill savings account is identified by its bank-issued OCR. */
export function isNorthmillSavings(row: Pick<BankIdentity, 'external_uid'>): boolean {
  return Boolean(row.external_uid?.startsWith('ocr:'))
}

/** Northmill pays a savings withdrawal only to the company's own Northmill business account. */
export function takesSavingsWithdrawal(row: BankIdentity): boolean {
  return row.kind !== 'card' && !isNorthmillSavings(row) && fetchBankFromText(row.bank_connection?.bank_name || row.bank_name || '') === 'northmill'
}
