import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { insertCashAccount, seedCompany } from '@/tests/pg/fixtures'

// Migration 20261223120000_cash_account_bank_reservations.sql: the bank's
// reserved rows are an observation like available_balance. Storing them must
// not read as a configuration change, or every Northmill sync would move
// bank_configuration_token and refuse a callback holding the old token.

const RESERVATIONS = {
  read_at: '2026-12-23T08:00:00.000Z',
  rows: [{ title: 'Lön', date: '2026-12-22', amount: -8400, status: 'Pågående' }],
}

describe('cash_accounts.bank_reservations', () => {
  it('is one of the observation keys', async () => {
    const { rows } = await getPool().query<{ keys: string[] }>(
      `SELECT public.cash_account_observation_keys() AS keys`,
    )
    expect(rows[0].keys).toContain('bank_reservations')
    expect(rows[0].keys).toContain('available_balance')
  })

  it('does not move the bank configuration token when a member stores it', async () => {
    const { userId, companyId } = await seedCompany()
    const accountId = await insertCashAccount({ companyId, ledgerAccount: '1930' })
    await withUserContext(userId, async (client) => {
      const token = async () =>
        (await client.query<{ t: string }>(`SELECT public.bank_configuration_token($1) AS t`, [companyId])).rows[0].t
      const before = await token()
      const updated = await client.query(
        `UPDATE public.cash_accounts SET bank_reservations = $3::jsonb, available_balance = 34520.55
          WHERE company_id = $1 AND id = $2`,
        [companyId, accountId, JSON.stringify(RESERVATIONS)],
      )
      expect(updated.rowCount).toBe(1)
      expect(await token()).toBe(before)
      const stored = await client.query<{ r: typeof RESERVATIONS }>(
        `SELECT bank_reservations AS r FROM public.cash_accounts WHERE id = $1`,
        [accountId],
      )
      expect(stored.rows[0].r).toEqual(RESERVATIONS)
      // A real configuration change still moves it.
      await client.query(`UPDATE public.cash_accounts SET name = 'Ny' WHERE id = $1`, [accountId])
      expect(await token()).not.toBe(before)
    })
  })
})
