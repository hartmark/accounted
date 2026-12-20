import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember, insertFiscalPeriod, insertDraftJournalEntry, insertPostedJournalEntry, insertBalancedLines } from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'

async function world(posted = false) {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const fiscalPeriodId = await insertFiscalPeriod({ userId, companyId })
  const insert = posted ? insertPostedJournalEntry : insertDraftJournalEntry
  const entryId = await insert({ userId, companyId, fiscalPeriodId, sourceType: 'manual', legacyImport: true, voucherNumber: 1 })
  return { userId, companyId, entryId }
}

describe('delete_last_voucher confirmed status', () => {
  it('retains a posted voucher when the caller confirmed a draft', async () => {
    const w = await world(true)
    await expect(withUserContext(w.userId, client => client.query(
      'SELECT public.delete_last_voucher_if_status($1::uuid, $2::uuid, $3::text)', [w.companyId, w.entryId, 'draft'],
    ))).rejects.toMatchObject({ code: 'PT409', message: 'JOURNAL_ENTRY_STATUS_CHANGED' })
    const { rows } = await getPool().query('SELECT status FROM public.journal_entries WHERE id=$1', [w.entryId])
    expect(rows[0]?.status).toBe('posted')
  })

  it('waits for a concurrent posting and checks the status after acquiring its row lock', async () => {
    const w = await world()
    await insertBalancedLines(w.entryId)
    const posting = await getPool().connect()
    try {
      await posting.query('BEGIN')
      await posting.query("UPDATE public.journal_entries SET status='posted' WHERE id=$1", [w.entryId])
      let deletingPid: number | undefined
      const deletion = withUserContext(w.userId, async client => {
        deletingPid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
        return client.query('SELECT public.delete_last_voucher_if_status($1::uuid, $2::uuid, $3::text)', [w.companyId, w.entryId, 'draft'])
      }).catch(error => error)
      let waiting = false
      for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
        if (deletingPid) waiting = (await getPool().query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock'", [deletingPid])).rowCount === 1
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(waiting).toBe(true)
      await posting.query('COMMIT')
      expect(await deletion).toMatchObject({ code: 'PT409', message: 'JOURNAL_ENTRY_STATUS_CHANGED' })
      expect((await getPool().query('SELECT status FROM public.journal_entries WHERE id=$1', [w.entryId])).rows[0]?.status).toBe('posted')
    } finally {
      await posting.query('ROLLBACK')
      posting.release()
    }
  })

  it('refuses a confirmed deletion when no company-scoped row could be locked', async () => {
    const w = await world()
    await expect(withUserContext(w.userId, client => client.query(
      'SELECT public.delete_last_voucher_if_status($1::uuid, $2::uuid, $3::text)', [w.companyId, randomUUID(), 'draft'],
    ))).rejects.toMatchObject({ code: 'PT409', message: 'JOURNAL_ENTRY_STATUS_CHANGED' })
  })

  it.each(['draft', null])('preserves draft deletion with expected status %s', async expected => {
    const w = await world()
    await withUserContext(w.userId, async client => {
      const { rows } = await client.query('SELECT public.delete_last_voucher_if_status($1::uuid, $2::uuid, $3::text) AS result', [w.companyId, w.entryId, expected])
      expect(rows[0].result).toMatchObject({ deleted: true, was_draft: true })
      expect((await client.query('SELECT id FROM public.journal_entries WHERE id=$1', [w.entryId])).rowCount).toBe(0)
    })
  })

  it('does not let another user delete the voucher through the overload', async () => {
    const w = await world()
    const stranger = await insertAuthUser()
    await expect(withUserContext(stranger, client => client.query('SELECT public.delete_last_voucher_if_status($1::uuid, $2::uuid, $3::text)', [w.companyId, w.entryId, 'draft']))).rejects.toThrow()
    expect((await getPool().query('SELECT id FROM public.journal_entries WHERE id=$1', [w.entryId])).rowCount).toBe(1)
  })
})
