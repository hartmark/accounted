'use client'

import { useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { ArrowPathIcon, PlusIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useBankSync } from '@/components/transactions/BankSyncNowButton'
import { useAgeFormatter } from '@/components/transactions/BankSyncStatusChip'
import type { FetchAccountRef } from '@/lib/cash-accounts/labels'

interface TransactionStatusBarProps {
  children?: ReactNode
  onOpenCreateDialog: () => void
  /** Avanza/Northmill accounts in view: each syncs through BankID. */
  fetchAccounts?: FetchAccountRef[]
  onSyncAccount?: (account: FetchAccountRef) => void
  /** Bank accounts in view without a connection: each syncs from a statement file. */
  fileAccounts?: Array<{ id: string; name: string }>
  onSyncFile?: (account: { id: string; name: string }) => void
  /** The bank connection (PSD2) has accounts in view: all sources, or a connected account chosen. */
  connectedInView?: boolean
}

type SyncTarget = { kind: 'psd2' } | { kind: 'fetch'; account: FetchAccountRef } | { kind: 'file'; account: { id: string; name: string } }

/**
 * Page header (V7 Pengar, Bankrader): the title, a small "Synka" for the accounts in view and the
 * filled primary, "Ny transaktion". Synka does it at once when one thing can sync (the chosen
 * account, or only the bank connection); with several it asks which. Bank files are imported
 * under Import, not here.
 */
export default function TransactionStatusBar({
  onOpenCreateDialog,
  children,
  fetchAccounts = [],
  onSyncAccount,
  fileAccounts = [],
  onSyncFile,
  connectedInView = true,
}: TransactionStatusBarProps) {
  const { canWrite } = useCanWrite()
  const t = useTranslations('transactions')
  const tSync = useTranslations('bank_sync_fetch')
  const { connections, hasBankSync, syncAll, lastSyncedAt, isBusy } = useBankSync()
  const formatAge = useAgeFormatter()
  const [choosing, setChoosing] = useState(false)

  // The bank connection syncs only once a bank is actually connected and the plan includes PSD2
  // sync; for a connected company without the plan the footer status chip carries the upgrade link.
  const psd2 = hasBankSync && (connections?.length ?? 0) > 0 && connectedInView
  const targets: SyncTarget[] = [
    ...(psd2 ? [{ kind: 'psd2' } as const] : []),
    ...fetchAccounts.map((account) => ({ kind: 'fetch', account }) as const),
    ...fileAccounts.map((account) => ({ kind: 'file', account }) as const),
  ]

  const run = (target: SyncTarget) => {
    setChoosing(false)
    if (target.kind === 'psd2') void syncAll()
    else if (target.kind === 'file') onSyncFile?.(target.account)
    else onSyncAccount?.(target.account)
  }

  return (
    <>
      <PageHeader title={t('page_title')} action={<>
        {children}
        {targets.length > 0 && (
          <Button
            size="toolbar"
            variant="outline"
            disabled={!canWrite || isBusy}
            aria-busy={isBusy || undefined}
            title={psd2 && lastSyncedAt ? t('create_synka_desc_last', { age: formatAge(lastSyncedAt) }) : undefined}
            onClick={() => (targets.length === 1 ? run(targets[0]) : setChoosing(true))}
          >
            <ArrowPathIcon className={isBusy ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
            {isBusy ? t('bank_sync_button_syncing') : t('sync_button')}
          </Button>
        )}
        <Button
          size="toolbar"
          disabled={!canWrite}
          title={!canWrite ? t('viewer_disabled_tooltip') : undefined}
          onClick={onOpenCreateDialog}
        >
          <PlusIcon className="h-4 w-4" />
          {t('action_new_transaction')}
        </Button>
      </>} />
      <Dialog open={choosing} onOpenChange={setChoosing}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('sync_choose_title')}</DialogTitle>
            <DialogDescription>{t('sync_choose_description')}</DialogDescription>
          </DialogHeader>
          <ul className="space-y-2">
            {targets.map((target) => (
              <li key={target.kind === 'psd2' ? 'psd2' : target.account.id}>
                <Button variant="outline" className="h-auto w-full justify-start gap-3 py-2 text-left" onClick={() => run(target)}>
                  <ArrowPathIcon className="h-4 w-4 shrink-0" />
                  <span className="flex flex-col">
                    <span>{target.kind === 'psd2' ? t('sync_connected_banks') : target.kind === 'file' ? tSync('sync_file', { account: target.account.name }) : tSync('sync_account', { account: target.account.name })}</span>
                    <span className="text-xs text-muted-foreground">
                      {target.kind === 'psd2'
                        ? (lastSyncedAt ? t('create_synka_desc_last', { age: formatAge(lastSyncedAt) }) : t('create_synka_desc'))
                        : target.kind === 'file' ? tSync('sync_file_desc') : tSync('sync_account_desc')}
                    </span>
                  </span>
                </Button>
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
    </>
  )
}
