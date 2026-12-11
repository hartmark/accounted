'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { formatCurrency, formatDate } from '@/lib/utils'
import { NorthmillTransferReview } from './NorthmillTransferReview'
import { Button } from '@/components/ui/button'
import { BankIdChallengeQr } from './BankIdChallengeQr'
import { detectBankIdDevice } from '@/components/bankid/autostart'
import { bankIdAutostartHref, PaymentsClientError, signingOfRefusedStart, northmillFailureCode, providerCodeText, type SigningView } from './payments-client'
import type { SigningFlowStage, SigningOrderSummary } from './BankIdSigningFlow'

type Session = { id: string; state: string; paymentReady?: boolean; payment?: { digest: string; payeeName: string | null; state?: string; flow?: 'savings_withdrawal' }; error?: string }

export function NorthmillSigningFlow({ orders, closeButton, onSentToBank, onStageChange, resume, pendingBatchId }: {
  orders: SigningOrderSummary[]; closeButton: ReactNode; onSentToBank?: () => void
  onStageChange?: (stage: SigningFlowStage) => void; resume?: { batchId: string } | null; pendingBatchId?: string | null
}) {
  const t = useTranslations('northmill_signing')
  const [session, setSession] = useState<Session | null>(null), [signing, setSigning] = useState<SigningView | null>(null)
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [screen, setScreen] = useState<string | null>(null)
  const [attempted, setAttempted] = useState(false)
  const startRequested = useRef(false)
  const image = useRef<string | null>(null)
  const orderId = orders.length === 1 ? orders[0].id : null
  const withdrawal = Boolean(orders[0]?.transfer_snapshot?.from.native_ocr) || session?.payment?.flow === 'savings_withdrawal'
  const failureText = (error: unknown) => providerCodeText(t, northmillFailureCode(error)) ?? t('failed')
  const canSign = orders[0]?.status === 'approved' || Boolean(pendingBatchId && orders[0]?.status === 'submitted' && session?.payment?.state === 'draft_created')
  // Opened only to read the payment's status: no signing can start from here.
  const statusOnly = !pendingBatchId && !resume && (orders[0]?.status === 'submitted' || orders[0]?.status === 'accepted')
  const followBatchId = orders[0]?.status === 'awaiting_signature' ? pendingBatchId : null
  const root = `/api/payments/northmill/session/${orderId}`
  async function send(url: string, data?: unknown) {
    const response = await fetch(url, { method: data ? 'POST' : 'GET', cache: 'no-store',
      headers: data ? { 'Content-Type': 'application/json' } : undefined, body: data ? JSON.stringify(data) : undefined })
    const body = await response.json()
    if (!response.ok) throw new PaymentsClientError(body, response.status)
    return body
  }
  async function login() {
    if (!orderId) return
    setBusy(true); setError('')
    try {
      if (session?.state === 'failed') await fetch(root, { method: 'DELETE' })
      setSession(await send('/api/payments/northmill/session', { order_id: orderId }))
    }
    catch (error) { setError(failureText(error)) } finally { setBusy(false) }
  }
  useEffect(() => {
    if (!orderId || resume?.batchId || followBatchId) return
    let stopped = false
    // Reuse an owned bank login when the dialog reopens; never start a new login here.
    void fetch(root, { cache: 'no-store' }).then(async response => {
      if (!response.ok) return
      const existing = await response.json() as Session
      if (!stopped && existing.id && existing.state !== 'failed') setSession(current => current ?? existing)
    }).catch(() => {
      // Optional resume lookup: safe to ignore failure because the explicit login action remains available.
    })
    return () => { stopped = true }
  }, [orderId, root, resume?.batchId, followBatchId])
  useEffect(() => {
    if (!session || session.paymentReady || signing || !orderId) return
    let stopped = false, timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const response = await fetch(root, { cache: 'no-store' })
        if (response.status === 409) return
        if (!response.ok) throw new Error('session unavailable')
        const next = await response.json() as Session
        if (stopped) return
        setSession(next)
        if (next.paymentReady) onSentToBank?.()
        if (next.state !== 'failed') setError('')
        if (next.state === 'failed') {
          if (image.current) URL.revokeObjectURL(image.current)
          image.current = null; setScreen(null)
          setError(providerCodeText(t, next.error) ?? t('failed')); return
        }
        if (!next.paymentReady && !['starting', 'exporting'].includes(next.state)) {
          const picture = await fetch(`${root}/screen`, { cache: 'no-store' })
          if (picture.ok) {
            const blob = await picture.blob()
            if (stopped) return
            if (image.current) URL.revokeObjectURL(image.current)
            image.current = URL.createObjectURL(blob); setScreen(image.current)
          }
        }
      } catch { if (!stopped) setError(t('failed')) }
      finally { if (!stopped) timer = setTimeout(poll, 1500) }
    }
    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }, [session?.id, session?.paymentReady, signing, orderId, root, t]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { if (image.current) URL.revokeObjectURL(image.current) }, [])
  useEffect(() => {
    const batchId = signing?.batch_id ?? resume?.batchId ?? followBatchId
    if (!batchId || signing && ['created', 'signed', 'failed', 'cancelled', 'rejected'].includes(signing.status)) return
    let stopped = false, timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const body = await send(`/api/payments/signing/${batchId}/poll`, {})
        if (!stopped) {
          setSigning(body.data); onSentToBank?.()
          if (!['failed', 'rejected', 'cancelled'].includes(body.data.status)) setError('')
          if (body.data.status === 'signed') onStageChange?.('done')
          if (['failed', 'rejected', 'cancelled'].includes(body.data.status)) setError(t('failed'))
        }
      } catch { if (!stopped) setError(t('failed')) }
      finally { if (!stopped) timer = setTimeout(poll, 1500) }
    }
    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }, [signing?.batch_id, signing?.status, resume?.batchId, followBatchId, t]) // eslint-disable-line react-hooks/exhaustive-deps
  async function sameDeviceLogin() {
    setBusy(true)
    try {
      const report = await send(`${root}/action`, { type: 'same_device' })
      const url = new URL(report.launchUrl)
      const token = url.searchParams.get('autostarttoken')
      if (url.protocol === 'bankid:' && token) window.location.href = bankIdAutostartHref(token)
    } catch (error) { setError(failureText(error)) } finally { setBusy(false) }
  }
  async function sign() {
    if (!session?.paymentReady || !session.payment || !orderId || startRequested.current) return
    startRequested.current = true
    // Northmill gives either a QR code or an app link per signing, never both: a phone gets the link.
    setBusy(true); setError(''); setAttempted(true); onSentToBank?.(); onStageChange?.('signing')
    try {
      const body = await send(pendingBatchId ? `/api/payments/signing/${pendingBatchId}/restart` : '/api/payments/signing', { order_ids: [orderId], method: detectBankIdDevice().mobile ? 'same_device' : 'qr',
        northmill_session_id: session.id, northmill_digest: session.payment.digest })
      setSigning(body.data); onSentToBank?.()
    } catch (error) {
      const held = signingOfRefusedStart(error)
      if (held) setSigning(held)
      setError(failureText(error))
    } finally { setBusy(false) }
  }
  useEffect(() => {
    if (session?.paymentReady && canSign && !withdrawal && !signing && !attempted) void sign()
  }, [session?.paymentReady, canSign, withdrawal, signing, attempted]) // eslint-disable-line react-hooks/exhaustive-deps
  const done = signing?.status === 'signed'
  const descriptionKey = done ? withdrawal ? 'withdrawal_accepted' : 'accepted' : statusOnly && !signing ? session?.paymentReady ? 'session_ready' : 'status_description' : withdrawal ? 'withdrawal_description' :
    signing?.challenge ? signing.challenge.autostartToken ? 'signing_help_device' : 'signing_help_qr' :
    signing || session?.paymentReady && canSign ? 'starting_signing' : session?.paymentReady ? 'session_ready' : 'description'
  return <div className="space-y-4">
    {orders.map(order => order.transfer_snapshot ? <NorthmillTransferReview key={order.id} plan={order.transfer_snapshot} /> :
      <p key={order.id} className="text-sm">{order.payee_name}: {formatCurrency(order.amount, order.currency)}{order.execution_date ? `, ${formatDate(order.execution_date)}` : ''}</p>)}
    <p className="text-sm text-muted-foreground">{t(descriptionKey)}</p>
    {!orderId && <p role="alert">{t('single')}</p>}
    {(!session || session.state === 'failed') && !screen && !signing?.challenge && !done && <Button onClick={() => void login()} disabled={!orderId || busy} loading={busy}>{t(canSign && !withdrawal ? 'login_and_sign' : 'login')}</Button>}
    {session && session.state !== 'failed' && !session.paymentReady && !signing && <>
      {session.state === 'exporting' && <p role="status" className="text-sm">{t('checking')}</p>}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {screen && session.state !== 'exporting' && <img src={screen} alt={t('login_screen')} className="mx-auto max-h-96 max-w-full rounded-lg border object-contain" />}
      <Button variant="outline" disabled={busy || session.state === 'exporting'} onClick={() => void sameDeviceLogin()}>{t('same_device_login')}</Button>
    </>}
    {session?.paymentReady && <p className="text-sm">{t('recipient', { name: session.payment?.payeeName || orders[0].payee_name })}</p>}
    {session?.paymentReady && !signing && canSign && <>
      {withdrawal && <Button disabled={busy || attempted} loading={busy} onClick={() => void sign()}>{t('withdrawal_submit')}</Button>}
    </>}
    {/* eslint-disable-next-line @next/next/no-img-element */}
    {!done && signing?.challenge?.qrImage && <img src={signing.challenge.qrImage} alt={t('qr')} className="mx-auto h-52 w-52" />}
    {!done && signing?.challenge?.qrData && <BankIdChallengeQr data={signing.challenge.qrData} label={t('qr')} />}
    {!done && signing?.challenge?.autostartToken && <Button asChild><a href={bankIdAutostartHref(signing.challenge.autostartToken)}>{t('open_bankid')}</a></Button>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {closeButton}
  </div>
}
