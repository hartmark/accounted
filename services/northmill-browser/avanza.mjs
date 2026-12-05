import { createHash } from 'node:crypto'
import { Refusal, MAX_DOWNLOAD } from './policy.mjs'

export const AVANZA_LOGIN_URL = 'https://www.avanza.se/logga-in.html'
export const TRANSACTIONS_URL = 'https://www.avanza.se/min-ekonomi/transaktioner.html'
const QR_SELECTOR = 'img.qr-code-image, img[aria-label="BankID QR-kod"]'
// Read-only navigation labels. Anything that trades, transfers or changes settings is never exposed.
const READ_LABEL = /^(?:Min ekonomi|Översikt|Konton|Mina konton|Transaktioner|Visa transaktioner|Visa alla transaktioner|Företag|Byt till företag|Välj konto|Alla konton|Hämta fler)$/i
// Period filter on the transaction list (read-only): the date-range button and its presets.
const PERIOD_LABEL = /^(?:\d{1,2} [a-zåäö]{3,4}\.? \d{4} [–-] \d{1,2} [a-zåäö]{3,4}\.? \d{4}|Från start|Sedan start|Max|Alla datum|Hela perioden|I år|Förra året|Senaste året|Senaste 3 åren|Senaste 5 åren|Senaste 10 åren|Visa|Använd|Tillämpa)$/i
const WRITE_WORDS = /köp|sälj|överför|insättning|uttag|order|flytta|avsluta|ändra|inställningar|logga ut|teckna|öppna konto/i

export function allowedAvanzaUrl(raw) {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.username && !url.password &&
      (url.hostname === 'avanza.se' || url.hostname === 'www.avanza.se') && (!url.port || url.port === '443')
  } catch { return false }
}

/** Read-only areas of the logged-in site: account overview and transaction lists. */
export function readOnlyAvanzaLink(raw) {
  if (!allowedAvanzaUrl(raw)) return false
  const path = new URL(raw).pathname
  return /^\/(?:min-ekonomi\/(?:oversikt|transaktioner)(?:\.html)?|min-ekonomi\/?|konto\/[^/]+\/?(?:oversikt|transaktioner)?)\/?$/i.test(path)
}

/** Avanza's transaction export: semicolon CSV with Datum;Konto;Typ av transaktion;...;Belopp. */
export function avanzaHeader(line) {
  const cols = line.replace(/^﻿/, '').split(';').map(c => c.trim().toLowerCase())
  return cols[0] === 'datum' && cols.includes('konto') && cols.includes('typ av transaktion') && cols.includes('belopp')
}

/**
 * Keep only rows of the company's depå. A personal Avanza login also lists private accounts:
 * their rows are dropped here, inside the worker, and never reach the app.
 */
const normalizeName = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * Names Avanza shows for the account with this number, read from its account overview JSON.
 * Only the matching account's own name fields are returned; other accounts are ignored.
 */
export function accountNamesFor(json, accountNumber) {
  const wanted = String(accountNumber || '').replace(/\D/g, '')
  const names = new Set()
  const nameFields = ['name', 'accountName', 'defaultName', 'userDefinedName', 'alias', 'displayName']
  const visit = node => {
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (!node || typeof node !== 'object') return
    const own = Object.entries(node).some(([key, value]) =>
      /number|id$/i.test(key) && (typeof value === 'string' || typeof value === 'number') && String(value).replace(/\D/g, '') === wanted)
    if (own && wanted) {
      for (const field of nameFields) {
        const value = node[field]
        if (typeof value === 'string' && value.trim()) names.add(normalizeName(value))
        if (value && typeof value === 'object') {
          for (const inner of ['defaultName', 'userDefinedName', 'name']) {
            if (typeof value[inner] === 'string' && value[inner].trim()) names.add(normalizeName(value[inner]))
          }
        }
      }
    }
    Object.values(node).forEach(visit)
  }
  visit(json)
  return [...names]
}

