import { stat } from 'node:fs/promises'
import { NorthmillAdapter, connector as statements } from './northmill.mjs'
import { Refusal, allowedBankUrl } from './policy.mjs'
import { paymentIntent, PaymentClaims, northmillGraphqlUrl, PAYMENT_QUERIES } from './northmill-payments.mjs'
import { NativeSavingsJob, savingsWithdrawalBinding } from './northmill-savings-job.mjs'
import { NATIVE_PAYMENT_READS } from './northmill-native-documents.mjs'
import { PaymentJournal } from './northmill-payment-journal.mjs'
import { NativePaymentJob } from './northmill-payment-job.mjs'
const BANK_API = 'https://bff-api.web.prod.northmill.tech/**'
// Nothing is under way at the bank: the login can serve another payment.
const SETTLED = ['prepared', 'draft_created', 'accepted', 'cancelled', 'signature_failed', 'needs_review']
const ACCOUNTS = 'B2b_businessAccount_getMyAccountsForInternalTransfer'
const refuse = code => { throw new Refusal(code, 409) }
const number = value => String(value ?? '').replace(/[\s-]/g, '')
const nativeIdentity = (row, expected, savings, clearing = null) => savings ? number(row.ocrNumber) === expected :
  number(row.accountNumber) === expected || Boolean(clearing && number(row.accountNumber) === `${clearing}${expected}`)

export class NorthmillPaymentAdapter {
  constructor(chromium) { this.bank = new NorthmillAdapter(chromium) }
  async open(org, options) {
    if (org !== options.intent.organizationNumber) refuse('COMPANY_MISMATCH')
    const root = process.env.NORTHMILL_PAYMENT_CLAIMS_DIR
    const info = root ? await stat(root).catch(() => null) : null
    if (!info?.isDirectory() || (info.mode & 0o077) !== 0) refuse('PAYMENT_STORAGE_REQUIRED')
    const bank = await this.bank.open(org, { accountNumber: options.accountNumber, accountType: options.accountType })
    return new NativePaymentPage(bank, options, root)
  }
}

