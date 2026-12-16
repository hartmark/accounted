import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { StoredSkattekontoTransaction } from '@/extensions/general/skatteverket/types'
import type { SkattekontoPaymentOrderCover } from '@/lib/payments/orders/skattekonto-underway'
import { skattekontoNextCharge, skattekontoPaymentDue, type SkattekontoRowsForPayment } from '../skattekonto-payment-due'

const TODAY = '2026-03-10'
const NOW = Date.parse('2026-03-10T10:00:00Z')
const FETCHED = '2026-03-10T05:00:00Z'

let seq = 0
function row(fields: Partial<StoredSkattekontoTransaction>): StoredSkattekontoTransaction {
  seq += 1
  return {
    id: `row-${seq}`,
    company_id: 'company-1',
    transaktionsidentitet: null,
    dedup_key: `dedup-${seq}`,
    transaktionsdatum: '2026-03-01',
    forfallodatum: null,
    ranteberakningsdatum: null,
    transaktionstext: 'Debiterad preliminärskatt',
    belopp_skatteverket: -1000,
    belopp_kronofogden: null,
    status: 'booked',
    journal_entry_id: null,
    is_ignored: false,
    source: 'api',
    file_import_id: null,
    imported_at: '2026-03-01T06:00:00Z',
    updated_at: '2026-03-01T06:00:00Z',
    ...fields,
  }
}

const rows = (fields: Partial<SkattekontoRowsForPayment> = {}): SkattekontoRowsForPayment => ({
  booked: [],
  upcoming: [],
  ignored: [],
  ...fields,
})

const due = (saldoNow: number | null, tx: SkattekontoRowsForPayment | null, orders: SkattekontoPaymentOrderCover[] | null = []) =>
  skattekontoPaymentDue({ saldoNow, fetchedAt: FETCHED, tx, orders, nowMs: NOW, today: TODAY })

describe('skattekontoNextCharge', () => {
  it('sums every row Skatteverket draws on the earliest due day, ignored ones too', () => {
    const tx = rows({
      upcoming: [
        row({ status: 'upcoming', forfallodatum: '2026-03-12', belopp_skatteverket: -700 }),
        row({ status: 'upcoming', forfallodatum: '2026-04-12', belopp_skatteverket: -900 }),
      ],
      ignored: [row({ status: 'upcoming', forfallodatum: '2026-03-12', belopp_skatteverket: -300, is_ignored: true })],
    })
    expect(skattekontoNextCharge(tx, TODAY)).toEqual({ due: '2026-03-12', count: 2, amount: 1000 })
  })

  it('has no charge without upcoming rows', () => {
    expect(skattekontoNextCharge(rows(), TODAY)).toBeNull()
    expect(skattekontoNextCharge(null, TODAY)).toBeNull()
  })
})

describe('skattekontoPaymentDue', () => {
  it('asks for what the saldo lacks for the next charge', () => {
    const tx = rows({ upcoming: [row({ status: 'upcoming', forfallodatum: '2026-03-12', belopp_skatteverket: -1000 })] })
    expect(due(250, tx)).toMatchObject({ shortfall: 750, debt: null })
  })

  it('asks for a saldo below zero when no charge is coming', () => {
    expect(due(-52345, rows())).toEqual({ nextCharge: null, shortfall: null, debt: 52345 })
  })

  it('asks for a saldo below zero as debt when the next due day nets to zero', () => {
    // A charge and an equal credit on one day: Skatteverket draws nothing then.
    const tx = rows({
      upcoming: [
        row({ status: 'upcoming', forfallodatum: '2026-03-12', belopp_skatteverket: -400 }),
        row({ status: 'upcoming', forfallodatum: '2026-03-12', belopp_skatteverket: 400 }),
      ],
    })
    expect(due(-300, tx)).toMatchObject({ shortfall: null, debt: 300 })
  })

  it('asks for nothing when the saldo covers the next charge', () => {
    const tx = rows({ upcoming: [row({ status: 'upcoming', forfallodatum: '2026-03-12', belopp_skatteverket: -1000 })] })
    expect(due(1000, tx)).toMatchObject({ shortfall: null, debt: null })
    expect(due(0, rows())).toMatchObject({ shortfall: null, debt: null })
  })

  it('counts a bank payment on its way against the debt', () => {
    const order: SkattekontoPaymentOrderCover = {
      amount: 40000,
      status: 'approved',
      requested_execution_date: TODAY,
      executed_at: null,
      provider_payment_id: null,
      outcome_unknown_at: null,
      batch_id: null,
      signing: null,
    }
    expect(due(-52345, rows(), [order]).debt).toBe(12345)
    expect(due(-40000, rows(), [order]).debt).toBeNull()
  })

  it('asks no debt before the payments on their way are read', () => {
    expect(due(-52345, rows(), null)).toEqual({ nextCharge: null, shortfall: null, debt: null })
  })

  it('asks for nothing without a saldo', () => {
    expect(due(null, rows())).toEqual({ nextCharge: null, shortfall: null, debt: null })
  })
})

describe('the Skattekonto page and /transactions ask for the same payment', () => {
  const root = process.cwd()
  const read = (path: string) => readFileSync(join(root, path), 'utf8')

  it('both render the shared line and dialogs', () => {
    const skattekonto = read('src/app/(dashboard)/skattekonto/page.tsx')
    const transactions = read('src/app/(dashboard)/transactions/page.tsx')
    for (const page of [skattekonto, transactions]) {
      expect(page).toContain('<SkattekontoPaymentAttnLine')
      expect(page).toContain('<SkattekontoPaymentDialogs')
    }
    expect(skattekonto).toContain('skattekontoPaymentDue({')
    expect(transactions).toContain("useSkattekontoPaymentDue(sourceFilter === 'skatteverket', companyId)")
  })
})
