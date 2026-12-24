import { describe, expect, it, vi } from 'vitest'
vi.mock('server-only', () => ({}))
import { reservedOnAccount } from '../service'

const rows = [
  { title: 'Lön', date: '2026-12-22', amount: -8400, status: 'Pågående' },
  { title: 'Kortköp', date: '2026-12-22', amount: -190, status: 'Pågående' },
]

describe('reservedOnAccount', () => {
  it('sums the bank\'s reserved rows in öre and carries the stored available balance', () => {
    expect(reservedOnAccount({ balance: 43110.55, available_balance: 34520.55, bank_reservations: { read_at: '2026-12-23T08:00:00Z', rows } }))
      .toEqual({ read_at: '2026-12-23T08:00:00Z', total: -8590, available: 34520.55, rows })
    expect(reservedOnAccount({ balance: 1, available_balance: null, bank_reservations: { read_at: 'x', rows: [{ amount: -0.1 }, { amount: -0.2 }] } })?.total).toBe(-0.3)
  })

  it('says nothing without a booked balance, rows or a readable read', () => {
    expect(reservedOnAccount({ balance: null, available_balance: null, bank_reservations: { read_at: 'x', rows } })).toBeNull()
    expect(reservedOnAccount({ balance: 1, available_balance: 1, bank_reservations: { read_at: 'x', rows: [] } })).toBeNull()
    expect(reservedOnAccount({ balance: 1, available_balance: 1, bank_reservations: null })).toBeNull()
    expect(reservedOnAccount({ balance: 1, available_balance: 1, bank_reservations: { rows } })).toBeNull()
    expect(reservedOnAccount({ balance: 1, available_balance: 1, bank_reservations: { read_at: 'x', rows: [{ amount: 'x' }] } })).toBeNull()
  })
})
