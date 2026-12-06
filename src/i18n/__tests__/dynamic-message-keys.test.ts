import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import path from 'path'

vi.mock('server-only', () => ({}))

import { JournalEntrySourceTypeSchema } from '@/lib/api/schemas'
import { SOURCE_TYPES } from '@/components/bookkeeping/JournalEntryStatusBadge'
import { BOOKING_WHY_ORIGINS } from '@/lib/suggestion-log/receipt-display'
import { FETCH_BANK_IDS } from '@/lib/cash-accounts/fetch-banks'

/**
 * message-keys.test.ts checks literal t('key') calls. Keys built at runtime
 * (`source_label_${type}`, `origin_${source}`, `${bank}_${suffix}`) escape it:
 * a voucher of type expense_claim showed the raw "expense_claim" because its
 * label never existed. These enumerate the dynamic families and require every
 * member in both locales.
 */

const ROOT = path.resolve(__dirname, '../..')
const load = (locale: string) => JSON.parse(fs.readFileSync(path.join(ROOT, 'messages', `${locale}.json`), 'utf8')) as Record<string, Record<string, unknown>>
const LOCALES = ['sv', 'en'] as const

function missingIn(namespace: string, keys: string[]) {
  return LOCALES.flatMap((locale) => {
    const ns = load(locale)[namespace] ?? {}
    return keys.filter((key) => typeof ns[key] !== 'string').map((key) => `${locale}: ${namespace}.${key}`)
  })
}

describe('dynamic message keys', () => {
  it('every voucher source type is listed and labelled', () => {
    const types = JournalEntrySourceTypeSchema.options as readonly string[]
    expect(types.filter((type) => !(SOURCE_TYPES as readonly string[]).includes(type))).toEqual([])
    expect(missingIn('journal_status', types.map((type) => `source_label_${type}`))).toEqual([])
  })

  it('every integration origin has its summary and document wording', () => {
    expect(missingIn('booking_why', BOOKING_WHY_ORIGINS.flatMap((source) => [`origin_${source}`, `origin_document_${source}`]))).toEqual([])
  })

  it('every bank of the browser-fetch card has all of its texts, its own or the generic one', () => {
    const src = fs.readFileSync(path.join(ROOT, 'components/banking/BankFetch.tsx'), 'utf8')
    const banks = [...FETCH_BANK_IDS, 'hallon']
    const suffixes = new Set([...src.matchAll(/\bk\('([a-z_]+)'\)/g)].map((m) => m[1]))
    const states = /state: ([^\n]+)/.exec(src)![1].match(/'([a-z]+)'/g)!.map((s) => `state_${s.slice(1, -1)}`)
    const all = [...suffixes, ...states]
    // Every text a bank can show resolves: the generic family is complete, and a bank's own
    // override (import.<bank>_<key>) exists in both locales whenever it exists in one.
    expect(missingIn('import', all.map((s) => `bank_fetch_${s}`))).toEqual([])
    const sv = load('sv').import, en = load('en').import
    const overrides = banks.flatMap((bank) => all.map((s) => `${bank}_${s}`)).filter((key) => key in sv || key in en)
    expect(missingIn('import', overrides)).toEqual([])
  })

  it('every Hallon registration outcome is worded', () => {
    expect(missingIn('expense_claims', ['registered', 'already_registered', 'failed'].map((o) => `hallon_outcome_${o}`))).toEqual([])
  })
})
