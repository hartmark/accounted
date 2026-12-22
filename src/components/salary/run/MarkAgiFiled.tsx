'use client'

// "Markera som inlämnad": the run's AGI was filed without Accounted seeing
// the kvittens (filed in Skatteverket's e-tjänst or another system, or signed
// on Mina sidor while the connection cannot read kvittenser). Records the
// date and, optionally, the kvittensnummer; sends nothing to Skatteverket
// (lib/salary/agi/mark-filed.ts).

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'

export const MARK_AGI_FILED_ID = 'mark-agi-filed'

interface Props {
  salaryRunId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onDone: () => void
}

const INPUT = 'h-9 rounded-md border bg-background px-2 text-sm'

export function MarkAgiFiled({ salaryRunId, open, onOpenChange, onDone }: Props) {
  const t = useTranslations('salary_agi')
  const { toast } = useToast()
  const [filedOn, setFiledOn] = useState(() => todayIsoStockholm())
  const [kvittens, setKvittens] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  async function submit() {
    setBusy(true)
    setFailure(null)
    try {
      const res = await fetch(`/api/salary/runs/${salaryRunId}/agi/mark-filed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filed_on: filedOn, kvittensnummer: kvittens.trim() || null }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setFailure(getErrorMessage(body, { fallback: t('mark_filed_retry') }))
        return
      }
      toast({ title: t('mark_filed_done') })
      onOpenChange(false)
      onDone()
    } catch {
      // The request never reached an answer (offline, aborted): say so here; nothing was recorded.
      setFailure(t('mark_filed_retry'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div id={MARK_AGI_FILED_ID} className="scroll-mt-24 text-sm">
      {!open ? (
        <button
          type="button"
          onClick={() => onOpenChange(true)}
          className="text-xs text-muted-foreground underline-offset-[3px] transition-colors duration-150 hover:text-foreground hover:underline"
        >
          {t('mark_filed_toggle')}
        </button>
      ) : (
        <div className="space-y-3 rounded-lg border bg-card p-4">
          <p className="font-medium">{t('mark_filed_title')}</p>
          <p className="text-xs text-muted-foreground">{t('mark_filed_description')}</p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              {t('mark_filed_date')}
              <input type="date" className={INPUT} value={filedOn} max={todayIsoStockholm()} onChange={(e) => e.target.value && setFiledOn(e.target.value)} />
            </label>
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground">
              {t('mark_filed_kvittens')}
              <input className={INPUT} value={kvittens} onChange={(e) => setKvittens(e.target.value)} />
            </label>
          </div>
          {failure && (
            <p role="alert" className="text-xs text-destructive">
              {t('mark_filed_failed')}. {failure}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
              {t('mark_filed_cancel')}
            </Button>
            <Button onClick={() => void submit()} loading={busy}>
              {t('mark_filed_button')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
