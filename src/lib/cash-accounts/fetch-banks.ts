/**
 * The banks whose statements the private browser worker fetches with BankID (its connectors of
 * the same ids, services/northmill-browser/connectors.mjs). Client-safe: the fetch card and the
 * server routes read this one list. A new bank is one entry here, its three route files and its
 * connector in the worker; texts fall back to the generic import.bank_fetch_* ones.
 */
export interface FetchBankInfo {
  id: string
  /** Shown in the texts: "Fetch from …". */
  name: string
}

export const FETCH_BANKS = {
  avanza: { id: 'avanza', name: 'Avanza' },
  northmill: { id: 'northmill', name: 'Northmill' },
} as const satisfies Record<string, FetchBankInfo>

export type FetchBank = keyof typeof FETCH_BANKS
export const FETCH_BANK_IDS = Object.keys(FETCH_BANKS) as FetchBank[]

export function isFetchBank(value: unknown): value is FetchBank {
  return typeof value === 'string' && Object.hasOwn(FETCH_BANKS, value)
}

/** The fetch bank a hand-added bank account belongs to, by its bank name or name ("Avanza depå"). */
export function fetchBankFromText(text: string): FetchBank | null {
  const lower = text.toLowerCase()
  return FETCH_BANK_IDS.find((id) => lower.includes(id)) ?? null
}