/** Authentication stays within this browser; the app receives only bank IDs and BankID challenges. */
export class NativePaymentPage {
  constructor(bank, options, root) {
    this.bank = bank; this.page = bank.page; this.options = options; this.root = root; this.headers = null; this.job = null; this.handedOver = false
    // Capture only the bank's own authenticated read headers in memory. Never log or persist these.
    this.page.on('request', request => {
      let body
      try { body = request.postDataJSON() } catch { return }
      if (request.method() !== 'POST' || !northmillGraphqlUrl(request.url(), body?.operationName) ||
          typeof body?.query !== 'string' || !/^\s*query\b/.test(body.query)) return
      const headers = request.headers()
      if (/^Bearer [^\s]+$/.test(headers.authorization ?? '')) this.headers = {
        authorization: headers.authorization, region: 'SE', locale: headers.locale || 'sv-SE', 'Client-App': 'WebApp',
      }
    })
  }
  async execute(operationName, query, variables) {
    if (!this.headers) refuse('BANK_AUTHENTICATION_REQUIRED')
    const response = await this.page.context().request.post(`https://bff-api.web.prod.northmill.tech/graphql?opname=${operationName}`, {
      headers: { ...this.headers, 'content-type': 'application/json' }, data: { operationName, query, variables },
      maxRetries: 0, maxRedirects: 0, timeout: 20000,
    })
    try {
      if (!response.ok()) refuse('PAYMENT_BANK_RESPONSE_UNKNOWN')
      return await response.json()
    } finally { await response.dispose() }
  }
  /** Take another payment of the same company in this login. False while one is being sent or signed. */
  handOver(options) {
    const { companyId, organizationNumber } = this.options.intent
    if (options.intent?.companyId !== companyId || options.intent.organizationNumber !== organizationNumber) return false
    if (this.job && !SETTLED.includes(this.job.public().state)) return false
    this.handedOver ||= Boolean(this.job)
    this.options = options; this.job = null
    this.bank.retarget(options)
    return true
  }
  async status() {
    if (this.job && this.job.gate.transactionId && ['create_unknown', 'sign_unknown', 'needs_review'].includes(this.job.gate.state)) await this.job.readState()
    if (this.job) return { state: 'accounts', actions: [], canExport: false, paymentReady: true, payment: this.job.public() }
    return { ...await this.bank.status(), canExport: false }
  }
  screen() { return this.bank.screen() }
  sameDevice() { return this.bank.sameDevice() }
  close() { this.headers = null; return this.bank.close() }
  action(input) {
    if (this.job || input?.type !== 'navigate') refuse('INVALID_ACTION')
    return this.bank.action(input)
  }
  async autoInspect() {
    if (this.handedOver) {
      // Let the export run as in a fresh login; the read-only rule is set again below.
      await this.page.unroute(BANK_API)
      await this.bank.toStart()
    }
    const file = await this.bank.autoExport()
    if (!file) refuse(this.handedOver ? 'BANK_AUTHENTICATION_REQUIRED' : 'BANK_LAYOUT_CHANGED')
    const source = new URL(this.page.url()), accountId = source.searchParams.get('accountId')
    if (!allowedBankUrl(source.href) || !accountId) refuse('ACCOUNT_MISMATCH')
    // Native page requests remain read-only. Only the job's fixed, validated transport can write.
    await this.page.route(BANK_API, async route => {
      const req = route.request(); let query = ''
      try { query = req.postDataJSON()?.query ?? '' } catch { /* Invalid requests stay refused. */ }
      if (req.method() === 'OPTIONS' || /^\s*query\b/.test(query) && !/\bmutation\b/.test(query)) return route.fallback()
      return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ errors: [{ message: 'PAYMENT_UI_READ_ONLY' }] }) })
    })
    if (this.options.accountType === 'savings') {
      const operation = 'B2b_savingsFeature_withdrawScreenData'
      const observed = this.page.waitForResponse(response => {
        try {
          const body = response.request().postDataJSON()
          return northmillGraphqlUrl(response.url(), body?.operationName) && body.operationName === operation && body.variables?.accountId === accountId
        } catch { return false }
      }, { timeout: 25000 })
      const url = new URL('/se/foretag/app/portal/savings/withdraw', source.origin)
      url.searchParams.set('accountId', accountId)
      const [response] = await Promise.all([observed, this.page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 25000 })])
      const answer = await response.json()
      if (answer?.errors?.length) refuse('SAVINGS_WITHDRAWAL_UNSUPPORTED')
      const verified = savingsWithdrawalBinding({ ...this.options.intent, accountId }, this.options.destination, answer?.data?.data)
      this.job = new NativeSavingsJob(verified.intent, verified.account, new PaymentClaims(this.root), new PaymentJournal(this.root), this.execute.bind(this))
      await this.job.restore()
      return
    }
    const answer = await this.execute(ACCOUNTS, NATIVE_PAYMENT_READS[ACCOUNTS], {})
    if (answer?.errors?.length || !Array.isArray(answer?.data?.data)) refuse('BANK_LAYOUT_CHANGED')
    const accounts = answer.data.data
    const sources = accounts.filter(row => row.accountId === accountId && nativeIdentity(row, this.options.accountNumber, this.options.accountType === 'savings', this.options.sourceClearing))
    if (sources.length !== 1 || sources[0].balance?.currencyCode !== 'SEK' || sources[0].accountStatus === 'Closed') refuse('ACCOUNT_MISMATCH')
    let defaultAccountId = null
    const observed = this.page.waitForResponse(response => {
      try {
        const body = response.request().postDataJSON()
        return northmillGraphqlUrl(response.url(), body?.operationName) && body.operationName === 'B2b_businessAccount_paymentAndTransferScreenData' && body.variables?.accountId === accountId
      } catch { return false }
    }, { timeout: 25000 })
    const destinationUrl = new URL('/se/foretag/app/portal/transactional/account/pay-and-transfer', source.origin)
    destinationUrl.searchParams.set('accountId', accountId)
    // Observe the native app's own company/default-account context instead of guessing it.
    const [screenResponse] = await Promise.all([observed, this.page.goto(destinationUrl.href, { waitUntil: 'domcontentloaded', timeout: 25000 })])
    const screenData = await screenResponse.json()
    const variables = screenResponse.request().postDataJSON().variables
    if (screenData?.errors?.length || screenData?.data?.data?.accountDetails?.accountId !== accountId ||
        !accounts.some(row => row.accountId === variables.defaultAccountId)) refuse('ACCOUNT_MISMATCH')
    defaultAccountId = variables.defaultAccountId
    const intent = { ...this.options.intent, accountId }
    let recipientName = null
    if (intent.payee.type === 'internal_account') {
      const destination = this.options.destination
      const matches = accounts.filter(row => row.accountId !== accountId && nativeIdentity(row, destination.number, destination.savings, destination.clearing))
      if (matches.length !== 1 || matches[0].balance?.currencyCode !== 'SEK' || !matches[0].accountName || matches[0].accountStatus === 'Closed') refuse('TRANSFER_BANK_ACCOUNT_NOT_FOUND')
      intent.payee = { ...intent.payee, accountId: matches[0].accountId, name: matches[0].accountName }
    } else if (['bankgiro', 'plusgiro'].includes(intent.payee.type)) {
      const operation = 'bankAccounts_validateNumber'
      const lookup = await this.execute(operation, PAYMENT_QUERIES[operation], {
        accountNumber: intent.payee.number, accountNumberType: intent.payee.type === 'bankgiro' ? 'BankGiroNumber' : 'PlusGiroNumber',
        ocrNumber: intent.reference.type === 'ocr' ? intent.reference.value : null,
      })
      const payee = lookup?.data?.data
      if (lookup?.errors?.length || payee?.isValid !== true || !payee.name ||
          number(payee.validatedNumber || payee.accountNumber) !== intent.payee.number ||
          payee.isOcrValidationRequired && (intent.reference.type !== 'ocr' || payee.isOcrValid !== true)) refuse('PAYMENT_RECIPIENT_UNVERIFIED')
      recipientName = payee.name
    }
    this.job = new NativePaymentJob(paymentIntent(intent), new PaymentClaims(this.root), new PaymentJournal(this.root),
      this.execute.bind(this), recipientName, defaultAccountId)
    await this.job.restore()
    if (this.job.gate.transactionId) await this.job.readState()
  }
  async payment(body) {
    if (!this.job) refuse('PAYMENT_NOT_READY')
    if (!body || body.orderId !== this.job.intent.orderId) refuse('PAYMENT_APPROVAL_MISMATCH')
    if (body.operation === 'create' && Object.keys(body).sort().join(',') === 'digest,operation,orderId') return this.job.create(body.digest)
    if (body.operation === 'sign' && Object.keys(body).sort().join(',') === 'method,operation,orderId') return this.job.sign(body.method)
    if (Object.keys(body).sort().join(',') !== 'operation,orderId') refuse('INVALID_PAYMENT_OPERATION')
    if (body.operation === 'poll') return this.job.poll()
    if (body.operation === 'state') return this.job.readState()
    if (body.operation === 'cancel') return this.job.cancel()
    refuse('INVALID_PAYMENT_OPERATION')
  }
}

