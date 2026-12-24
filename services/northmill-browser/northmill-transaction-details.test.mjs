import test from 'node:test'
import assert from 'node:assert/strict'
import { swedishDate, listedTransactions, readTransactions, completedPayments, readCompleted, readReceipt, readFacts, detailFacts, MAX_FACTS, TRANSACTION_LIST, TRANSACTION_PDF, RESERVATIONS, screenAmount, reservationRows, readReservations, MAX_RESERVATIONS } from './northmill-transaction-details.mjs'
import { NativePaymentPage, MAX_RECEIPTS } from './northmill-payment-session.mjs'

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const item = (n, { title = 'Alfa', date = '11 dec. 2026', amount = -700, type = 'OtherClientTransfer' } = {}) => ({
  type: 'Item', key: id(n),
  props: { leading: { title, description: date }, trailing: { title: '− 700,00 kr', description: '1 000,00 kr' },
    onPress: { type: 'action', value: 'onPressTransactionItem', params: { transactionId: id(n), transactionType: type, amount } } },
})
const list = (items, more = false) => ({ data: { screen: { items, metadata: { fullWidth: false, hasMoreItems: more }, actions: null } } })

test('the list date line is read as an ISO date', () => {
  assert.equal(swedishDate('11 dec. 2026'), '2026-12-11')
  assert.equal(swedishDate('03 maj 2026'), '2026-05-03')
  assert.equal(swedishDate('1 sept. 2026'), '2026-09-01')
  assert.equal(swedishDate('Igår'), null)
  assert.equal(swedishDate('40 dec. 2026'), null)
})

test('a list answer gives each row its id, type, text, date and signed amount', () => {
  const page = listedTransactions(list([item(1), item(2, { title: 'Beta', amount: 1500, type: 'Payment', date: '10 dec. 2026' }), { type: 'Header' }]))
  assert.deepEqual(page, { more: false, rows: [
    { transactionId: id(1), type: 'OtherClientTransfer', title: 'Alfa', date: '2026-12-11', amount: -700 },
    { transactionId: id(2), type: 'Payment', title: 'Beta', date: '2026-12-10', amount: 1500 },
  ] })
  assert.equal(listedTransactions({ data: { screen: { items: 'not json' } } }), null)
})

test('the list is read page by page from 1 until the bank says there is no more', async () => {
  const calls = []
  const execute = async (op, _q, vars) => { calls.push([op, vars.pageNumber, vars.productType]); return vars.pageNumber === 1 ? list([item(1)], true) : list([item(2)]) }
  const rows = await readTransactions(execute, 'acc', { from: '2026-10-01', to: '2026-12-11' })
  assert.deepEqual(rows.map(r => r.transactionId), [id(1), id(2)])
  assert.deepEqual(calls, [[TRANSACTION_LIST, 1, 'transactional'], [TRANSACTION_LIST, 2, 'transactional']])
  assert.equal(await readTransactions(async () => ({ errors: [{ message: 'x' }] }), 'acc', { from: 'a', to: 'b' }), null)
})

test('executed payments name where the money went', async () => {
  const answer = { data: { data: { hasNextPage: false, transactionRequests: [
    { transactionRequestId: id(9), executionDate: '2026-12-11', amount: { amount: 700, currencyCode: 'SEK' }, message: 'Alfa', transferMethod: 'SwedishBankAccount',
      recipientDetails: { name: 'Exempel Person', accountNumber: '1234-5678901', accountNumberType: 'SwedishAccountNumber' } },
    { transactionRequestId: id(8), executionDate: '2026-09-01', amount: { amount: 5, currencyCode: 'SEK' }, message: 'old', recipientDetails: null },
  ] } } }
  assert.deepEqual(completedPayments(answer).rows[0], { executionDate: '2026-12-11', amount: 700, message: 'Alfa', transferMethod: 'SwedishBankAccount',
    recipientName: 'Exempel Person', recipientAccount: '1234-5678901', recipientAccountType: 'SwedishAccountNumber' })
  const statuses = []
  const rows = await readCompleted(async (_op, _q, vars) => { statuses.push(vars.status); return answer }, 'acc', { from: '2026-10-01' })
  assert.deepEqual(rows.map(r => r.message), ['Alfa'])
  assert.deepEqual(statuses, ['Completed'])
})