export function filterAvanzaCsv(buffer, accountNumber, accountNames = []) {
  if (buffer.length > MAX_DOWNLOAD) throw new Refusal('FILE_TOO_LARGE', 413)
  const text = buffer.toString('utf8').replace(/^﻿/, '')
  const lines = text.split(/\r?\n/)
  if (!lines.length || !avanzaHeader(lines[0])) throw new Refusal('INVALID_BANK_FILE', 422)
  const kontoIndex = lines[0].split(';').map(c => c.trim().toLowerCase()).indexOf('konto')
  const wanted = String(accountNumber || '').replace(/\D/g, '')
  if (!/^\d{4,12}$/.test(wanted)) throw new Refusal('ACCOUNT_NUMBER_REQUIRED')
  const rows = lines.slice(1).filter(line => line.trim() !== '')
  const names = new Set(accountNames.map(normalizeName).filter(Boolean))
  const kept = []
  for (const line of rows) {
    const fields = line.split(';')
    const konto = (fields[kontoIndex] || '').replace(/^"|"$/g, '')
    if (konto.replace(/\D/g, '') === wanted) { kept.push(line); continue }
    if (!names.has(normalizeName(konto))) continue
    // Name-only rows get the depå number, so the import binds the file to its bank account.
    fields[kontoIndex] = `${konto.replace(/[();]/g, '')} (${wanted})`
    kept.push(fields.join(';'))
  }
  if (rows.length > 0 && kept.length === 0) throw new Refusal('COMPANY_MISMATCH', 409)
  return Buffer.from([lines[0], ...kept].join('\n') + '\n', 'utf8')
}

const LAUNCH = /^bankid:\/\/\/\?autostarttoken=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:&|$)/i

/** Rebuild the BankID launch URL from its token alone: nothing else from the page is passed on. */
export function sameDeviceLaunchUrl(raw) {
  const match = LAUNCH.exec(String(raw || ''))
  return match ? `bankid:///?autostarttoken=${match[1].toLowerCase()}&redirect=null` : null
}

/** Earliest date asked for: before the company existed, so Avanza returns everything it has. */
export const FULL_HISTORY_FROM = '2000-01-01'

/**
 * The export URL with its start date moved to FULL_HISTORY_FROM, or null when the export is not
 * a dated avanza.se request. Only the start-date parameter changes; nothing else is added.
 */
export function fullHistoryUrl(raw, fromDate = FULL_HISTORY_FROM) {
  if (!allowedAvanzaUrl(raw)) return null
  const url = new URL(raw)
  const dateParams = [...url.searchParams.keys()].filter(key => /^\d{4}-\d{2}-\d{2}/.test(url.searchParams.get(key) || ''))
  const start = dateParams.find(key => /^(?:from|fromDate|start|startDate|dateFrom)$/i.test(key))
  if (!start) return null
  url.searchParams.set(start, fromDate)
  return { url: url.href, path: url.pathname, dateParams }
}

/**
 * Ways to ask the same avanza.se export for a period. A URL with a start-date parameter gets that
 * parameter moved; a bare export (the page's saved filter) gets the common spellings tried.
 */
export function periodCandidates(raw, fromDate, toDate) {
  if (!allowedAvanzaUrl(raw)) return []
  const dated = fullHistoryUrl(raw, fromDate)
  if (dated) return [{ url: dated.url, params: dated.dateParams }]
  const pairs = [['from', 'to'], ['fromDate', 'toDate'], ['startDate', 'endDate']]
  return pairs.map(([start, end]) => {
    const url = new URL(raw)
    url.searchParams.set(start, fromDate)
    url.searchParams.set(end, toDate)
    return { url: url.href, params: [start, end] }
  })
}

/** Field names of a form or JSON body, for the log: never values. */
export function bodyKeys(body, contentType = '') {
  if (!body) return []
  if (/x-www-form-urlencoded/i.test(contentType)) return [...new URLSearchParams(body).keys()]
  return jsonKeys(body)
}

