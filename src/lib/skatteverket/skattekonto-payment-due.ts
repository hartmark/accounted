import { roundOre } from '@/lib/money'
import {
  skattekontoPaymentsCovering,
  type SkattekontoPaymentOrderCover,
} from '@/lib/payments/orders/skattekonto-underway'
import type { StoredSkattekontoTransaction } from '@/extensions/general/skatteverket/types'

/** The skattekonto rows the payment line reads (the transaktioner route's buckets). */
export interface SkattekontoRowsForPayment {
  booked: StoredSkattekontoTransaction[]
  upcoming: StoredSkattekontoTransaction[]
  ignored?: StoredSkattekontoTransaction[]
}

export interface SkattekontoNextCharge {
  due: string
  count: number
  amount: number
}

export interface SkattekontoPaymentDue {
  nextCharge: SkattekontoNextCharge | null
  /** What the saldo lacks for the next charge, after payments on their way. */
  shortfall: number | null
  /** Without such a charge: a saldo below zero still to pay in, after payments on their way. */
  debt: number | null
}

/**
 * Next charge: the earliest upcoming due date and the sum of everything
 * Skatteverket draws that day. Ignored rows stay out of the work-list
 * buckets, but SKV draws an upcoming charge regardless of our ignore flag, so
 * the saldo-coverage math re-includes them here (same future-due predicate
 * the server bucket applies to unignored rows).
 */
export function skattekontoNextCharge(
  tx: SkattekontoRowsForPayment | null,
  today: string,
): SkattekontoNextCharge | null {
  const dueOf = (r: StoredSkattekontoTransaction) => r.forfallodatum ?? r.transaktionsdatum
  const ignoredUpcoming = (tx?.ignored ?? []).filter((r) => r.status !== 'booked' && dueOf(r) >= today)
  const upcoming = [...(tx?.upcoming ?? []), ...ignoredUpcoming]
  const due = upcoming.map(dueOf).sort()[0]
  if (!due) return null
  const rows = upcoming.filter((r) => dueOf(r) === due)
  const amount = rows.reduce((sum, r) => sum + Number(r.belopp_skatteverket), 0)
  return { due, count: rows.length, amount: Math.round(Math.abs(amount) * 100) / 100 }
}

/**
 * What the company has to pay in to its skattekonto: the Skattekonto page's
 * attention line and the same line on /transactions filtered to Skatteverket
 * both read it here, so the two pages never disagree.
 *
 * A bank payment to the skattekonto is not in the saldo until Skatteverket
 * books its deposit: both figures count it, by the rule Hem and the payment
 * dialog use (lib/payments/orders/skattekonto-underway.ts), so the line never
 * asks for money already on its way. The booked rows say which deposits
 * Skatteverket has booked; before they load (tx null), only a payment
 * executed after the fetch counts.
 */
export function skattekontoPaymentDue({
  saldoNow,
  fetchedAt,
  tx,
  orders,
  nowMs,
  today,
}: {
  saldoNow: number | null
  fetchedAt: string | null
  tx: SkattekontoRowsForPayment | null
  /** null: not read yet (or the read failed). The shortfall counts none; no debt is asked. */
  orders: SkattekontoPaymentOrderCover[] | null
  nowMs: number
  today: string
}): SkattekontoPaymentDue {
  const nextCharge = skattekontoNextCharge(tx, today)
  const fetchedAtMs = fetchedAt ? Date.parse(fetchedAt) : Number.NaN
  const fetched = Number.isFinite(fetchedAtMs) ? fetchedAtMs : null
  // Every deposit Skatteverket booked, ignored here or not: ignoring a row
  // hides it from the list, never the money from the saldo (the server reads
  // its credits the same way, lib/worklist/categories.ts).
  const bookedCredits = tx ? [...tx.booked, ...(tx.ignored ?? []).filter((row) => row.status === 'booked')] : null
  const paymentsCovering = skattekontoPaymentsCovering(orders ?? [], nextCharge?.due ?? null, fetched, nowMs, bookedCredits)
  // A day whose rows net to zero draws nothing: no charge to cover, so a
  // saldo below zero is the debt below (the rule Hem uses, nextCharge > 0).
  const missing =
    nextCharge && nextCharge.amount > 0 && saldoNow !== null && saldoNow < nextCharge.amount
      ? roundOre(nextCharge.amount - saldoNow - paymentsCovering)
      : null
  const shortfall = missing !== null && missing > 0 ? missing : null
  // Without a charge the saldo does not cover, a saldo below zero is a debt
  // to pay in now (Hem's negative_balance row, listSkattekontoPaymentDue): a
  // charge drawn and unpaid leaves the upcoming list on the draw day, while
  // Skatteverket charges kostnadsränta until it is paid in. Every bank
  // payment on its way pays towards it, so no debt is asked before the
  // payments are read.
  const debtCovering = skattekontoPaymentsCovering(orders ?? [], null, fetched, nowMs, bookedCredits)
  const debtMissing =
    shortfall === null && orders !== null && saldoNow !== null && saldoNow < 0 ? roundOre(-saldoNow - debtCovering) : null
  const debt = debtMissing !== null && debtMissing > 0 ? debtMissing : null
  return { nextCharge, shortfall, debt }
}
