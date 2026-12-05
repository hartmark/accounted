import { describe, it, expect } from 'vitest'
import { closingStatementBalance } from '../statement-balance'

describe('closingStatementBalance', () => {
  it('takes the last row of the newest day whatever order the rows come in', () => {
    // Northmill 2026-12-01: 16 484,55 -10 000 -139 = 6 345,55 (the file lists them in either order).
    const rows = [
      { date: '2026-11-23', amount: 16484.55, balance_after: 16484.55 },
      { date: '2026-12-01', amount: -139, balance_after: 16345.55 },
      { date: '2026-12-01', amount: -10000, balance_after: 6345.55 },
    ]
    expect(closingStatementBalance(rows)).toEqual({ balance: 6345.55, date: '2026-12-01' })
    expect(closingStatementBalance([...rows].reverse())).toEqual({ balance: 6345.55, date: '2026-12-01' })
  })

  it('accepts numeric strings from the database', () => {
    expect(closingStatementBalance([{ date: '2026-12-01', amount: '-139.00', balance_after: '6345.55' }])).toEqual({ balance: 6345.55, date: '2026-12-01' })
  })

  it('gives up when the day does not close on one row or carries no saldo', () => {
    expect(closingStatementBalance([
      { date: '2026-12-01', amount: -1, balance_after: 10 },
      { date: '2026-12-01', amount: -1, balance_after: 20 },
    ])).toBeNull()
    expect(closingStatementBalance([{ date: '2026-12-01', amount: -1, balance_after: null }])).toBeNull()
    expect(closingStatementBalance([])).toBeNull()
  })
})
