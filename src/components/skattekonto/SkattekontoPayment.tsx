'use client'

import { useEffect, useState } from 'react'
import dynamic from 'next/dynamic'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { AttnLine } from '@/components/ui/attn-line'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { DialogLoadingSkeleton } from '@/components/ui/dialog-loading-skeleton'
import { useToast } from '@/components/ui/use-toast'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Square2StackIcon } from '@/components/icons'
import { BankAppQrDisclosure } from '@/components/payments/BankAppQr'
import { fetchPaymentsAvailability } from '@/components/payments/payments-client'
import { formatCurrency, formatDateLong } from '@/lib/utils'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createClient } from '@/lib/supabase/client'
import { skattekontoBankAppQr, skattekontoBankAppQrDay } from '@/lib/payments/bank-app-qr'
import {
  readSkattekontoBankPayments,
  SKATTEKONTO_PAYMENT_COVER_STATUSES,
  skattekontoBankPaymentCovers,
  type SkattekontoBankPaymentRow,
  type SkattekontoPaymentOrderCover,
} from '@/lib/payments/orders/skattekonto-underway'
import {
  skattekontoPaymentDue,
  type SkattekontoPaymentDue,
  type SkattekontoRowsForPayment,
} from '@/lib/skatteverket/skattekonto-payment-due'

const PaySkattekontoViaBankDialog = dynamic(
  () => import('@/components/payments/PaySkattekontoViaBankDialog'),
  { loading: DialogLoadingSkeleton },
)

/**
 * The company's bank payments to the skattekonto that the saldo may not show
 * yet, each with its signing and the columns that tell one a stopped signing
 * kept at the bank unsigned (members read payment_orders and
 * payment_order_batches). Read again whenever `reloadKey` changes (a new
 * saldo). null until the first read answers, and after a failed first read:
 * the debt prompt waits for it (skattekontoPaymentDue), since a payment
 * already on its way would otherwise read as money still owed.
 */
export function useSkattekontoPaymentOrders(companyId: string | null, reloadKey: unknown): SkattekontoPaymentOrderCover[] | null {
  const [orders, setOrders] = useState<SkattekontoPaymentOrderCover[] | null>(null)
  useEffect(() => {
    if (!companyId) return
    let cancelled = false
    const supabase = createClient()
    // A payment to Skatteverket made outside the app counts while its bank row
    // is unbooked (skattekontoBankPaymentCovers); a failed read of those adds none.
    const bankPayments = readSkattekontoBankPayments(supabase, companyId, todayIsoStockholm()).catch(
      (): SkattekontoBankPaymentRow[] => [],
    )
    void supabase
      .from('payment_orders')
      .select(
        'amount, status, requested_execution_date, executed_at, provider_payment_id, outcome_unknown_at, batch_id, signing:payment_order_batches!fk_payment_orders_batch(status, signing_started_at, created_at)',
      )
      .eq('company_id', companyId)
      .eq('purpose', 'skattekonto')
      .in('status', [...SKATTEKONTO_PAYMENT_COVER_STATUSES])
      .then(async ({ data, error }) => {
        if (cancelled || error) return
        const placed = (data ?? []) as SkattekontoPaymentOrderCover[]
        const rows = await bankPayments
        if (!cancelled) setOrders([...placed, ...skattekontoBankPaymentCovers(rows, placed)])
      })
    return () => {
      cancelled = true
    }
  }, [companyId, reloadKey])
  return orders
}

/**
 * Open/closed state of the two payment dialogs and whether Betala via banken
 * is offered (GET /api/payments/availability: bank payments switched on for
 * the company). `asked` opens the payment at once, through the bank where it
 * is switched on, else the details to pay by hand (/skattekonto?betala=1,
 * the Hem row Betala in till Skatteverket); `onAsked` runs once after that.
 */
