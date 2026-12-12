import test from 'node:test'
import assert from 'node:assert/strict'
import { allowedAvanzaUrl, readOnlyAvanzaLink, filterAvanzaCsv, accountNamesFor, fullHistoryUrl, describeExportUrl, periodCandidates, postPeriodCandidates, jsonKeys, bodyKeys } from './avanza.mjs'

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

test('rows are matched by the depå name Avanza shows, not other accounts', () => {
  const overview = { categories: [{ accounts: [
    { id: '111', number: '9999999', name: { defaultName: 'Privat KF', userDefinedName: 'Privat KF' } },
    { id: '222', number: '3100456', name: { defaultName: 'Kapitalförsäkring', userDefinedName: 'Exempel Depå' } },
  ] }] }
  const names = accountNamesFor(overview, '3100456')
  assert.deepEqual(names.sort(), ['exempel depå', 'kapitalförsäkring'])
  const csv = [header,
    '2026-11-30;Exempel Depå;Utlåningsränta;-;-;-;-0,85;-;SEK;-;-',
    '2026-11-30;Privat KF;Utlåningsränta;-;-;-;-12,20;-;SEK;-;-'].join('\n')
  const out = filterAvanzaCsv(Buffer.from(csv), '3100456', names).toString()
  assert.ok(out.includes('Exempel Depå (3100456)'))
  assert.ok(!out.includes('Privat'))
})

test('without known names only the account number matches', () => {
  const csv = [header, '2026-11-30;Exempel Depå;Utlåningsränta;-;-;-;-0,85;-;SEK;-;-'].join('\n')
  assert.throws(() => filterAvanzaCsv(Buffer.from(csv), '3100456', []), { code: 'COMPANY_MISMATCH' })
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
  const d = describeExportUrl('https://www.avanza.se/_api/transactions/export/3100456?from=2025-12-01&token=secret')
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

test('an incremental fetch keeps rows from its start date on; nothing new is counted as zero', async () => {
  const { rowsFrom, dataRows } = await import('./avanza.mjs')
  const csv = Buffer.from(`${header}\n2026-11-30;3100456;Utlåningsränta;-;-;-;-0,85;-;SEK;-;-\n2026-10-30;3100456;Utlåningsränta;-;-;-;-1,7;-;SEK;-;-\n`)
  assert.equal(dataRows(rowsFrom(csv, '2026-11-29')), 1)
  assert.equal(dataRows(rowsFrom(csv, '2026-12-01')), 0)
  assert.equal(dataRows(csv), 2)
})

test('an account number of four or five digits (a kapitalförsäkring) is accepted, shorter is refused', () => {
  const csv = Buffer.from(`${header}\n2026-11-30;12345;Utlåningsränta;-;-;-;-0,85;-;SEK;-;-\n2026-11-30;3100456;Insättning;-;-;-;100;-;SEK;-;-\n`)
  assert.equal(filterAvanzaCsv(csv, '12345').toString('utf8').trim().split('\n').length, 2)
  assert.throws(() => filterAvanzaCsv(csv, '123'), { code: 'ACCOUNT_NUMBER_REQUIRED' })
})