/** Top-level and nested key names of a JSON body, for the log: never values. */
export function jsonKeys(body) {
  try {
    const keys = []
    const visit = (node, prefix) => {
      if (!node || typeof node !== 'object' || Array.isArray(node)) return
      for (const [key, value] of Object.entries(node)) { keys.push(prefix + key); visit(value, `${prefix}${key}.`) }
    }
    visit(JSON.parse(body || 'null'), '')
    return keys
  } catch { return body ? ['<not json>'] : [] }
}

/**
 * The page's POST export with every date-valued field that starts a period moved to fromDate
 * (and one that ends it to toDate). Other fields, such as the chosen accounts, stay as sent.
 */
export function postPeriodCandidates(exportRequest, fromDate, toDate) {
  if (!allowedAvanzaUrl(exportRequest.url)) return []
  if (/x-www-form-urlencoded/i.test(exportRequest.contentType || '')) {
    const form = new URLSearchParams(exportRequest.body || '')
    const changed = []
    for (const [key, value] of [...form.entries()]) {
      if (!/^\d{4}-\d{2}-\d{2}/.test(value)) continue
      if (/from|start|after|min/i.test(key)) { form.set(key, fromDate + value.slice(10)); changed.push(key) }
      else if (/^to(?=[A-Z_]|$)|To$|_to$|end|before|max|until/i.test(key) && !/^tot/i.test(key)) { form.set(key, toDate + value.slice(10)); changed.push(key) }
    }
    return changed.length ? [{ url: exportRequest.url, method: 'POST', body: form.toString(), form: true, params: changed }] : []
  }
  let body
  try { body = JSON.parse(exportRequest.body || 'null') } catch { return [] }
  if (!body || typeof body !== 'object') return []
  const changed = []
  const visit = node => {
    if (!node || typeof node !== 'object') return
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
        if (/from|start|after|min/i.test(key)) { node[key] = fromDate + value.slice(10); changed.push(key) }
        else if (/^to(?=[A-Z_]|$)|To$|_to$|end|before|max|until/i.test(key) && !/^tot/i.test(key)) { node[key] = toDate + value.slice(10); changed.push(key) }
      } else visit(value)
    }
  }
  visit(body)
  return changed.length ? [{ url: exportRequest.url, method: 'POST', body, params: changed }] : []
}

/** What kind of export the page made, for the log: never parameter values or tokens. */
export function describeExportUrl(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return { kind: url.protocol.replace(':', '') }
    return { kind: 'https', host: url.hostname, path: url.pathname.replace(/\d{4,}/g, '<n>'), params: [...url.searchParams.keys()] }
  } catch { return { kind: 'unparsable' } }
}

