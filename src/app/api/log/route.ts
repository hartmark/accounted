import { NextResponse } from 'next/server'
import { createLogger } from '@/lib/logger'
import { checkRateLimit } from '@/lib/auth/rate-limit-http'
import { truncateIp } from '@/lib/api/v1/with-api-v1'

const log = createLogger('onboarding-client')

// This is an UNAUTHENTICATED client telemetry sink: it's called from the
// browser during onboarding, before a session necessarily exists, so it can't
// require auth. Abuse is bounded instead by a per-/24 rate limit (log-flooding,
// SOC2 CC6.1) and size caps on the client-supplied fields (OWASP V2.2). PII in
// message/extra is redacted by the structured logger before it reaches Vercel.
const RATE_LIMIT = { maxRequests: 30, windowMs: 60_000 }
const MAX_MESSAGE_LEN = 2000
const MAX_EXTRA_BYTES = 8000

export async function POST(request: Request) {
  try {
    const fwd = request.headers.get('x-forwarded-for')
    const rawIp = fwd ? fwd.split(',')[0]?.trim() : request.headers.get('x-real-ip') ?? undefined
    const identifier = truncateIp(rawIp || undefined) ?? 'unknown'

    // 1. Admission rate limit before parsing the body: prevent an exhausted
    // caller from forcing JSON parsing (DoS protection, CWE-770).
    const admission = await checkRateLimit({ prefix: 'client-log-admission', identifier, ...RATE_LIMIT })
    if (!admission.ok) return admission.response!

    // 2. Bound the request body size before reading: unauthenticated input
    // must not be able to force large buffers.
    const contentLength = Number(request.headers.get('content-length'))
    if (contentLength > MAX_MESSAGE_LEN + MAX_EXTRA_BYTES + 2048) {
      return NextResponse.json({ ok: false, error: 'Payload too large' }, { status: 413 })
    }

    const body = await request.json()

    // 3. Specific diagnostic rate limit after parsing: translation diagnostics
    // have their own allowance so page loads do not consume the onboarding
    // and upload reporters' existing network-prefix quota.
    const prefix = body?.kind === 'i18n_missing_message' ? 'client-log-i18n' : 'client-log'
    const rl = await checkRateLimit({ prefix, identifier, ...RATE_LIMIT })
    if (!rl.ok) return rl.response!

    // Bound the client-supplied fields before logging: cap the message length
    // and the serialized size of `extra` so a single request can't flood the
    // log pipeline. Shape is coerced rather than strictly schema-rejected:
    // dropping a malformed error report would lose the telemetry this endpoint
    // exists to capture.
    const message =
      typeof body?.message === 'string' ? body.message.slice(0, MAX_MESSAGE_LEN) : 'client onboarding error'
    let extra = body?.extra
    if (extra !== undefined) {
      try {
        if (JSON.stringify(extra).length > MAX_EXTRA_BYTES) extra = { truncated: true }
      } catch {
        extra = undefined // non-serializable (e.g. cyclic), drop it
      }
    }

    // Route through the structured logger so message + extra are PII-redacted
    // (personnummer / IBAN / tokens via REDACT_KEYS) before reaching Vercel logs.
    // warn, never error: this is client-supplied telemetry (mostly form
    // validation misses) - client input must not be able to emit error-level
    // lines that land in Vercel's runtime-error clustering.
    // Missing translations reported by the browser (src/i18n/report-missing-message.ts).
    if (body?.kind === 'i18n_missing_message') log.warn('client missing message', { clientMessage: message, extra })
    else log.warn('client onboarding error', { clientMessage: message, extra })

    return NextResponse.json({ ok: true })
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 })
  }
}
