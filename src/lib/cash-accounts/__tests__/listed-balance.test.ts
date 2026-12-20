import { oldestBalanceRead } from '../balance-read-at'
import { describe, expect, it } from 'vitest'
import { compareBooked } from '@/components/common/BookedBalanceMark'
import { balanceLines, listedOrCachedBalance, listedOrCachedSnapshot, skattekontoShownBalance } from '../listed-balance'