export class AvanzaAdapter {
  constructor(chromium) { this.chromium = chromium }
  async open(organizationNumber, options = {}) {
    const browser = await this.chromium.launch({ headless: true })
    let stage = 'context'
    try {
      const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1100, height: 850 },
        userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`,
        locale: 'sv-SE', serviceWorkers: 'block' })
      await context.route('**/*', async route => {
        const req = route.request()
        if (req.isNavigationRequest() && req.resourceType() === 'document' && !allowedAvanzaUrl(req.url())) return route.abort()
        return route.continue()
      })
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      page.on('dialog', dialog => { void dialog.dismiss() })
      context.on('page', popup => { if (popup !== page) void popup.close() })
      stage = 'login-page'
      await page.goto(AVANZA_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 })
      stage = 'cookies'
      await page.getByRole('button', { name: 'Endast nödvändiga cookies', exact: true }).click({ timeout: 6000 }).catch(() => { /* No dialog when already chosen. */ })
      stage = 'qr'
      await page.getByRole('button', { name: 'Visa QR-kod', exact: true }).click({ timeout: 15_000 })
      await page.locator(QR_SELECTOR).first().waitFor({ state: 'visible', timeout: 15_000 })
      return new AvanzaPage(browser, page, options.accountNumber, options.fromDate)
    } catch (error) {
      console.warn('Avanza browser open failed', { stage, name: error.name })
      await browser.close(); throw error
    }
  }
}

export class AvanzaPage {
  constructor(browser, page, accountNumber, fromDate) {
    this.browser = browser; this.page = page; this.accountNumber = accountNumber; this.actions = new Map()
    this.fromDate = /^\d{4}-\d{2}-\d{2}$/.test(fromDate || '') ? fromDate : FULL_HISTORY_FROM
  }
  async discover() {
    if (!allowedAvanzaUrl(this.page.url())) throw new Refusal('BANK_ORIGIN_CHANGED', 502)
    this.actions.clear()
    // One round trip: Avanza's logged-in pages hold hundreds of controls, and a per-element
    // visibility check took seconds while the session lock blocked the user's clicks.
    const candidates = this.page.locator('a[href],button,[role="button"],[role="tab"]')
    const rows = await candidates.evaluateAll(els => els.slice(0, 400).map((el, index) => {
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
      const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true'
      return { index, visible: visible && !disabled, label: (el.innerText || '').trim().replace(/\s+/g, ' '), href: el.getAttribute('href') }
    }))
    for (const { index, visible, label, href } of rows) {
      if (!visible || !label || WRITE_WORDS.test(label)) continue
      const readLink = href && readOnlyAvanzaLink(new URL(href, this.page.url()).href)
      const accountLink = href && allowedAvanzaUrl(new URL(href, this.page.url()).href) && this.accountNumber &&
        label.replace(/\D/g, '').includes(String(this.accountNumber).replace(/\D/g, ''))
      if (!(readLink || accountLink || READ_LABEL.test(label) || PERIOD_LABEL.test(label))) continue
      const id = createHash('sha256').update(`${index}:${href}:${label}`).digest('hex').slice(0, 24)
      this.actions.set(id, { locator: candidates.nth(index), label: label.slice(0, 180) })
    }
    return [...this.actions].map(([id, { label }]) => ({ id, label }))
  }

  exportButton() {
    return this.page.locator('button,a,[role="button"]').filter({ hasText: /^\s*Exportera transaktioner\s*$/i })
  }
  /** Read-only GET of Avanza's own account overview, inside the logged-in browser context. */
  async accountNames() {
    try {
      const response = await this.page.request.get('https://www.avanza.se/_api/account-overview/overview/categorizedAccounts', { timeout: 10_000 })
      if (!response.ok()) return []
      return accountNamesFor(await response.json(), this.accountNumber)
    } catch { return [] }
  }
  async status() {
    const actions = await this.discover()
    const qr = await this.page.locator(QR_SELECTOR).first().isVisible().catch(() => false)
    const path = new URL(this.page.url()).pathname
    const canExport = /transaktioner/i.test(path) && await this.exportButton().first().isVisible().catch(() => false)
    return { state: qr || /logga-in/i.test(path) ? 'login' : 'accounts', actions, canExport }
  }
  async screen() {
    if (!allowedAvanzaUrl(this.page.url())) throw new Refusal('BANK_ORIGIN_CHANGED', 502)
    const qr = this.page.locator(QR_SELECTOR).first()
    if (await qr.isVisible().catch(() => false)) return qr.screenshot({ type: 'png', animations: 'disabled', timeout: 5000 })
    return this.page.screenshot({ type: 'png', animations: 'disabled', timeout: 5000 })
  }
  async action(input) {
    if (input.type === 'navigate' && typeof input.id === 'string' && Object.keys(input).length === 2) {
      await this.discover()
      const action = this.actions.get(input.id)
      if (!action) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
      await action.locator.click()
      await this.page.waitForLoadState('domcontentloaded').catch(() => {})
      return null
    }
    if (input.type !== 'export' || Object.keys(input).length !== 1) throw new Refusal('INVALID_ACTION')
    if (!(await this.status()).canExport) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    const names = await this.accountNames()
    const exportRequests = []
    const onRequest = request => {
      if (allowedAvanzaUrl(request.url()) && /\/_api\/transactions\/export\//.test(new URL(request.url()).pathname)) {
        exportRequests.push({ url: request.url(), method: request.method(), body: request.postData(), contentType: request.headers()['content-type'] || '' })
      }
    }
    // Context-wide: the export may come from a form or window other than the page itself.
    const context = this.page.context()
    context.on('request', onRequest)
    const downloadPromise = this.page.waitForEvent('download', { timeout: 25_000 })
    await this.exportButton().first().click()
    // Some exports ask for a format first; confirm only inside that dialog.
    const confirm = this.page.locator('[role="dialog"] button').filter({ hasText: /^\s*(?:Exportera|Ladda ner|CSV)\b/i })
    await confirm.first().waitFor({ state: 'visible', timeout: 4000 }).then(() => confirm.first().click(), () => {})
    const download = await downloadPromise
    const stream = await download.createReadStream()
    if (!stream) throw new Refusal('DOWNLOAD_FAILED', 502)
    const chunks = []; let size = 0
    for await (const chunk of stream) {
      size += chunk.length
      if (size > MAX_DOWNLOAD) { stream.destroy(); throw new Refusal('FILE_TOO_LARGE', 413) }
      chunks.push(chunk)
    }
    context.off('request', onRequest)
    const pageFile = Buffer.concat(chunks)
    console.log('Avanza export requests', exportRequests.map(r => ({ method: r.method, contentType: r.contentType.split(';')[0], bodyKeys: bodyKeys(r.body, r.contentType) })))
    const exportRequest = exportRequests.find(r => r.method === 'POST') ?? exportRequests[0] ?? { url: download.url(), method: 'GET', body: null, contentType: '' }
    const fullHistory = await this.fullHistory(exportRequest, pageFile)
    return filterAvanzaCsv(fullHistory ?? pageFile, this.accountNumber, names)
  }
  /**
   * The page exports only its selected period (the last year by default). When the export is a
   * plain avanza.se request with date parameters, request the same export from FULL_HISTORY_FROM.
   * Anything else (a blob built in the page) keeps the page's own file.
   */
  async fullHistory(exportRequest, pageFile) {
    console.log('Avanza export source', { ...describeExportUrl(exportRequest.url), method: exportRequest.method, bodyKeys: bodyKeys(exportRequest.body, exportRequest.contentType) })
    const today = new Date().toISOString().slice(0, 10)
    const candidates = exportRequest.method === 'POST'
      ? postPeriodCandidates(exportRequest, this.fromDate, today)
      : [{ url: exportRequest.url, params: ['baseline'], method: 'GET' }, ...periodCandidates(exportRequest.url, this.fromDate, today).map(c => ({ ...c, method: 'GET' }))]
    const rowsIn = buffer => buffer.toString('utf8').split(/\r?\n/).filter(line => line.trim() !== '').length - 1
    let best = null
    for (const candidate of candidates) {
      try {
        // Inside the page, like Avanza's own scripts: same headers and cookies as the export.
        const result = await this.page.evaluate(async ({ url, method, body, form }) => {
          const response = await fetch(url, { method, credentials: 'include',
            ...(method === 'POST' && form ? { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body } : {}),
            ...(method === 'POST' && !form ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
          return { status: response.status, ok: response.ok, text: response.ok ? await response.text() : '' }
        }, { url: candidate.url, method: candidate.method, body: candidate.body ?? null, form: Boolean(candidate.form) })
        const body = Buffer.from(result.text, 'utf8')
        const first = result.text.replace(/^\uFEFF/, '').split(/\r?\n/)[0]
        const valid = result.ok && body.length <= MAX_DOWNLOAD && avanzaHeader(first)
        console.log('Avanza period candidate', { params: candidate.params, status: result.status, rows: valid ? rowsIn(body) : null })
        if (valid && (!best || rowsIn(body) > best.rows)) best = { body, rows: rowsIn(body) }
      } catch (error) { console.log('Avanza period candidate', { params: candidate.params, error: error?.name }) }
    }
    // A shorter answer means the parameters were ignored or misread: keep the page's file.
    return best && best.rows >= rowsIn(pageFile) ? best.body : null
  }


  /**
   * Straight to the CSV once logged in: open the transaction list (a read-only page) and export.
   * Returns null while still at the login step or when the list has no export button yet.
   */
  async autoExport() {
    const { state } = await this.status()
    if (state !== 'accounts') return null
    if (!/\/min-ekonomi\/transaktioner/i.test(new URL(this.page.url()).pathname)) {
      await this.page.goto(TRANSACTIONS_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 })
    }
    await this.exportButton().first().waitFor({ state: 'visible', timeout: 20_000 })
    await this.logPeriodChoices()
    return this.action({ type: 'export' })
  }
  /** Log the period filter's choices (generic UI labels only) and close it again. */
  async logPeriodChoices() {
    try {
      const range = this.page.getByText(/^\s*\d{1,2}\s+[a-zåäö]{3,4}\.?\s+\d{4}\s*[–—-]\s*\d{1,2}\s+[a-zåäö]{3,4}\.?\s+\d{4}\s*$/i).first()
      if (!await range.isVisible().catch(() => false)) {
        // Structure of short date-like texts only (no amounts, names or account data).
        const dateLike = await this.page.evaluate(() => [...document.querySelectorAll('button,a,[role],span,div,input')]
          .filter(e => { const t = (e.innerText || e.value || '').trim(); return t.length < 40 && /\b20\d{2}\b/.test(t) && !/\d[\d\s]*,\d{2}/.test(t) && e.children.length < 3 })
          .slice(0, 12).map(e => ({ tag: e.tagName, role: e.getAttribute('role'), aria: e.getAttribute('aria-label'), cls: String(e.className || '').slice(0, 60), text: (e.innerText || e.value || '').trim().replace(/\d/g, '9') })))
        console.log('Avanza period filter', { found: false, dateLike })
        return
      }
      await range.click()
      await this.page.waitForTimeout(800)
      const labels = await this.page.locator('[role="dialog"] button,[role="listbox"] [role="option"],[role="menu"] [role="menuitem"],.cdk-overlay-container button,.cdk-overlay-container [role="option"],.cdk-overlay-container li')
        .evaluateAll(els => els.map(e => (e.innerText || '').trim().replace(/\s+/g, ' ')).filter(t => t && t.length < 40))
      const inputs = await this.page.locator('.cdk-overlay-container input,[role="dialog"] input').evaluateAll(els => els.map(e => ({ type: e.type, name: e.name || null, aria: e.getAttribute('aria-label'), placeholder: e.placeholder || null })))
      console.log('Avanza period filter', { found: true, labels: [...new Set(labels)].slice(0, 40), inputs: inputs.slice(0, 6) })
      await this.page.keyboard.press('Escape')
      await this.page.waitForTimeout(300)
    } catch (error) { console.log('Avanza period filter', { error: error?.name }) }
  }
  /**
   * BankID on the user's own phone: Avanza navigates to bankid:///?autostarttoken=...; the
   * headless browser cannot open it, so the request is caught and handed to the user's device.
   */
  async sameDevice() {
    if ((await this.status()).state !== 'login') throw new Refusal('NOT_IN_LOGIN', 409)
    const cdp = await this.page.context().newCDPSession(this.page)
    try {
      await cdp.send('Page.enable')
      let launchUrl = null
      const caught = new Promise(resolve => {
        cdp.on('Page.frameRequestedNavigation', event => {
          const url = sameDeviceLaunchUrl(event.url)
          if (url) { launchUrl = url; resolve() }
        })
      })
      await this.page.locator('button').filter({ hasText: /Öppna BankID på (?:samma enhet|den här enheten)/ }).first().click()
      await Promise.race([caught, new Promise(resolve => setTimeout(resolve, 8000))])
      if (!launchUrl) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
      return launchUrl
    } finally { await cdp.detach().catch(() => {}) }
  }
  async close() { await this.browser.close() }
}
