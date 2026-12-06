'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { SpinnerIcon } from '@/components/icons'

interface Session {
  id: string
  state: 'starting' | 'login' | 'accounts' | 'exporting' | 'ready' | 'failed'
  expiresAt: string
  error?: string
  actions?: { id: string; label: string }[]
  canExport?: boolean
  launchUrl?: string
}

// The worker rebuilds this from the BankID token alone; anything else is not opened.
const BANKID_LAUNCH = /^bankid:\/\/\/\?autostarttoken=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}&redirect=null$/

/**
 * The existing file wizard owns preview, account matching and import confirmation.
 * One component for every bank the private browser worker serves; texts use the bank's prefix.
 */
export default function NorthmillFetch({ onFile, onReady, disabled, bank = 'northmill', children }: {
  onFile?: (file: File) => void
  /** Instead of handing over a CSV file: the caller takes the ready session (Hallon registers receipts). */
  onReady?: (sessionId: string) => Promise<void>
  disabled: boolean
  bank?: 'northmill' | 'avanza' | 'hallon'
  /** Extra fields shown inside the card, below the description. */
  children?: ReactNode
}) {
  const t = useTranslations('import')
  const ROOT = `/api/import/${bank}`
  const k = (key: string) => `${bank}_${key}`
  const [enabled, setEnabled] = useState(false)
  const [setupError, setSetupError] = useState<string | null>(null)
  const [launchUrl, setLaunchUrl] = useState<string | null>(null)
  // Arriving from the transaction page's "Hämta från <bank>" starts the login once.
  const searchParams = useSearchParams()
  const autoStart = searchParams.get('fetch') === bank
  const autoStarted = useRef(false)
  const [session, setSession] = useState<Session | null>(null)
  const [image, setImage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Nothing new since the last fetch: said in the card, the session closed, no review offered.
  const [notice, setNotice] = useState<string | null>(null)
  const currentId = useRef<string | null>(null)
  const mounted = useRef(true)
  const imageUrl = useRef<string | null>(null)

  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    void fetch(ROOT, { signal: controller.signal, cache: 'no-store' })
      .then(response => response.ok ? response.json() : null)
      .then(data => { if (!controller.signal.aborted) { setEnabled(data?.enabled === true); setSetupError(typeof data?.error === 'string' ? data.error : null) } }).catch(() => { /* Optional availability or best-effort cleanup; worker TTL closes abandoned sessions. */ })
    return () => {
      mounted.current = false
      controller.abort()
      if (currentId.current) void fetch(`${ROOT}/${currentId.current}`, { method: 'DELETE', keepalive: true }).catch(() => { /* Optional availability or best-effort cleanup; worker TTL closes abandoned sessions. */ })
      if (imageUrl.current) URL.revokeObjectURL(imageUrl.current)
    }
  }, [ROOT])

  const sessionId = session?.id
  const sessionState = session?.state
  useEffect(() => {
    if (!sessionId || sessionState === 'ready' || sessionState === 'failed') return
    const id = sessionId
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let failures = 0
    async function poll() {
      try {
        const response = await fetch(`${ROOT}/${id}`, { cache: 'no-store', signal: controller.signal })
        if (response.status === 409) { timer = setTimeout(() => void poll(), 1000); return }
        if (!response.ok) throw new Error(response.status === 410 || response.status === 404 ? 'expired' : 'failed')
        const next = await response.json() as Session
        if (controller.signal.aborted) return
        setSession(next)
        failures = 0
        if (next.state === 'ready' || next.state === 'failed') return
        if (next.state !== 'starting') {
          const screen = await fetch(`${ROOT}/${id}/screen`, { cache: 'no-store', signal: controller.signal })
          if (screen.ok) {
            const blob = await screen.blob()
            if (controller.signal.aborted) return
            const url = URL.createObjectURL(blob)
            const old = imageUrl.current
            imageUrl.current = url
            setImage(url)
            if (old) URL.revokeObjectURL(old)
          }
        }
      } catch (failure) {
        if (controller.signal.aborted) return
        failures++
        if (failure instanceof Error && failure.message === 'expired') { setError(`${bank}_expired`); return }
        if (failures >= 3) { setError(`${bank}_failed`); return }
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 1000)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [ROOT, bank, sessionId, sessionState])

  const sessionError = session?.error
  useEffect(() => {
    if (sessionError !== 'NO_NEW_RECEIPTS') return
    void cancel().then(() => { if (mounted.current) setNotice(k('no_new_receipts')) })
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per refused session
  }, [sessionError])

  async function cancel() {
    const id = currentId.current
    currentId.current = null
    setSession(null)
    setImage(null)
    setError(null)
    setLaunchUrl(null)
    if (imageUrl.current) { URL.revokeObjectURL(imageUrl.current); imageUrl.current = null }
    if (id) await fetch(`${ROOT}/${id}`, { method: 'DELETE', keepalive: true }).catch(() => { /* Optional availability or best-effort cleanup; worker TTL closes abandoned sessions. */ })
  }
  async function start() {
    setBusy(true); setError(null); setNotice(null)
    try {
      const response = await fetch(ROOT, { method: 'POST' })
      if (!response.ok) throw new Error('start')
      const data = await response.json() as Session
      if (!mounted.current) { void fetch(`${ROOT}/${data.id}`, { method: 'DELETE', keepalive: true }); return }
      currentId.current = data.id
      setSession(data)
    } catch { if (mounted.current) setError(k('start_failed')) }
    finally { if (mounted.current) setBusy(false) }
  }
  async function act(body: { type: 'navigate'; id: string } | { type: 'export' } | { type: 'same_device' }) {
    const id = currentId.current
    if (!id) return
    setBusy(true); setError(null)
    try {
      const response = await fetch(`${ROOT}/${id}/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      if (!response.ok) {
        const failure = await response.json().catch(() => null)
        if (currentId.current === id && mounted.current) {
          setError(failure?.error === 'COMPANY_MISMATCH' ? k('company') : failure?.error === 'NO_RECEIPTS' ? k('no_receipts') : k('layout'))
        }
        return
      }
      const next = await response.json() as Session
      if (currentId.current === id && mounted.current) {
        setSession(next)
        if (next.launchUrl && BANKID_LAUNCH.test(next.launchUrl)) {
          setLaunchUrl(next.launchUrl)
          // Still inside the tap's user activation on most phones; the link below covers the rest.
          window.location.href = next.launchUrl
        }
      }
    } catch { if (currentId.current === id && mounted.current) setError(k('layout')) }
    finally { if (mounted.current) setBusy(false) }
  }
  async function preview() {
    const id = currentId.current
    if (!id) return
    setBusy(true)
    try {
      if (onReady) {
        // The caller owns the worker session from here (review, then register or cancel): forget it
        // first, so this card unmounting while the caller shows its review does not close it.
        currentId.current = null
        setSession(null); setImage(null); setLaunchUrl(null)
        await onReady(id)
        return
      }
      const response = await fetch(`${ROOT}/${id}/file`, { cache: 'no-store' })
      if (!response.ok) throw new Error('file')
      const blob = await response.blob()
      if (currentId.current !== id || !mounted.current) return
      await cancel()
      // Cancelling waits on the worker: the step may have gone meanwhile (a card target chosen).
      if (!mounted.current) return
      onFile?.(new File([blob], `${bank}.csv`, { type: 'text/csv' }))
    } catch { if (mounted.current) setError(k('failed')) }
    finally { if (mounted.current) setBusy(false) }
  }
  useEffect(() => {
    if (!autoStart || autoStarted.current || !enabled || setupError || disabled || session) return
    autoStarted.current = true
    void start()
  })

  if (!enabled) return null
  return <section className="space-y-3 rounded-lg border p-4" aria-label={t(k('title'))}>
    <p className="font-medium">{t(k('title'))}</p>
    <p className="text-sm text-muted-foreground">{t(k('description'))}</p>
    {children}
    {setupError === 'AVANZA_ACCOUNT_REQUIRED' && !session ? <p className="text-sm text-muted-foreground">{t(k('account_required'))}</p> : !session ? <Button variant="outline" onClick={() => void start()} disabled={disabled || busy} loading={busy}>{t(k('start'))}</Button> : <>
      <p role="status" className="flex items-center gap-2 text-sm">
        {(session.state === 'exporting' || session.state === 'starting') && <SpinnerIcon className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />}
        {t(k(`state_${session.state}`))}
      </p>
      {image && session.state !== 'ready' && session.state !== 'exporting' && <div className="overflow-auto rounded-md border bg-white">
        {/* Bank screenshots are short-lived authenticated blobs and cannot use the image optimizer. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={image} alt={t(k('screen'))} className="mx-auto h-auto max-w-full" />
      </div>}
      <div className="flex flex-wrap gap-2">
        {(bank === 'avanza' || bank === 'hallon') && session.state === 'login' && !launchUrl && <Button variant="outline" disabled={disabled || busy} loading={busy} onClick={() => void act({ type: 'same_device' })}>{t(k('same_device'))}</Button>}
        {launchUrl && session.state === 'login' && <Button asChild><a href={launchUrl}>{t(k('open_bankid'))}</a></Button>}
        {session.actions?.map(action => <Button key={action.id} variant="outline" disabled={disabled || busy} onClick={() => void act({ type: 'navigate', id: action.id })}>{action.label}</Button>)}
        {session.canExport && <Button disabled={disabled || busy} loading={busy} onClick={() => void act({ type: 'export' })}>{t(k('export'))}</Button>}
        {session.state === 'ready' && <Button disabled={disabled || busy} loading={busy} onClick={() => void preview()}>{t(k('preview'))}</Button>}
        <Button variant="ghost" disabled={busy} onClick={() => void cancel()}>{t(k('cancel'))}</Button>
      </div>
    </>}
    {notice && !session && <p role="status" className="text-sm">{t(notice)}</p>}
    {(error || session?.error) && <p role="alert" className="text-sm text-destructive">{t(error || (session?.error === 'NO_RECEIPTS' ? k('no_receipts') : session?.error === 'COMPANY_MISMATCH' ? k('company') : k('failed')))}</p>}
  </section>
}