test('a receipt is kept only when the bank answers with a PDF', async () => {
  const pdf = Buffer.from('%PDF-1.4\nexample')
  assert.deepEqual(await readReceipt(async op => (assert.equal(op, TRANSACTION_PDF), { data: { data: { statementPdf: pdf.toString('base64') } } }), 'acc', id(1)), pdf)
  assert.equal(await readReceipt(async () => ({ data: { data: { statementPdf: Buffer.from('<html>').toString('base64') } } }), 'acc', id(1)), null)
  assert.equal(await readReceipt(async () => ({ errors: [{ message: 'no' }] }), 'acc', id(1)), null)
})

test('receipts are read only for transactions this sync listed, at most MAX_RECEIPTS', async () => {
  const page = Object.create(NativePaymentPage.prototype)
  const asked = []
  page.execute = async (_op, _q, vars) => { asked.push(vars); return { data: { data: { statementPdf: Buffer.from('%PDF-1.4').toString('base64') } } } }
  page.details = { from: 'a', to: 'b', accounts: [{ cashAccountId: id(100), accountId: 'bank-acc', transactions: [{ transactionId: id(1) }], completed: [] }] }
  const answer = await page.receipts({ transactions: [{ cashAccountId: id(100), transactionId: id(1) }] })
  assert.equal(answer.receipts.length, 1)
  assert.deepEqual(asked, [{ accountId: 'bank-acc', transactionId: id(1) }])
  await assert.rejects(page.receipts({ transactions: [{ cashAccountId: id(100), transactionId: id(2) }] }), { code: 'INVALID_RECEIPTS_REQUEST' })
  await assert.rejects(page.receipts({ transactions: Array.from({ length: MAX_RECEIPTS + 1 }, () => ({ cashAccountId: id(100), transactionId: id(1) })) }), { code: 'INVALID_RECEIPTS_REQUEST' })
  // The app never sees the bank's own account ids.
  assert.equal(JSON.stringify(page.detailsReport()).includes('bank-acc'), false)
})

test('the detail view\'s lines are read as label and text, in order, and nothing else', async () => {
  const item = (label, value) => ({ type: 'View', props: { children: [{ type: 'Divider' }, { type: 'ListDetailsSummaryItem', props: { label, text: value } }] } })
  const content = { type: 'View', props: { children: [{ type: 'Text', props: { text: '-100,00 kr' } }, [item('Bankgironummer', '999-0003'), item('Transaktionsdatum', '15 dec. 2026'), item('Tom', '')], { type: 'DownloadTransactionDetailsItem' }] } }
  const expected = [{ label: 'Bankgironummer', text: '999-0003' }, { label: 'Transaktionsdatum', text: '15 dec. 2026' }]
  assert.deepEqual(detailFacts({ data: { screen: { content } } }), expected)
  assert.deepEqual(detailFacts({ data: { screen: { content: JSON.stringify(content) } } }), expected)
  assert.equal(detailFacts({ data: { screen: { content: 'not json' } } }), null)
  const asked = []
  const facts = await readFacts(async (operation, _query, variables) => { asked.push([operation, variables.productType]); return { data: { screen: { content } } } }, 'native', 'tid', { savings: true })
  assert.deepEqual(facts, expected)
  assert.deepEqual(asked, [['b2b_shared_transactionDetailsModalContent', 'savings']])
  assert.equal(await readFacts(async () => ({ errors: [{ message: 'x' }] }), 'native', 'tid'), null)
  const many = { type: 'View', props: { children: Array.from({ length: MAX_FACTS + 5 }, (_, i) => item(`L${i}`, 'v')) } }
  assert.equal(detailFacts({ data: { screen: { content: many } } }).length, MAX_FACTS)
})

