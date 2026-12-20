import { test as base, expect } from '@playwright/test'

export const test = base.extend<{ browserHealth: void }>({
  browserHealth: [async ({ page }, use, info) => {
    const failures: string[] = []
    const responseChecks: Promise<void>[] = []
    const disabledIntegrationReads = new Set([
      '/api/extensions/ext/skatteverket/status',
      '/api/extensions/ext/skatteverket/skattekonto/transaktioner',
    ])
    page.on('pageerror', error => failures.push(error.message))
    page.on('response', response => {
      const pathname = new URL(response.url()).pathname
      // Only a response deliberately injected by a test carries this header.
      if (response.status() === 503 && pathname.endsWith('/references')
        && response.headers()['x-accounted-e2e-fault'] === 'reference-read') return
