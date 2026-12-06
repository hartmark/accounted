import test from 'node:test'
import assert from 'node:assert/strict'
import { allowedAvanzaUrl, readOnlyAvanzaLink, filterAvanzaCsv, sameDeviceLaunchUrl, accountNamesFor, fullHistoryUrl, describeExportUrl, periodCandidates, postPeriodCandidates, jsonKeys, bodyKeys } from './avanza.mjs'
import { Sessions } from './sessions.mjs'

const header = 'Datum;Konto;Typ av transaktion;Värdepapper/beskrivning;Antal;Kurs;Belopp;Courtage;Valuta;ISIN;Resultat'

test('only avanza.se https origins are allowed', () => {
  assert.equal(allowedAvanzaUrl('https://www.avanza.se/min-ekonomi/transaktioner.html'), true)
  assert.equal(allowedAvanzaUrl('http://www.avanza.se/'), false)
  assert.equal(allowedAvanzaUrl('https://avanza.se.evil.example/'), false)
  assert.equal(allowedAvanzaUrl('https://user:pw@www.avanza.se/'), false)
})

test('read-only links cover overview and transactions only', () => {
  assert.equal(readOnlyAvanzaLink('https://www.avanza.se/min-ekonomi/transaktioner.html'), true)
  assert.equal(readOnlyAvanzaLink('https://www.avanza.se/min-ekonomi/oversikt.html'), true)
  assert.equal(readOnlyAvanzaLink('https://www.avanza.se/handla/order.html'), false)
  assert.equal(readOnlyAvanzaLink('https://www.avanza.se/min-ekonomi/overforingar.html'), false)
})

test('CSV keeps only the company account and drops private accounts', () => {
  const csv = [header,
    '2026-11-20;1234567;Insättning;Insättning;-;-;10000;-;SEK;-;-',
    '2026-11-21;9999999;Köp;Privat aktie;10;100;-1000;1;SEK;SE0000000001;-',
    '2026-11-22;1234567;Utdelning;Bolaget AB;5;2;10;-;SEK;SE0000000002;-'].join('\n')
  const out = filterAvanzaCsv(Buffer.from(csv), '1234567').toString()
  assert.equal(out.split('\n').filter(Boolean).length, 3)
  assert.ok(!out.includes('9999999'))
  assert.ok(!out.includes('Privat aktie'))
})

test('CSV with only other accounts is refused, not returned', () => {
  const csv = [header, '2026-11-21;9999999;Köp;Privat;1;1;-1;0;SEK;-;-'].join('\n')
  assert.throws(() => filterAvanzaCsv(Buffer.from(csv), '1234567'), { code: 'COMPANY_MISMATCH' })
})

test('non-Avanza files and missing account numbers are refused', () => {
  assert.throws(() => filterAvanzaCsv(Buffer.from('Kontonummer,1\n'), '1234567'), { code: 'INVALID_BANK_FILE' })
  assert.throws(() => filterAvanzaCsv(Buffer.from(header + '\n'), ''), { code: 'ACCOUNT_NUMBER_REQUIRED' })
})

test('sessions route to the requested bank and keep one bank per owner', async () => {
  const opened = []
  const fake = name => ({ open: async (org, options) => { opened.push([name, org, options]); return { close: async () => {} } } })
  const sessions = new Sessions({ northmill: fake('northmill'), avanza: fake('avanza') })
  const owner = '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000002'
  const row = await sessions.create(owner, '5591638076', 'avanza', { accountNumber: '1234567' })
  assert.equal(row.bank, 'avanza')
  await sessions.rows.get(row.id).opening
  assert.deepEqual(opened, [['avanza', '5591638076', { accountNumber: '1234567' }]])
  await assert.rejects(sessions.create(owner, '5591638076', 'northmill'), { code: 'SESSION_ACTIVE' })
  await assert.rejects(sessions.create(owner, '5591638076', 'toString'), { code: 'UNKNOWN_BANK' })
  await sessions.close()
})

test('same-device launch URL is rebuilt from the token alone', () => {
  const token = '0b8b1c3e-1111-4222-8333-944455556666'
  assert.equal(sameDeviceLaunchUrl(`bankid:///?autostarttoken=${token}&redirect=null`), `bankid:///?autostarttoken=${token}&redirect=null`)
  assert.equal(sameDeviceLaunchUrl(`bankid:///?autostarttoken=${token.toUpperCase()}&redirect=https://evil.test`), `bankid:///?autostarttoken=${token}&redirect=null`)
  assert.equal(sameDeviceLaunchUrl('bankid:///?autostarttoken=not-a-token'), null)
  assert.equal(sameDeviceLaunchUrl('https://www.avanza.se/'), null)
  assert.equal(sameDeviceLaunchUrl(`javascript:alert(1)//bankid:///?autostarttoken=${token}`), null)
})

