'use client'

import { useRef, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { cashAccountFetchBank } from '@/lib/cash-accounts/labels'
import { multiplyOre, parseAmountInput, roundOre } from '@/lib/money'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { NorthmillTransferReview } from '@/components/payments/NorthmillTransferReview'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { NorthmillTransferPlan } from '@/lib/payments/northmill/transfer-plan'
import { NORTHMILL_TRANSFER_CAPABILITIES } from '@/lib/payments/northmill/transfer-capabilities'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

export default function NorthmillTransfersPage() {
  const t = useTranslations('northmill_transfers')
  const locale = useLocale() as ErrorLocale
  const { cashAccounts } = useCashAccounts({ enabledOnly: true })
  const [kind, setKind] = useState<'internal' | 'external'>('internal')
  const [fromId, setFromId] = useState(''), [toId, setToId] = useState('')
  const [amount, setAmount] = useState(''), [date, setDate] = useState(todayIsoStockholm)
  const [message, setMessage] = useState(''), [name, setName] = useState('')
  const [clearing, setClearing] = useState(''), [account, setAccount] = useState('')
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [review, setReview] = useState<{ signature: string; plan: NorthmillTransferPlan } | null>(null)
  const saveKey = useRef<{ review: string; key: string } | null>(null)
  const [saved, setSaved] = useState<{ signature: string; id: string; status: string } | null>(null)
  const sources = cashAccounts.filter(row => row.currency === NORTHMILL_TRANSFER_CAPABILITIES.currency && cashAccountFetchBank(row) === 'northmill')
  const selectedFrom = fromId || sources[0]?.id || ''
  const savingsSource = Boolean(sources.find(row => row.id === selectedFrom)?.external_uid?.startsWith('ocr:'))
  const destinations = cashAccounts.filter(row => row.kind !== 'card' && row.currency === NORTHMILL_TRANSFER_CAPABILITIES.currency && row.id !== selectedFrom)
  const parsedAmount = parseAmountInput(amount)
  const amountOre = parsedAmount === null ? 0 : multiplyOre(roundOre(parsedAmount), 100)
  const payload = { kind, from_cash_account_id: selectedFrom, amount_ore: amountOre, execution_date: date, message,
    ...(kind === 'internal' ? { to_cash_account_id: toId } : { recipient: { name, clearing, account } }) }
  const signature = JSON.stringify(payload)
  // A response for an older form can never become the current review.
  const plan = review?.signature === signature ? review.plan : null
  async function preview() {
    setBusy(true); setError('')
    try {
      const response = await fetch('/api/payments/northmill/transfers/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: signature })
      const body = await response.json()
      if (!response.ok) { setError(getErrorMessage(body, { locale, fallback: t('failed') })); return }
      setReview({ signature, plan: body.data as NorthmillTransferPlan })
    } catch { setError(t('failed')) }
    finally { setBusy(false) }
  }
  async function saveDraft() {
    if (!plan) return
    const reviewed = `${signature}:${plan.digest}`
    if (saveKey.current?.review !== reviewed) saveKey.current = { review: reviewed, key: crypto.randomUUID() }
    setBusy(true); setError('')
    try {
      const response = await fetch('/api/payments/northmill/transfers/prepare', { method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: payload, review_digest: plan.digest, idempotency_key: saveKey.current.key }) })
      const body = await response.json()
      if (!response.ok) { setError(getErrorMessage(body, { locale, fallback: t('failed') })); return }
      setSaved({ signature, id: body.data.id, status: body.data.status })
    } catch { setError(t('failed')) }
    finally { setBusy(false) }
  }
  return <div className="space-y-6">
    <PageHeader title={t('title')} />
    <p className="text-sm text-muted-foreground">{t('description')}</p>
    <div className="max-w-xl space-y-4">
      {savingsSource && <p className="text-sm text-muted-foreground">{t('savings_help')}</p>}
      <div className="space-y-2"><Label htmlFor="transfer-kind">{t('kind')}</Label>
        <Select value={kind} onValueChange={value => setKind(value as 'internal' | 'external')}>
          <SelectTrigger id="transfer-kind"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="internal">{t('internal')}</SelectItem><SelectItem value="external" disabled={savingsSource}>{t('external')}</SelectItem></SelectContent>
        </Select>
      </div>
      <div className="space-y-2"><Label htmlFor="transfer-from">{t('from')}</Label>
        <Select value={selectedFrom} onValueChange={value => { setFromId(value); setToId(''); if (sources.find(row => row.id === value)?.external_uid?.startsWith('ocr:')) { setKind('internal'); setDate(todayIsoStockholm()) } }}>
          <SelectTrigger id="transfer-from"><SelectValue placeholder={t('choose')} /></SelectTrigger>
          <SelectContent>{sources.map(row => <SelectItem key={row.id} value={row.id}>{row.name || row.ledger_account} ({row.ledger_account})</SelectItem>)}</SelectContent>
        </Select>
      </div>
      {kind === 'internal' ? <div className="space-y-2"><Label htmlFor="transfer-to">{t('to')}</Label>
        <Select value={toId} onValueChange={setToId}>
          <SelectTrigger id="transfer-to"><SelectValue placeholder={t('choose')} /></SelectTrigger>
          <SelectContent>{destinations.map(row => <SelectItem key={row.id} value={row.id}>{row.name || row.ledger_account} ({row.ledger_account})</SelectItem>)}</SelectContent>
        </Select><p className="text-sm text-muted-foreground">{t('mapping_required')}</p>
      </div> : <>
        <div className="space-y-2"><Label htmlFor="transfer-name">{t('recipient')}</Label><Input id="transfer-name" value={name} onChange={event => setName(event.target.value)} autoComplete="off" /></div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-2"><Label htmlFor="transfer-clearing">{t('clearing')}</Label><Input id="transfer-clearing" value={clearing} onChange={event => setClearing(event.target.value)} inputMode="numeric" autoComplete="off" /></div>
          <div className="space-y-2"><Label htmlFor="transfer-account">{t('account')}</Label><Input id="transfer-account" value={account} onChange={event => setAccount(event.target.value)} inputMode="numeric" autoComplete="off" /></div>
        </div>
      </>}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="space-y-2"><Label htmlFor="transfer-amount">{t('amount')}</Label><Input id="transfer-amount" value={amount} onChange={event => setAmount(event.target.value)} inputMode="decimal" /></div>
        <div className="space-y-2"><Label htmlFor="transfer-date">{t('date')}</Label><Input id="transfer-date" type="date" min={todayIsoStockholm()} max={savingsSource ? todayIsoStockholm() : undefined} value={date} onChange={event => setDate(event.target.value)} /></div>
      </div>
      <div className="space-y-2"><Label htmlFor="transfer-message">{t('message')}</Label><Input id="transfer-message" maxLength={120} value={message} onChange={event => setMessage(event.target.value)} /></div>
      <Button loading={busy} disabled={busy || !selectedFrom || !message.trim() || amountOre <= 0 || !Number.isSafeInteger(amountOre) || (kind === 'internal' && !toId)} onClick={() => void preview()}>{t('review')}</Button>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {plan && <section aria-label={t('review')} className="space-y-3 rounded-lg border p-4">
        <NorthmillTransferReview plan={plan} />
        {saved?.signature === signature ? <div role="status" className="space-y-2">
          <p className="text-sm">{t(saved.status === 'draft' ? 'draft_saved' : 'order_existing')}</p>
          <Button asChild variant="outline"><Link href="/payments">{t('open_payments')}</Link></Button>
        </div> : <Button loading={busy} disabled={busy} onClick={() => void saveDraft()}>{t('save_draft')}</Button>}
        <p className="text-sm text-muted-foreground">{t('draft_only')}</p>
      </section>}
    </div>
  </div>
}