export function useSkattekontoPaymentDialogs({
  asked = false,
  onAsked,
  enabled = true,
}: { asked?: boolean; onAsked?: () => void; enabled?: boolean } = {}) {
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [bankOpen, setBankOpen] = useState(false)
  const [bankAvailable, setBankAvailable] = useState(false)
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    fetchPaymentsAvailability()
      .then((data) => {
        if (cancelled) return
        setBankAvailable(data.available)
        if (asked) {
          if (data.available) setBankOpen(true)
          else setDetailsOpen(true)
          onAsked?.()
        }
      })
      .catch(() => {
        if (cancelled) return
        setBankAvailable(false)
        if (asked) {
          setDetailsOpen(true)
          onAsked?.()
        }
      })
    return () => {
      cancelled = true
    }
    // onAsked is a one-shot callback: re-running on a new closure would ask again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked, enabled])
  return { detailsOpen, setDetailsOpen, bankOpen, setBankOpen, bankAvailable }
}

interface SaldoSnapshot {
  data: { saldoSkatteverket: number; ocrNummer: string } | null
  fetchedAt: string | null
}

/**
 * What to pay in to the skattekonto, for a page that does not load the
 * skattekonto itself (/transactions filtered to Skatteverket): reads the
 * saldo snapshot and the rows the Skattekonto page reads, only while
 * `enabled`. Not connected or a failed read: nothing to pay, no line.
 */