test('rows are matched by the depå name Avanza shows, not other accounts', () => {
  const overview = { categories: [{ accounts: [
    { id: '111', number: '9999999', name: { defaultName: 'Elin KF', userDefinedName: 'Elin KF' } },
    { id: '222', number: '4544920', name: { defaultName: 'Kapitalförsäkring', userDefinedName: 'Hartmark Depå' } },
  ] }] }
  const names = accountNamesFor(overview, '4544920')
  assert.deepEqual(names.sort(), ['hartmark depå', 'kapitalförsäkring'])
  const csv = [header,
    '2026-11-30;Hartmark Depå;Utlåningsränta;-;-;-;-0,85;-;SEK;-;-',
    '2026-11-30;Elin KF;Utlåningsränta;-;-;-;-12,20;-;SEK;-;-'].join('\n')
  const out = filterAvanzaCsv(Buffer.from(csv), '4544920', names).toString()
  assert.ok(out.includes('Hartmark Depå (4544920)'))
  assert.ok(!out.includes('Elin'))
})

test('without known names only the account number matches', () => {
  const csv = [header, '2026-11-30;Hartmark Depå;Utlåningsränta;-;-;-;-0,85;-;SEK;-;-'].join('\n')
  assert.throws(() => filterAvanzaCsv(Buffer.from(csv), '4544920', []), { code: 'COMPANY_MISMATCH' })
})

test('full history moves only the start date of a dated avanza.se export', () => {
  const plan = fullHistoryUrl('https://www.avanza.se/_api/transactions/export/transactions?from=2025-12-01&to=2026-12-01&includeInstrumentsWithNoOrderbook=false')
  const url = new URL(plan.url)
  assert.equal(url.searchParams.get('from'), '2000-01-01')
  assert.equal(url.searchParams.get('to'), '2026-12-01')
  assert.equal(url.searchParams.get('includeInstrumentsWithNoOrderbook'), 'false')
  assert.equal(fullHistoryUrl('blob:https://www.avanza.se/3f1c'), null)
  assert.equal(fullHistoryUrl('https://evil.test/export?from=2025-01-01'), null)
  assert.equal(fullHistoryUrl('https://www.avanza.se/_api/export?account=1'), null)
})

test('incremental fetch moves the start date to the given day', () => {
  const plan = fullHistoryUrl('https://www.avanza.se/_api/x?from=2025-12-01&to=2026-12-01', '2026-11-29')
  assert.equal(new URL(plan.url).searchParams.get('from'), '2026-11-29')
})

test('export log names host, path and parameter keys only', () => {
  const d = describeExportUrl('https://www.avanza.se/_api/transactions/export/4544920?from=2025-12-01&token=secret')
  assert.deepEqual(d, { kind: 'https', host: 'www.avanza.se', path: '/_api/transactions/export/<n>', params: ['from', 'token'] })
  assert.ok(!JSON.stringify(d).includes('secret'))
  assert.deepEqual(describeExportUrl('blob:https://www.avanza.se/x'), { kind: 'blob' })
})

test('a bare export gets the period spellings tried, only on avanza.se', () => {
  const list = periodCandidates('https://www.avanza.se/_api/transactions/export/csv', '2000-01-01', '2026-12-01')
  assert.deepEqual(list.map(c => c.params), [['from', 'to'], ['fromDate', 'toDate'], ['startDate', 'endDate']])
  assert.equal(new URL(list[0].url).searchParams.get('from'), '2000-01-01')
  assert.equal(new URL(list[0].url).pathname, '/_api/transactions/export/csv')
  assert.deepEqual(periodCandidates('https://evil.test/_api/transactions/export/csv', '2000-01-01', '2026-12-01'), [])
})

test('a POST export gets its period moved and keeps its other filters', () => {
  const req = { url: 'https://www.avanza.se/_api/transactions/export/csv', method: 'POST',
    body: JSON.stringify({ filter: { fromDate: '2025-12-01', toDate: '2026-12-01', accountIds: ['a1'] } }) }
  const [c] = postPeriodCandidates(req, '2000-01-01', '2026-12-02')
  assert.deepEqual(c.body, { filter: { fromDate: '2000-01-01', toDate: '2026-12-02', accountIds: ['a1'] } })
  assert.deepEqual(c.params.sort(), ['fromDate', 'toDate'])
  assert.deepEqual(jsonKeys(req.body), ['filter', 'filter.fromDate', 'filter.toDate', 'filter.accountIds'])
  assert.deepEqual(postPeriodCandidates({ ...req, url: 'https://evil.test/x' }, '2000-01-01', '2026-12-02'), [])
})

test('a form POST export gets its period moved and logs only field names', () => {
  const req = { url: 'https://www.avanza.se/_api/transactions/export/csv', method: 'POST', contentType: 'application/x-www-form-urlencoded',
    body: 'from=2025-12-01&to=2026-12-01&accounts=a1' }
  const [c] = postPeriodCandidates(req, '2000-01-01', '2026-12-02')
  assert.equal(c.form, true)
  assert.equal(new URLSearchParams(c.body).get('from'), '2000-01-01')
  assert.equal(new URLSearchParams(c.body).get('to'), '2026-12-02')
  assert.equal(new URLSearchParams(c.body).get('accounts'), 'a1')
  assert.deepEqual(bodyKeys(req.body, req.contentType), ['from', 'to', 'accounts'])
})
