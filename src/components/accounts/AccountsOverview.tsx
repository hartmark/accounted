'use client'

import { Fragment, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { TH_CLASS, TD_CLASS, QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { DefEmpty } from '@/components/ui/detail-section'
import { Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { useCompany } from '@/contexts/CompanyContext'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ArrowPathIcon, BuildingLibraryIcon, EllipsisHorizontalIcon, PencilIcon, TrashIcon } from '@/components/icons'
import { RemoveCashAccountDialog } from '@/components/settings/RemoveCashAccountDialog'
import ChangeAccountLedgerDialog, { type LedgerChangeAccountRow } from '@/components/accounts/ChangeAccountLedgerDialog'
import RenameAccountDialog from './RenameAccountDialog'
import ConnectFetchAccountDialog from './ConnectFetchAccountDialog'
import { useFetchBanksEnabled } from '@/lib/hooks/use-fetch-banks-enabled'
import { BookedBalanceMark, compareBooked } from '@/components/common/BookedBalanceMark'
import { BankFetchSyncDialog, FileSyncDialog } from '@/components/banking/BankFetchSync'
import { refreshAccountLists } from '@/lib/bank-browser/refresh-account-lists'
import { useBankSync } from '@/components/transactions/BankSyncNowButton'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { cashAccountFetchBank, type FetchAccountRef } from '@/lib/cash-accounts/labels'
import { AccountLogo } from '@/components/reconciliation/ReconciliationRail'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import { isBankCashAccount } from '@/lib/cash-accounts/invoice-payee-rules'
import { reconciliationHref } from '@/lib/reconciliation/account-links'
import { parseAccountKey, type ReconciliationAccount } from '@/lib/reconciliation/schemas'

async function fetchAccounts(url: string): Promise<ReconciliationAccount[]> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} ${res.status}`)
  const json = (await res.json()) as { data?: { accounts?: ReconciliationAccount[] } }
  return json.data?.accounts ?? []
}

const COLUMNS = 7

/**
 * Konton: the one list of every account with an outside truth (product
 * decision 2026-10-18 merged the Översikt and Avstämning lists, which read
 * the same accounts from the same route). Bank accounts and the skattekonto
 * first, the balance accounts without a feed folded under their own group so
 * the bank rows stay in view. Each row says when the account was last read,
 * through which date it is signed off, how many rows still need a look, what
 * is unexplained and the balance the outside last reported; the row opens the
 * account's reconciliation. The mark in front of the name says where the
 * money comes from, so there is no source column.
 *
 * The route is read without a window, so the counts and the unexplained
 * difference cover 1 January to today: the service default the v1 API and
 * the MCP resource share, so the list says what an agent sees.
 *
 * A bank row carries "Ta bort konto" (PH 222): the dialog asks removal's dry
 * run and, when the rows must stay, offers to archive the account instead.
 * One no bank connection holds also carries "Byt bokföringskonto"; a synced
 * one has it on its connection under Inställningar > Kopplingar.
 */
export default function AccountsOverview({ autorun = false }: { autorun?: boolean }) {
  const t = useTranslations('accounts_v2')
  const { canWrite } = useViewerLock()
  // A bank account's name is a payee detail: owner/admin only, as the server enforces.
  const { role } = useCompany()
  const canRename = canWrite && (role === 'owner' || role === 'admin')
  const tCommon = useTranslations('common')
  const tRec = useTranslations('reconciliation')
  const tParm = useTranslations('bokslutsbilagor')
  const tRemove = useTranslations('settings_voucher_series')
  const tLedger = useTranslations('bank_ledger_change')
  const router = useRouter()
  const { data, isLoading, error, mutate } = useSWR<ReconciliationAccount[]>('/api/reconciliation/accounts?include_archived=true', fetchAccounts)
  const [manualOpen, setManualOpen] = useState(false)
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [reactivating, setReactivating] = useState<string | null>(null)
  const [removing, setRemoving] = useState<{ id: string; label: string } | null>(null)
  const [changing, setChanging] = useState<LedgerChangeAccountRow | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
  const [syncing, setSyncing] = useState<FetchAccountRef | null>(null)
  const [connecting, setConnecting] = useState<{ id: string; name: string } | null>(null)
  const [fileSyncing, setFileSyncing] = useState<{ id: string; name: string } | null>(null)
  // Synka: a bank connection syncs at once, an Avanza/Northmill account through BankID.
  const { syncAll, isBusy: psd2Busy } = useBankSync()
  const { cashAccounts } = useCashAccounts()
  const fetchBankOf = (id: string) => {
    const account = cashAccounts.find((a) => a.id === id)
    return account ? cashAccountFetchBank(account) : null
  }
  const accounts = data ?? []
  // A reconnect duplicate stays listed, muted with its marker: it may still
  // hold rows nobody linked.
  const fed = accounts.filter((a) => a.kind !== 'manual' && !a.archived)
  const manual = accounts.filter((a) => a.kind === 'manual')
  // Archived bank accounts: folded at the end, each can be turned back on.
  const archived = accounts.filter((a) => a.archived)

  const reactivate = async (a: ReconciliationAccount) => {
    const key = parseAccountKey(a.account_key)
    if (key?.kind !== 'bank') return
    setReactivating(a.account_key)
    try {
      const res = await fetch(`/api/cash-accounts/${key.cashAccountId}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }),
      })
      if (res.ok) { refreshAccountLists(); await mutate() }
    } finally {
      setReactivating(null)
    }
  }
  const reactivateButton = (a: ReconciliationAccount, labeled: boolean) => canRename ? (
    <Button
      variant={labeled ? 'outline' : 'ghost'}
      size="toolbar"
      className="gap-1.5"
      loading={reactivating === a.account_key}
      aria-label={t('reactivate_account', { account: a.name })}
      onClick={(e) => { e.stopPropagation(); void reactivate(a) }}
    >
      <ArrowPathIcon className="h-4 w-4" />
      {t('reactivate_short')}
    </Button>
  ) : null
  // The ledger account's balance in the books and the bank rows the account keeps.
  // An archived account without bank rows can go entirely (the books keep its ledger account).
  const archivedRemoveButton = (a: ReconciliationAccount, labeled: boolean) => {
    const key = parseAccountKey(a.account_key)
    if (!canRename || key?.kind !== 'bank' || (a.transaction_count ?? 0) > 0) return null
    return (
      <Button
        variant={labeled ? 'outline' : 'ghost'}
        size={labeled ? 'toolbar' : 'icon'}
        className={cn(labeled ? 'gap-1.5' : 'h-8 w-8', 'text-destructive hover:text-destructive')}
        aria-label={t('remove_account', { account: a.name })}
        title={t('remove_account', { account: a.name })}
        onClick={(e) => { e.stopPropagation(); setRemoving({ id: key.cashAccountId, label: a.name }) }}
      >
        <TrashIcon className="h-4 w-4" />
        {labeled && t('remove_short')}
      </Button>
    )
  }
  const archivedSummary = (a: ReconciliationAccount) => [
    a.booked_balance != null ? t('archived_booked', { amount: formatRowAmount(a.booked_balance, a.currency) }) : null,
    t('archived_rows', { count: a.transaction_count ?? 0 }),
  ].filter(Boolean).join(' · ')
  const archivedHref = (a: ReconciliationAccount) => {
    const key = parseAccountKey(a.account_key)
    return key?.kind === 'bank' ? `/transactions?source=${encodeURIComponent(`acct:${key.cashAccountId}`)}&view=history` : null
  }
  const archivedCard = (a: ReconciliationAccount) => (
    <li key={a.account_key} className="border-b-hairline py-3">
      <Link href={archivedHref(a) ?? '#'} className="flex items-center gap-3 opacity-80 hover:opacity-100">
        <AccountLogo account={a} className="h-8 w-8 text-xs" />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium" data-ph-mask>{a.name}</span>
          <span className="block text-xs tabular-nums text-muted-foreground">
            <span data-ph-mask>{a.account_number}</span> · {t('archived_label')}
          </span>
          <span className="block text-xs tabular-nums text-muted-foreground" data-ph-mask>{archivedSummary(a)}</span>
        </span>
      </Link>
      {canRename && <div className="mt-2.5 flex flex-wrap gap-2 pl-11">{reactivateButton(a, true)}{archivedRemoveButton(a, true)}</div>}
    </li>
  )
  const archivedRow = (a: ReconciliationAccount) => (
    <tr key={a.account_key} className="cursor-pointer opacity-80 transition-colors hover:bg-secondary/35 hover:opacity-100" onClick={() => { const href = archivedHref(a); if (href) router.push(href) }}>
      <td className={cn(TD_CLASS, '!pl-0')}>
        <span className="flex items-center gap-3">
          <AccountLogo account={a} className="h-7 w-7 text-xs" />
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="truncate font-medium" data-ph-mask>{a.name}</span>
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground"><span data-ph-mask>{a.account_number}</span> · {t('archived_label')}</span>
          </span>
        </span>
      </td>
      <td colSpan={4} className={TD_CLASS} />
      <td className={cn(TD_CLASS, 'whitespace-nowrap text-right text-xs tabular-nums text-muted-foreground')} data-ph-mask>{archivedSummary(a)}</td>
      <td className={cn(TD_CLASS, 'w-0 !pr-0')} onClick={(e) => e.stopPropagation()}>
        <span className="flex items-center justify-end gap-0.5">{reactivateButton(a, false)}{archivedRemoveButton(a, false)}</span>
      </td>
    </tr>
  )
  const archivedToggle = (
    <span className="flex items-center gap-3">
      <span>
        {t('archived_group')}
        <span className="ml-1.5 font-normal tabular-nums" data-ph-mask>{archived.length}</span>
      </span>
      <button
        type="button"
        onClick={() => setArchivedOpen((v) => !v)}
        aria-expanded={archivedOpen}
        className="normal-case tracking-normal text-xs font-normal text-muted-foreground underline decoration-foreground/25 underline-offset-2 hover:text-foreground"
      >
        {archivedOpen ? t('archived_hide') : t('archived_show', { count: archived.length })}
      </button>
    </span>
  )

  // "Senast läst": when the outside last reported the balance, else when the
  // feed last delivered; the status as_of is the moment the row was computed
  // and says nothing about the feed.
  const lastReadFor = (a: ReconciliationAccount) => (a.kind === 'manual' ? null : (a.balance_at ?? a.source.synced_at))
  const toReview = (a: ReconciliationAccount) => {
    const c = a.status?.open_counts
    return c ? c.proposed + c.unmatched_external + c.unmatched_ledger : 0
  }

  // Row actions. On a phone they sit as labelled buttons on their own line of the card; in the
  // table as icons in the actions column beside ⋯, the same place on every row.
  const actionClass = (labeled: boolean) => (labeled ? 'gap-1.5' : 'h-8 w-8 shrink-0 text-muted-foreground hover:text-foreground')
  const renameButton = (id: string, name: string, labeled = false) => (
    <Button
      variant={labeled ? 'outline' : 'ghost'}
      size={labeled ? 'toolbar' : 'icon'}
      className={actionClass(labeled)}
      aria-label={t('rename_account', { account: name })}
      title={t('rename_account', { account: name })}
      onClick={(e) => { e.stopPropagation(); setRenaming({ id, name }) }}
    >
      <PencilIcon className="h-4 w-4" />
      {labeled && t('rename_short')}
    </Button>
  )

  // "Koppla": a plain bank account (no bank connection, no fetch) can be tied to Avanza/Northmill.
  const fetchEnabled = useFetchBanksEnabled(canRename)
  const canConnect = (a: ReconciliationAccount, cashAccountId: string) => {
    if (!fetchEnabled || !canRename || a.source.type === 'psd2' || fetchBankOf(cashAccountId)) return false
    const account = cashAccounts.find((c) => c.id === cashAccountId)
    return Boolean(account) && account?.kind !== 'card'
  }
  const connectButton = (a: ReconciliationAccount, cashAccountId: string, labeled = false) => canConnect(a, cashAccountId) ? (
    <Button
      variant={labeled ? 'outline' : 'ghost'}
      size={labeled ? 'toolbar' : 'icon'}
      className={actionClass(labeled)}
      aria-label={t('connect_account', { account: a.name })}
      title={t('connect_account', { account: a.name })}
      onClick={(e) => { e.stopPropagation(); setConnecting({ id: cashAccountId, name: a.name }) }}
    >
      <BuildingLibraryIcon className="h-4 w-4" />
      {labeled && t('connect_short')}
    </Button>
  ) : null
  // Every bank account syncs: its connection, its BankID fetch, or (no connection) a statement file.
  const isBankAccount = (cashAccountId: string) => cashAccounts.find((c) => c.id === cashAccountId)?.kind !== 'card'
  const canSync = (a: ReconciliationAccount, cashAccountId: string) => Boolean(fetchBankOf(cashAccountId)) || a.source.type === 'psd2' || isBankAccount(cashAccountId)
  const syncButton = (a: ReconciliationAccount, cashAccountId: string, labeled = false) => {
    const bank = fetchBankOf(cashAccountId)
    if (!canSync(a, cashAccountId)) return null
    return (
      <Button
        variant={labeled ? 'outline' : 'ghost'}
        size={labeled ? 'toolbar' : 'icon'}
        className={actionClass(labeled)}
        aria-label={t('sync_account', { account: a.name })}
        title={t('sync_account', { account: a.name })}
        disabled={a.source.type === 'psd2' && psd2Busy}
        onClick={(e) => {
          e.stopPropagation()
          if (bank) setSyncing({ id: cashAccountId, name: a.name, bank })
          else if (a.source.type === 'psd2') void syncAll().then(() => mutate())
          else setFileSyncing({ id: cashAccountId, name: a.name })
        }}
      >
        <ArrowPathIcon className={cn('h-4 w-4', a.source.type === 'psd2' && psd2Busy && 'animate-spin')} />
        {labeled && t('sync_short')}
      </Button>
    )
  }

  /** The balance against the books: ✓ when they agree, else the booked amount. */
  const bookedMark = (a: ReconciliationAccount) => {
    const comparison = compareBooked(a.balance, a.booked_balance, (n) => formatRowAmount(n, a.currency))
    return comparison ? <BookedBalanceMark comparison={comparison} /> : null
  }

  const toneFor = (a: ReconciliationAccount) => {
    const unexplained = a.status?.unexplained_difference ?? null
    return unexplained == null
      ? ''
      : a.status?.state === 'reconciled'
        ? 'text-success'
        : Math.abs(unexplained) >= 0.005
          ? 'text-warning'
          : ''
  }

  /** A phone: one card per account, the balance in view without sideways scrolling. */
  const renderCard = (a: ReconciliationAccount) => {
    const review = toReview(a)
    const lastRead = lastReadFor(a)
    const unexplained = a.status?.unexplained_difference ?? null
    const href = reconciliationHref(a, { autorun })
    const key = parseAccountKey(a.account_key)
    const cashAccountId = key?.kind === 'bank' ? key.cashAccountId : null
    return (
      <li key={a.account_key} className={cn('border-b-hairline py-3', a.superseded_by && 'opacity-60')}>
        <div className="flex items-center gap-3">
          <Link href={href} className="flex min-w-0 flex-1 items-center gap-3">
            <AccountLogo account={a} className="h-8 w-8 text-xs" />
            <span className="min-w-0">
              <span className="block truncate font-medium" data-ph-mask>{a.name}</span>
              <span className="block text-xs tabular-nums text-muted-foreground">
                <span data-ph-mask>{a.account_number}</span>
                {a.currency !== 'SEK' ? ` · ${a.currency}` : ''}
                {a.superseded_by ? ` · ${tRec('rail_superseded')}` : ''}
              </span>
            </span>
          </Link>
          <span className="flex shrink-0 flex-col items-end gap-0.5">
            <Link href={href} className="text-right tabular-nums font-medium" data-ph-mask>
              {a.balance != null ? formatRowAmount(a.balance, a.currency) : <DefEmpty />}
            </Link>
            {bookedMark(a)}
          </span>
        </div>
        <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 pl-11 text-xs text-muted-foreground">
          <div className="flex justify-between gap-2"><dt>{t('th_synced')}</dt><dd className="date-figures">{lastRead ? formatDate(lastRead) : '–'}</dd></div>
          <div className="flex justify-between gap-2"><dt>{t('th_signed_off')}</dt><dd className="date-figures">{a.signed_off_through ? formatDate(a.signed_off_through) : tRec('v2_never')}</dd></div>
          <div className="flex justify-between gap-2"><dt>{t('th_review')}</dt><dd data-ph-mask>{review > 0 ? review : '–'}</dd></div>
          <div className="flex justify-between gap-2"><dt>{tRec('v2_th_unexplained')}</dt><dd className={cn('tabular-nums', toneFor(a))} data-ph-mask>{unexplained == null ? '–' : formatRowAmount(unexplained, a.currency)}</dd></div>
        </dl>
        {cashAccountId && canWrite && (
          <div className="mt-2.5 flex flex-wrap gap-2 pl-11">
            {syncButton(a, cashAccountId, true)}
            {connectButton(a, cashAccountId, true)}
            {canRename && renameButton(cashAccountId, a.name, true)}
            {/* The table's ⋯ menu has no room on a phone: removal sits with the other actions (owner/admin). */}
            {canRename && <Button
              variant="outline"
              size="toolbar"
              className="gap-1.5 text-destructive hover:text-destructive"
              onClick={(e) => { e.stopPropagation(); setRemoving({ id: cashAccountId, label: a.name }) }}
            >
              <TrashIcon className="h-4 w-4" />
              {t('remove_short')}
            </Button>}
          </div>
        )}
      </li>
    )
  }

  const renderRow = (a: ReconciliationAccount) => {
    const review = toReview(a)
    const lastRead = lastReadFor(a)
    const unexplained = a.status?.unexplained_difference ?? null
    // Green only when the account is reconciled: a zero with open rows is
    // not settled, just not yet explained.
    const tone =
      unexplained == null
        ? ''
        : a.status?.state === 'reconciled'
          ? 'text-success'
          : Math.abs(unexplained) >= 0.005
            ? 'text-warning'
            : ''
    const href = reconciliationHref(a, { autorun })
    const key = parseAccountKey(a.account_key)
    const cashAccountId = key?.kind === 'bank' ? key.cashAccountId : null
    return (
      <tr
        key={a.account_key}
        className={cn('group cursor-pointer transition-colors duration-150 hover:bg-secondary/35', a.superseded_by && 'opacity-60')}
        onClick={() => router.push(href)}
      >
        <td className={cn(TD_CLASS, 'max-w-0 !pl-0')}>
          <span className="flex items-center gap-1">
          <Link href={href} onClick={(e) => e.stopPropagation()} className="flex min-w-0 items-center gap-3">
            <AccountLogo account={a} className="h-7 w-7 text-xs" />
            {/* One line (convention 4): number, currency and the superseded
                marker ride muted beside the name; the source stays in the tooltip. */}
            <span className="flex min-w-0 items-baseline gap-2" title={t(`source_${a.source.type}`)}>
              <span className="truncate font-medium" data-ph-mask>
                {a.name}
              </span>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                <span data-ph-mask>{a.account_number}</span>
                {a.currency !== 'SEK' ? ` · ${a.currency}` : ''}
                {a.superseded_by ? ` · ${tRec('rail_superseded')}` : ''}
              </span>
            </span>
          </Link>
          </span>
        </td>
        {/* On a phone (below sm) the row is the account and its balance:
            the dates, the open rows and Oförklarat are in the account's
            reconciliation, which the row opens. */}
        <td className={cn(TD_CLASS, 'hidden whitespace-nowrap date-figures text-muted-foreground sm:table-cell')}>
          {lastRead ? formatDate(lastRead) : <DefEmpty />}
        </td>
        {/* Normal states are muted text (convention 5): a date, or never. */}
        <td className={cn(TD_CLASS, 'hidden whitespace-nowrap date-figures text-muted-foreground sm:table-cell')}>
          {a.signed_off_through ? formatDate(a.signed_off_through) : tRec('v2_never')}
        </td>
        <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-muted-foreground sm:table-cell')} data-ph-mask>
          {review > 0 ? tRec('v2_rows_open', { count: review }) : <DefEmpty />}
        </td>
        <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums sm:table-cell', tone)} data-ph-mask>
          {unexplained == null ? <DefEmpty /> : formatRowAmount(unexplained, a.currency)}
        </td>
        <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')} data-ph-mask>
          <span className="inline-flex items-center justify-end gap-1.5">
            {a.balance != null ? formatRowAmount(a.balance, a.currency) : <DefEmpty />}
            {bookedMark(a)}
          </span>
        </td>
        <td className={cn(TD_CLASS, 'w-0 !pr-0')} onClick={(e) => e.stopPropagation()}>
          <span className="flex items-center justify-end gap-0.5">
          {cashAccountId && canWrite && syncButton(a, cashAccountId)}
          {cashAccountId && connectButton(a, cashAccountId)}
          {cashAccountId && canRename && renameButton(cashAccountId, a.name)}
          {cashAccountId && canWrite && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label={t('row_more', { account: a.name })}>
                  <EllipsisHorizontalIcon className="h-[15px] w-[15px]" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {a.source.type !== 'psd2' && isBankCashAccount({ ledger_account: a.account_number }) && (
                  <DropdownMenuItem onSelect={() => setChanging({ id: cashAccountId, label: a.name, ledger: a.account_number })}>
                    {tLedger('change_title')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={() => setRemoving({ id: cashAccountId, label: a.name })}>
                  {tRemove('remove_confirm_action')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          </span>
        </td>
      </tr>
    )
  }

  return (
    <div className="stagger-enter">
      {/* A failed refresh keeps the rows under one line (Stil v3 states). */}
      {error && data && (
        <AttnLine className="mb-3" action={{ label: tCommon('retry'), onClick: () => void mutate() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      )}
      {/* Bleeds exactly the panel padding (MainContainer px-4 md:px-6) less the
          8px list bleed: a wider bleed overshot a phone's 16px gutter and
          scrolled the page sideways. */}
      <div className="md:hidden">
        {isLoading ? (
          <div className="space-y-3 py-2 animate-late" aria-busy>
            {[1, 2].map((i) => <Skeleton key={i} className="h-14 w-full" />)}
          </div>
        ) : error && !data ? (
          <LoadError title={t('load_failed')} onRetry={() => void mutate()} />
        ) : (
          <ul className="border-t-hairline">
            {fed.length === 0 ? (
              <li className="py-8 text-[13px] text-muted-foreground">
                {t('empty')}{' '}
                <Link href="/settings/banking" className="underline underline-offset-2">{t('connect_bank')}</Link>
              </li>
            ) : fed.map(renderCard)}
            {manual.length > 0 && (
              <li className="py-2 text-xs font-semibold text-muted-foreground">
                {tRec('rail_group_manual')}
                <span className="ml-1.5 font-normal tabular-nums" data-ph-mask>{manual.length}</span>
                <button
                  type="button"
                  onClick={() => setManualOpen((v) => !v)}
                  aria-expanded={manualOpen}
                  className="ml-3 font-normal underline decoration-foreground/25 underline-offset-2 hover:text-foreground"
                >
                  {manualOpen ? tRec('v2_hide_manual') : tRec('v2_show_manual', { count: manual.length })}
                </button>
              </li>
            )}
            {manualOpen && manual.map(renderCard)}
            {archived.length > 0 && <li className="py-2 text-xs font-semibold text-muted-foreground">{archivedToggle}</li>}
            {archivedOpen && archived.map(archivedCard)}
          </ul>
        )}
      </div>
      <div className="-mx-4 hidden overflow-x-auto px-2 md:-mx-6 md:block md:px-4">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={cn(TH_CLASS, '!pl-0 w-full')}>{t('th_account')}</th>
              <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('th_synced')}</th>
              <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('th_signed_off')}</th>
              <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('th_review')}</th>
              <th className={cn(TH_CLASS, 'hidden text-right sm:table-cell')}>{tRec('v2_th_unexplained')}</th>
              <th className={cn(TH_CLASS, 'text-right')}>{t('th_balance')}</th>
              {/* The row menu's width, before there is a row: without it every
                  column moved left by a button when the accounts landed. */}
              <th className={cn(TH_CLASS, '!pr-0')} aria-hidden>
                {canWrite && <span className="block w-7 pointer-coarse:w-10" />}
              </th>
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              // animate-late: LateReveal's hold-back on the row itself, so a
              // fast load never flashes the skeleton rows.
              [1, 2].map((i) => (
                <tr key={i} aria-busy className="animate-late">
                  <td colSpan={COLUMNS} className={cn(TD_CLASS, '!pl-0')}>
                    <span className="flex items-center gap-3">
                      <Skeleton className="h-7 w-7 shrink-0" />
                      <Skeleton className="h-4 w-48" />
                    </span>
                  </td>
                </tr>
              ))
            ) : error && !data ? (
              <tr>
                <td colSpan={COLUMNS} className="!pl-0">
                  <LoadError title={t('load_failed')} onRetry={() => void mutate()} />
                </td>
              </tr>
            ) : (
              <>
                {fed.length === 0 ? (
                  <tr>
                    <td colSpan={COLUMNS} className={cn(TD_CLASS, '!pl-0 py-8 text-muted-foreground')}>
                      {t('empty')}{' '}
                      <Link href="/settings/banking" className="underline underline-offset-2">
                        {t('connect_bank')}
                      </Link>
                    </td>
                  </tr>
                ) : (
                  fed.map(renderRow)
                )}
                {manual.length > 0 && (
                  <Fragment>
                    <tr className="bg-muted/30">
                      <td colSpan={COLUMNS} className="px-0 py-2 text-xs font-semibold text-muted-foreground">
                        <span className="flex items-center gap-3">
                          <span>
                            {tRec('rail_group_manual')}
                            <span className="ml-1.5 font-normal tabular-nums text-muted-foreground" data-ph-mask>
                              {manual.length}
                            </span>
                          </span>
                          <button
                            type="button"
                            onClick={() => setManualOpen((v) => !v)}
                            aria-expanded={manualOpen}
                            className="normal-case tracking-normal text-xs font-normal text-muted-foreground underline decoration-foreground/25 underline-offset-2 hover:text-foreground"
                          >
                            {manualOpen ? tRec('v2_hide_manual') : tRec('v2_show_manual', { count: manual.length })}
                          </button>
                        </span>
                      </td>
                    </tr>
                    {manualOpen && manual.map(renderRow)}
                  </Fragment>
                )}
                {archived.length > 0 && (
                  <Fragment>
                    <tr className="bg-muted/30">
                      <td colSpan={COLUMNS} className="px-0 py-2 text-xs font-semibold text-muted-foreground">{archivedToggle}</td>
                    </tr>
                    {archivedOpen && archived.map(archivedRow)}
                  </Fragment>
                )}
              </>
            )}
          </tbody>
        </table>
      </div>
      <RemoveCashAccountDialog account={removing} onClose={() => setRemoving(null)} onRemoved={() => { refreshAccountLists(); return mutate() }} />
      <ChangeAccountLedgerDialog account={changing} onClose={() => setChanging(null)} onChanged={() => mutate()} />
      <RenameAccountDialog account={renaming} onClose={() => setRenaming(null)} onRenamed={() => void mutate()} />
      <BankFetchSyncDialog account={syncing} onClose={() => setSyncing(null)} onSynced={() => void mutate()} />
      <FileSyncDialog account={fileSyncing} onClose={() => setFileSyncing(null)} onSynced={() => void mutate()} />
      <ConnectFetchAccountDialog account={connecting} onClose={() => setConnecting(null)} onConnected={() => void mutate()} />
      {/* The binder the reconciliations feed, the way there the Avstämning list carried. */}
      {!isLoading && !error && accounts.length > 0 && (
        <Link href="/reports/bokslutsbilagor" className={cn(QUIET_LINK_CLASS, 'mt-4 inline-block')}>
          {tParm('open_parm')}
        </Link>
      )}
    </div>
  )
}
