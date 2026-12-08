/**
 * SuperGrok / X Premium remaining-credit snapshot.
 *
 * `GET {upstream}/billing?format=credits` is an unofficial Grok CLI endpoint.
 * `config.creditUsagePercent` is the percent already used (0–100), so the
 * figure the UI shows is the remainder. The response never includes tokens.
 */

export interface CreditSnapshot {
  /** Percent of the subscription credit still available, 0–100. */
  remainingPercent: number
  /** Percent already consumed, as the billing endpoint reports it. */
  usedPercent: number
  plan: string | null
  /** Explicit credit reset instant, never estimated from the read time. */
  resetsAt?: number
  /** When this snapshot was read, milliseconds since the epoch. */
  fetchedAt: number
}

/** Why the latest account operation reached the state the UI is showing. */
export type AccountIssue =
  | 'refresh-succeeded'
  | 'refresh-rejected'
  | 'temporary-unavailable'
  | 'quota-exhausted'

/**
 * Classify one account failure without exposing provider prose.
 *
 * A rejected refresh is terminal. Credit exhaustion is terminal for requests
 * but keeps the login. Everything else, including a network or 5xx failure,
 * can be retried.
 */
export function classifyAccountIssue(error: unknown): Exclude<AccountIssue, 'refresh-succeeded'> {
  const message = error instanceof Error ? error.message : String(error)
  if (/\binvalid_grant\b|\binvalid_token\b|refresh token.*(expired|revoked|invalid)/iu.test(message)) {
    return 'refresh-rejected'
  }
  if (/\bquota\b|\bcredit\b|\binsufficient\b/iu.test(message)) return 'quota-exhausted'
  return 'temporary-unavailable'
}

export type CreditReadResult =
  | { readonly ok: true; readonly snapshot: CreditSnapshot }
  | { readonly ok: false; readonly reason: 'unavailable' | 'unauthorized' | 'unrecognized' }

const BILLING_PATH = '/billing?format=credits'

/**
 * Remaining percent from the used-percent the billing endpoint returns.
 * Out-of-range values clamp so a bad payload cannot draw a bar past 100.
 */
export function remainingPercent(usedPercent: number): number {
  if (!Number.isFinite(usedPercent)) return Number.NaN
  const used = Math.min(100, Math.max(0, usedPercent))
  return Math.round((100 - used) * 10) / 10
}

/**
 * Read `config.creditUsagePercent` (used, not remaining) out of a billing body.
 * Returns null when the field is missing or not a finite number.
 */
export function usedPercentFromBilling(payload: unknown): number | null {
  if (payload === null || typeof payload !== 'object') return null
  const config = (payload as { config?: unknown }).config
  if (config === null || typeof config !== 'object') return null
  const used = (config as { creditUsagePercent?: unknown }).creditUsagePercent
  return typeof used === 'number' && Number.isFinite(used) ? used : null
}

/**
 * Credit reset from the official credits payload.
 * `config.currentPeriod.end` is the live period end. The deprecated
 * `config.billingPeriodEnd` is only used when the live period is absent.
 */
export function resetAtFromPayload(payload: unknown, now = Date.now()): number | undefined {
  if (payload === null || typeof payload !== 'object') return undefined
  const config = (payload as { config?: unknown }).config
  if (config === null || typeof config !== 'object') return undefined
  const record = config as Record<string, unknown>
  const period = record.currentPeriod ?? record.current_period
  const periodEnd = period !== null && typeof period === 'object'
    ? (period as { end?: unknown }).end
    : undefined
  return futureInstant(periodEnd, now) ?? futureInstant(record.billingPeriodEnd ?? record.billing_period_end, now)
}

function futureInstant(value: unknown, now: number): number | undefined {
  const parsed = typeof value === 'number'
    ? value > 1_000_000_000_000 ? value : value * 1000
    : typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isFinite(parsed) && parsed > now ? parsed : undefined
}

export function planFromUser(payload: unknown): string | null {
  if (payload === null || typeof payload !== 'object') return null
  const record = payload as Record<string, unknown>
  const subscription = record.subscription
  const fromSubscription = subscription !== null && typeof subscription === 'object'
    ? stringField(subscription as Record<string, unknown>, 'plan')
      ?? stringField(subscription as Record<string, unknown>, 'name')
      ?? stringField(subscription as Record<string, unknown>, 'tier')
    : undefined
  return fromSubscription
    ?? stringField(record, 'plan')
    ?? stringField(record, 'subscription_tier')
    ?? null
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function billingUrl(baseURL: string): string {
  return `${baseURL.replace(/\/$/u, '')}${BILLING_PATH}`
}

export function userUrl(baseURL: string): string {
  return `${baseURL.replace(/\/$/u, '')}/user?include=subscription`
}

/**
 * Turn one billing response (and an optional user response) into a snapshot.
 * A missing credit field is `unrecognized`, not a fake zero.
 */
export function snapshotFromPayloads(
  billing: unknown,
  user: unknown = null,
  now = Date.now(),
): CreditReadResult {
  const used = usedPercentFromBilling(billing)
  if (used === null) return { ok: false, reason: 'unrecognized' }
  const remaining = remainingPercent(used)
  if (!Number.isFinite(remaining)) return { ok: false, reason: 'unrecognized' }
  return {
    ok: true,
    snapshot: {
      remainingPercent: remaining,
      usedPercent: Math.round(Math.min(100, Math.max(0, used)) * 10) / 10,
      plan: planFromUser(user),
      ...resetAtFromPayload(billing, now) === undefined && resetAtFromPayload(user, now) === undefined
        ? {}
        : { resetsAt: resetAtFromPayload(billing, now) ?? resetAtFromPayload(user, now) },
      fetchedAt: now,
    },
  }
}
