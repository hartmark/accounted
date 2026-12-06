/**
 * Avanza transaction export (Min ekonomi → Transaktioner → Exportera)
 *
 * Format: semicolon-delimited, comma decimal separator, UTF-8 (optionally with BOM).
 * Header: Datum;Konto;Typ av transaktion;Värdepapper/beskrivning;Antal;Kurs;Belopp;...
 *         (newer exports add columns such as Transaktionsvaluta, Courtage (SEK),
 *          Valutakurs, Instrumentvaluta; columns are found by name, not position).
 * Date format: YYYY-MM-DD
 *
 * Belopp is the cash movement on the account: positive = money in (insättning, sälj,
 * utdelning), negative = money out (köp, uttag, avgift). Rows without a cash amount
 * ("-", e.g. a security transfer) are skipped with an info issue: they move no money.
 * The fetch worker already dropped other accounts; a file with several accounts is
 * refused here so a manual upload cannot mix a private account into the company's.
 */

import type { BankFileFormat, BankFileParseResult, ParsedBankTransaction, BankFileParseIssue } from '../types'
import { prepareContent } from '../../shared/encoding'
import { normalizeDate } from '../date-utils'
import { parseCSVLine } from './nordea'
import { parseSwedishAmount } from '@/lib/money'

function headerColumns(line: string): string[] {
  return parseCSVLine(line, ';').map((h) => h.trim().toLowerCase().replace(/"/g, ''))
}

export function isAvanzaHeader(line: string): boolean {
  const cols = headerColumns(line)
  return cols[0] === 'datum' && cols.includes('konto') && cols.includes('typ av transaktion') && cols.includes('belopp')
}

function empty(issues: BankFileParseIssue[]): BankFileParseResult {
  return {
    format: 'avanza',
    format_name: 'Avanza',
    transactions: [],
    date_from: null,
    date_to: null,
    issues,
    stats: { total_rows: 0, parsed_rows: 0, skipped_rows: 0, total_income: 0, total_expenses: 0 },
  }
}

export const avanzaFormat: BankFileFormat = {
  id: 'avanza',
  name: 'Avanza',
  description: 'Avanza transaktionsexport (semikolon, en rad per transaktion på depån)',
  fileExtensions: ['.csv', '.txt'],

  detect(content: string): boolean {
    const first = prepareContent(content).split('\n').find((l) => l.trim() !== '') || ''
    return isAvanzaHeader(first)
  },

  parse(content: string): BankFileParseResult {
    const lines = prepareContent(content).split('\n')
    const headerIdx = lines.findIndex((l) => l.trim() !== '')
    if (headerIdx === -1 || !isAvanzaHeader(lines[headerIdx])) {
      return empty([{ row: 0, message: 'Kunde inte hitta Avanzas rubrikrad (Datum;Konto;Typ av transaktion;…;Belopp).', severity: 'error' }])
    }
    const cols = headerColumns(lines[headerIdx])
    const at = (name: string) => cols.indexOf(name)
    const dateIdx = at('datum')
    const accountIdx = at('konto')
    const typeIdx = at('typ av transaktion')
    const descIdx = cols.findIndex((c) => c.startsWith('värdepapper'))
    const amountIdx = at('belopp')
    const currencyIdx = cols.findIndex((c) => c === 'transaktionsvaluta' || c === 'valuta')

    const transactions: ParsedBankTransaction[] = []
    const issues: BankFileParseIssue[] = []
    const accounts = new Set<string>()
    let skippedRows = 0
    let totalRows = 0

    for (let i = headerIdx + 1; i < lines.length; i++) {
      const line = lines[i].trim()
      if (!line) continue
      totalRows++
      const fields = parseCSVLine(line, ';').map((f) => f.trim().replace(/^"|"$/g, ''))
      const account = (fields[accountIdx] || '').trim()
      if (account) accounts.add(account)

      const date = normalizeDate(fields[dateIdx] || '')
      if (!date) {
        issues.push({ row: i + 1, message: `Ogiltigt datumformat: ${fields[dateIdx] || ''}`, severity: 'warning' })
        skippedRows++
        continue
      }
      const amountStr = fields[amountIdx] || ''
      if (amountStr === '' || amountStr === '-') {
        issues.push({ row: i + 1, message: 'Raden flyttar inga pengar (inget belopp) och hoppas över.', severity: 'info' })
        skippedRows++
        continue
      }
      const amount = parseSwedishAmount(amountStr.replace(/−/g, '-')) ?? NaN
      if (isNaN(amount)) {
        issues.push({ row: i + 1, message: `Ogiltigt belopp: ${amountStr}`, severity: 'warning' })
        skippedRows++
        continue
      }
      const type = (fields[typeIdx] || '').trim()
      const what = descIdx >= 0 ? (fields[descIdx] || '').trim() : ''
      const currency = currencyIdx >= 0 && /^[A-Z]{3}$/.test(fields[currencyIdx] || '') ? fields[currencyIdx] : 'SEK'
      transactions.push({
        date,
        description: [type, what && what !== '-' ? what : ''].filter(Boolean).join(': ') || 'Avanza',
        amount,
        currency,
        balance: null,
        // The ISIN names the security, not a payment: as a reference it read as an OCR/referens
        // to match invoices against. It stays in raw_line.
        reference: null,
        counterparty: null,
        raw_line: line,
      })
    }

    if (accounts.size > 1) {
      return empty([{ row: headerIdx + 1, message: `Filen innehåller ${accounts.size} Avanza-konton. Exportera bara företagets depå.`, severity: 'error' }])
    }

    const dates = transactions.map((t) => t.date).sort()
    const [only] = [...accounts]
    // A number column, or the name the fetch worker tagged with the depå number: "Exempel Depå (3100456)".
    const tagged = only ? /\((\d{4,12})\)\s*$/.exec(only)?.[1] : undefined
    const accountNumber = tagged ?? (only && /^\d+$/.test(only.replace(/\D/g, '')) && !/[A-Za-zÅÄÖåäö]/.test(only) ? only.replace(/\D/g, '') : null)
    return {
      format: 'avanza',
      format_name: 'Avanza',
      transactions,
      account: accountNumber ? { iban: null, clearing: null, account_number: accountNumber } : null,
      date_from: dates[0] || null,
      date_to: dates[dates.length - 1] || null,
      issues,
      stats: {
        total_rows: totalRows,
        parsed_rows: transactions.length,
        skipped_rows: skippedRows,
        total_income: Math.round(transactions.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0) * 100) / 100,
        total_expenses: Math.round(transactions.filter((t) => t.amount < 0).reduce((s, t) => s + t.amount, 0) * 100) / 100,
      },
    }
  },
}