export const connector = {
  id: 'northmill-payment', Adapter: NorthmillPaymentAdapter, fileType: 'csv',
  parseOptions(body) {
    if (!body || Object.keys(body).some(k => !['intent', 'accountNumber', 'accountType', 'destination', 'sourceClearing'].includes(k))) refuse('INVALID_PAYMENT_INTENT')
    const intent = paymentIntent(body.intent)
    const opts = statements.parseOptions({ accountNumber: body.accountNumber, ...(body.accountType ? { accountType: body.accountType } : {}) })
    if (intent.accountId !== 'unbound' || !opts.accountNumber) refuse('INVALID_PAYMENT_INTENT')
    const destination = body.destination ?? null
    if (body.sourceClearing != null && (typeof body.sourceClearing !== 'string' || !/^\d{4,5}$/.test(body.sourceClearing))) refuse('INVALID_PAYMENT_INTENT')
    if (destination && (Object.keys(destination).some(k => !['number', 'savings', 'clearing'].includes(k)) ||
        destination.clearing != null && (typeof destination.clearing !== 'string' || !/^\d{4,5}$/.test(destination.clearing)))) refuse('INVALID_PAYMENT_INTENT')
    if (intent.payee.type === 'internal_account' && (!destination || typeof destination.number !== 'string' || !/^\d{4,25}$/.test(destination.number) || typeof destination.savings !== 'boolean')) refuse('TRANSFER_MAPPING_REQUIRED')
    return { ...opts, sourceClearing: body.sourceClearing, intent, destination, paymentOrderId: intent.orderId }
  },
}