test('a screen amount reads the portal\'s minus and grouping spaces', () => {
  assert.equal(screenAmount('\u2212 8\u00a0400,00 kr'), -8400)
  assert.equal(screenAmount('- 190,00 kr'), -190)
  assert.equal(screenAmount('60 000,00 kr'), 60000)
  assert.equal(screenAmount('12,5 kr'), 12.5)
  assert.equal(screenAmount('Pågående'), null)
  assert.equal(screenAmount('8 400'), null)
})

test('the Reservationer screen is read as text, date, amount and status per row', async () => {
  const row = (title, date, amount, status = 'Pågående') => ({ type: 'Item', props: { IconComponent: { type: 'icon', value: 'PendingIcon' },
    leading: { title, description: date }, trailing: { title: amount, description: status } } })
  const content = { type: 'View', props: { children: [{ type: 'MainContent', props: { children: [row('Elva siffror 1', '22 dec. 2026', '\u2212 190,00 kr'), row('Lön', '23 dec. 2026', '\u2212 8 400,00 kr')] } },
    { type: 'Item', props: { leading: { title: 'Tidszon: Svensk tid' } } }] } }
  const expected = [
    { title: 'Elva siffror 1', date: '2026-12-22', amount: -190, status: 'Pågående' },
    { title: 'Lön', date: '2026-12-23', amount: -8400, status: 'Pågående' },
  ]
  assert.deepEqual(reservationRows({ data: { screen: { content } } }), expected)
  assert.deepEqual(reservationRows({ data: { screen: { content: JSON.stringify(content) } } }), expected)
  // An amount the row carries as a number wins over its text.
  assert.equal(reservationRows({ data: { screen: { content: [{ type: 'Item', props: { leading: { title: 'X', description: '01 dec. 2026' }, trailing: { title: 'whatever' }, onPress: { params: { amount: -5 } } } }] } } })[0].amount, -5)
  assert.deepEqual(reservationRows({ data: { screen: { content: { type: 'View' } } } }), [])
  assert.equal(reservationRows({ data: { screen: { content: 'not json' } } }), null)
  assert.equal(reservationRows({ data: {} }), null)
  const many = Array.from({ length: MAX_RESERVATIONS + 5 }, (_, i) => row(`r${i}`, '01 dec. 2026', '\u2212 1,00 kr'))
  assert.equal(reservationRows({ data: { screen: { content: many } } }).length, MAX_RESERVATIONS)

  const asked = []
  const rows = await readReservations(async (op, query, vars) => { asked.push({ op, query, vars }); return { data: { screen: { content } } } }, 'acc', { from: '2026-09-24', to: '2026-12-23' })
  assert.equal(rows.length, 2)
  assert.equal(asked[0].op, RESERVATIONS)
  assert.match(asked[0].query, /^\s*query b2b_shared_transactionalAndCreditAccountsReservations\(/)
  assert.deepEqual(asked[0].vars, { accountId: 'acc', dateFrom: '2026-09-24', dateTo: '2026-12-23' })
  assert.equal(await readReservations(async () => ({ errors: [{ message: 'x' }] }), 'acc', { from: 'a', to: 'b' }), null)
})

test('the details report carries an account\'s reservations, and none when they were not read', () => {
  const page = Object.create(NativePaymentPage.prototype)
  page.details = { from: 'a', to: 'b', accounts: [
    { cashAccountId: id(100), accountId: 'bank-acc', iban: null, transactions: [], completed: [], reservations: [{ title: 'Lön', date: '2026-12-23', amount: -8400, status: 'Pågående' }] },
    { cashAccountId: id(101), accountId: 'bank-acc-2', iban: null, transactions: [], completed: [] },
  ] }
  const report = page.detailsReport()
  assert.deepEqual(report.accounts[0].reservations, [{ title: 'Lön', date: '2026-12-23', amount: -8400, status: 'Pågående' }])
  assert.equal('reservations' in report.accounts[1], false)
  assert.equal(JSON.stringify(report).includes('bank-acc'), false)
})