export function useSkattekontoPaymentDue(enabled: boolean, companyId: string | null) {
  const [saldo, setSaldo] = useState<SaldoSnapshot | null>(null)
  const [tx, setTx] = useState<SkattekontoRowsForPayment | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  // When the rows were read: the clock the payments on their way are judged by.
  const [readAtMs, setReadAtMs] = useState(0)
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void (async () => {
      try {
        const [saldoRes, txRes] = await Promise.all([
          fetch('/api/extensions/ext/skatteverket/skattekonto/saldo'),
          fetch('/api/extensions/ext/skatteverket/skattekonto/transaktioner?include_ignored=1'),
        ])
        const nextSaldo = saldoRes.ok ? ((await saldoRes.json()) as SaldoSnapshot) : null
        const nextTx = txRes.ok ? ((await txRes.json()) as { data: SkattekontoRowsForPayment }).data : null
        if (cancelled) return
        setSaldo(nextSaldo)
        setTx(nextTx)
        setReadAtMs(Date.now())
      } catch {
        if (cancelled) return
        setSaldo(null)
        setTx(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [enabled, reloadKey])
  const orders = useSkattekontoPaymentOrders(enabled ? companyId : null, saldo)
  const due = skattekontoPaymentDue({
    saldoNow: saldo?.data ? saldo.data.saldoSkatteverket : null,
    fetchedAt: saldo?.fetchedAt ?? null,
    tx,
    orders,
    nowMs: readAtMs,
    today: todayIsoStockholm(),
  })
  return {
    due: enabled ? due : NOTHING_DUE,
    ocr: saldo?.data?.ocrNummer ?? null,
    reload: () => setReloadKey((k) => k + 1),
  }
}

const NOTHING_DUE: SkattekontoPaymentDue = { nextCharge: null, shortfall: null, debt: null }

/**
 * The ochre line asking for money to the skattekonto: what the next charge
 * lacks, or a saldo below zero. Null when nothing is to pay in.
 */
export function SkattekontoPaymentAttnLine({ due, onShow }: { due: SkattekontoPaymentDue; onShow: () => void }) {
  const t = useTranslations('skattekonto')
  const { shortfall, nextCharge, debt } = due
  if (shortfall !== null && nextCharge) {
    return (
      <AttnLine action={{ label: t('attn_show_payment'), onClick: onShow }}>
        {t('attn_shortfall', {
          date: formatDateLong(nextCharge.due),
          charge: formatCurrency(nextCharge.amount),
          missing: formatCurrency(shortfall),
        })}
      </AttnLine>
    )
  }
  if (debt !== null) {
    return (
      <AttnLine action={{ label: t('attn_show_payment'), onClick: onShow }}>
        {t('attn_negative_balance', { missing: formatCurrency(debt) })}
      </AttnLine>
    )
  }
  return null
}

/** Whether SkattekontoPaymentAttnLine has anything to say. */
export function skattekontoPaymentAsked(due: SkattekontoPaymentDue): boolean {
  return (due.shortfall !== null && due.nextCharge !== null) || due.debt !== null
}

/**
 * Betalningsuppgifter (bankgiro, OCR, the amount and the bank-app code) and,
 * where bank payments are switched on, Betala via banken.
 */
export function SkattekontoPaymentDialogs({
  dialogs,
  due,
  ocr,
  onDone,
}: {
  dialogs: ReturnType<typeof useSkattekontoPaymentDialogs>
  due: SkattekontoPaymentDue
  /** The company's OCR at Skatteverket; null before the saldo loads. */
  ocr: string | null
  onDone: () => void
}) {
  const t = useTranslations('skattekonto')
  const { toast } = useToast()
  const { canWrite, lockedTitle } = useViewerLock()
  const { nextCharge, shortfall, debt } = due
  const { detailsOpen, setDetailsOpen, bankOpen, setBankOpen, bankAvailable } = dialogs

  // Betalningsuppgifter's bank-app code: what the next charge lacks, with the
  // company's OCR, on the banking day before Skatteverket draws; a debt is
  // paid today. Nothing missing, no code.
  const bankAppQr =
    ocr && nextCharge && shortfall !== null
      ? skattekontoBankAppQr({
          ocr,
          amount: shortfall,
          date: skattekontoBankAppQrDay(nextCharge.due, todayIsoStockholm()),
        })
      : ocr && debt !== null
        ? skattekontoBankAppQr({ ocr, amount: debt, date: todayIsoStockholm() })
        : null

  function copyOcr(value: string) {
    navigator.clipboard
      .writeText(value)
      .then(() => toast({ title: 'OCR kopierat' }))
      .catch(() => {
        // No clipboard (permission denied, insecure context): the OCR stays on screen to copy by hand.
      })
  }

  return (
    <>
      <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle className="text-lg">
              {t('payment_title')}
            </DialogTitle>
            {nextCharge ? (
              <DialogDescription className="text-[13px] leading-relaxed">
                {t('payment_description', {
                  date: formatDateLong(nextCharge.due),
                  charge: formatCurrency(nextCharge.amount),
                })}
              </DialogDescription>
            ) : debt !== null ? (
              <DialogDescription className="text-[13px] leading-relaxed">
                {t('payment_description_negative_balance', { missing: formatCurrency(debt) })}
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <dl className="space-y-3 text-sm">
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">{t('payment_bankgiro_label')}</dt>
              <dd className="font-medium tabular-nums">5050-1055</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4">
              <dt className="text-muted-foreground">OCR</dt>
              <dd className="flex items-center gap-2 font-medium tabular-nums">
                {ocr}
                {ocr && (
                  <button
                    type="button"
                    onClick={() => copyOcr(ocr)}
                    className="text-muted-foreground transition-colors hover:text-foreground"
                    aria-label="Kopiera OCR"
                  >
                    <Square2StackIcon className="h-3.5 w-3.5" />
                  </button>
                )}
              </dd>
            </div>
            {(shortfall ?? debt) !== null && (
              <div className="flex items-baseline justify-between gap-4">
                <dt className="text-muted-foreground">{t('payment_shortfall_label')}</dt>
                <dd className="font-medium tabular-nums">{formatCurrency((shortfall ?? debt) as number)}</dd>
              </div>
            )}
          </dl>
          <BankAppQrDisclosure qr={bankAppQr} />
          {bankAvailable && (
            <DialogFooter>
              <Button
                disabled={!canWrite}
                title={lockedTitle}
                onClick={() => {
                  setDetailsOpen(false)
                  setBankOpen(true)
                }}
              >
                {t('payment_pay_via_bank')}
              </Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>

      {bankOpen && (
        <PaySkattekontoViaBankDialog
          open
          onOpenChange={(open) => {
            if (!open) setBankOpen(false)
          }}
          onDone={onDone}
        />
      )}
    </>
  )
}
