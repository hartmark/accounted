'use client'

import { IntlError, IntlErrorCode, useTranslations } from 'next-intl'
import { reportIntlError } from '@/i18n/report-missing-message'
import { Badge } from '@/components/ui/badge'
import { JOURNAL_ENTRY_SOURCE_TYPES } from '@/lib/bookkeeping/journal-entry-source-types'
import type { JournalEntry } from '@/types'

type BadgeVariant = 'default' | 'secondary' | 'warning' | 'destructive'

// null: the normal state is not an exception, so it renders as muted text
// instead of a chip.
const statusVariants: Record<string, BadgeVariant | null> = {
  draft: 'secondary',
  posted: null,
  reversed: 'warning',
  cancelled: 'secondary',
}

const sourceTypeVariants: Record<string, BadgeVariant> = {
  storno: 'destructive',
  correction: 'default',
}

/**
 * Hook returning a source_type's label. A type without a label shows its raw value and is
 * reported as a missing message (console and server log), never silently.
 */
export function useSourceTypeLabel(): (sourceType: string) => string {
  const t = useTranslations('journal_status')
  return (sourceType) => {
    const key = `source_label_${sourceType}`
    if (t.has(key)) return t(key)
    reportIntlError(new IntlError(IntlErrorCode.MISSING_MESSAGE, `Could not resolve \`journal_status.${key}\` in messages.`))
    return sourceType
  }
}

/** Label map for the register and other consumers of the shared source-type list. */
export function useSourceTypeLabels(): Record<string, string> {
  const label = useSourceTypeLabel()
  const out: Record<string, string> = {}
  for (const key of JOURNAL_ENTRY_SOURCE_TYPES) out[key] = label(key)
  return out
}

interface Props {
  entry: JournalEntry
  showStatus?: boolean
}

export default function JournalEntryStatusBadge({ entry, showStatus = true }: Props) {
  const t = useTranslations('journal_status')
  const statusVariant = statusVariants[entry.status]
  const sourceVariant = sourceTypeVariants[entry.source_type]

  const statusLabelKey =
    entry.status === 'draft' ? 'status_draft'
      : entry.status === 'posted' ? 'status_posted'
      : entry.status === 'reversed' ? 'status_reversed'
      : entry.status === 'cancelled' ? 'status_cancelled'
      : null

  const sourceLabelKey =
    entry.source_type === 'storno' ? 'source_storno'
      : entry.source_type === 'correction' ? 'source_correction'
      : null

  return (
    <span className="inline-flex items-center gap-1">
      {showStatus && statusVariant !== undefined && statusLabelKey && (
        statusVariant ? (
          <Badge variant={statusVariant} className="text-xs px-1.5 py-0">
            {t(statusLabelKey)}
          </Badge>
        ) : (
          <span className="text-xs text-muted-foreground">{t(statusLabelKey)}</span>
        )
      )}
      {sourceVariant && sourceLabelKey && (
        <Badge variant={sourceVariant} className="text-xs px-1.5 py-0">
          {t(sourceLabelKey)}
        </Badge>
      )}
    </span>
  )
}
