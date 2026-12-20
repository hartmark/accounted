'use client'

import { cashAccountsForPicker } from '@/lib/cash-accounts/picker-accounts'
import { fetchListedBalances } from '@/lib/cash-accounts/fetch-listed-balances'

import { UUID_RE } from '@/lib/invariants/uuid'
import { useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore, type ComponentProps } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations, useLocale } from 'next-intl'
import { Button } from '@/components/ui/button'
import { FLOATING_BULK_BAR_CLASS } from '@/components/ui/floating-bulk-bar'
import { PAGE_BOTTOM_BAR_PROPS } from '@/components/ui/fab-clearance'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogVeil, useDashShellInert } from '@/components/ui/dialog'
import { useToast } from '@/components/ui/use-toast'
import { ToastAction } from '@/components/ui/toast'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { ToolbarSearch, TOOLBAR_SEARCH_END_CLASS } from '@/components/ui/toolbar-search'
import { CreateDrawer } from '@/components/ui/create-drawer'
import { OpenOnParam } from '@/components/ui/open-on-param'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { TH_CLASS, QUIET_LINK_CLASS, SHOW_MORE_STEP, ShowMoreFooter, SortableTh } from '@/components/ui/dry-table'
import { AdjustmentsHorizontalIcon, CheckIcon, CreditCardIcon, SpinnerIcon } from '@/components/icons'
import { useUiState } from '@/lib/hooks/use-ui-state'
import { persistUiState } from '@/lib/ui-state/client'
import { TX_COLUMNS, resolveTxColumns, type TxColumnId } from '@/lib/transactions/columns-v2'
import { useUrlSort } from '@/lib/hooks/use-url-sort'
import {
  TX_SORT_COLUMNS,
  TX_SORT_DEFAULT_COLUMN,
  TX_SORT_DEFAULT_DIRECTION,
  compareTxRows,
  isInsideTxWindow,
  txSortOrder,
  type TxSort,
  type TxWindowEdge,
} from '@/lib/lists/list-sort'
import {
  SKATTEKONTO_ACCOUNT_DEFAULT,
  isSkattekontoLedgerAccount,
  type SkattekontoLedgerAccount,
} from '@/lib/skatteverket/skattekonto-account'
import { isOpenSkattekontoRow, skattekontoRowsInBooks } from '@/lib/skatteverket/skattekonto-open-rows'
import { bookSkattekontoRows, splitSkattekontoBulk } from '@/lib/skatteverket/skattekonto-bulk-book'
import { CategoryPopover } from '@/components/transactions/CategoryPopover'
import { cashAccountFetchBank, cashAccountKontoLabel, cashAccountLogoUrl, type FetchAccountRef } from '@/lib/cash-accounts/labels'
import { BankFetchSyncDialog, FileSyncDialog } from '@/components/banking/BankFetchSync'
import { compareBooked } from '@/components/common/BookedBalanceMark'
import { balanceLines as sourceBalanceLines, listedOrCachedSnapshot, skattekontoShownBalance } from '@/lib/cash-accounts/listed-balance'
