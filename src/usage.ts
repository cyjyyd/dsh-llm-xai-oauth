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
  /** When this snapshot was read, milliseconds since the epoch. */
  fetchedAt: number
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
      fetchedAt: now,
    },
  }
}
