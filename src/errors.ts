export type OAuthStage = 'refresh' | 'billing' | 'device' | 'discovery'
export type OAuthProviderCode =
  | 'invalid_grant'
  | 'invalid_token'
  | 'authorization_pending'
  | 'slow_down'
  | 'access_denied'
  | 'invalid_request'
  | 'server_error'

/** Typed provider failure. Retirement decisions use these fields, never prose. */
export class OAuthOperationError extends Error {
  readonly stage: OAuthStage
  readonly status: number | undefined
  readonly providerCode: OAuthProviderCode | undefined
  readonly permanent: boolean
  /** Explicit retry hint from the provider (`Retry-After`), when it sent one. */
  readonly providerRetryAfterMs: number | undefined

  constructor(input: {
    message: string
    stage: OAuthStage
    status?: number
    providerCode?: OAuthProviderCode
    permanent: boolean
    providerRetryAfterMs?: number
    cause?: unknown
  }) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause })
    this.name = 'OAuthOperationError'
    this.stage = input.stage
    this.status = input.status
    this.providerCode = input.providerCode
    this.permanent = input.permanent
    this.providerRetryAfterMs = input.providerRetryAfterMs
  }
}

const PROVIDER_CODES = new Set<OAuthProviderCode>([
  'invalid_grant', 'invalid_token', 'authorization_pending', 'slow_down', 'access_denied',
  'invalid_request', 'server_error',
])

export function providerCode(value: unknown): OAuthProviderCode | undefined {
  return typeof value === 'string' && PROVIDER_CODES.has(value as OAuthProviderCode)
    ? value as OAuthProviderCode
    : undefined
}

export function operationError(error: unknown): OAuthOperationError | undefined {
  return error instanceof OAuthOperationError ? error : undefined
}

/**
 * The only HTTP status a refresh grant may be retired on. A 5xx or 429 body
 * that also says `invalid_grant` is a temporary upstream failure, not a dead
 * grant, so those errors never reach the terminal branch below.
 */
const TERMINAL_REFRESH_STATUS = 400

/** The exact provider codes that mean the refresh grant can never work again. */
const TERMINAL_REFRESH_CODES: ReadonlySet<OAuthProviderCode> = new Set(['invalid_grant', 'invalid_token'])

/**
 * Single strict predicate for "this refresh grant is dead, retire it".
 *
 * Every field is required together: stage `refresh`, `permanent === true`, an
 * explicit HTTP 400, and one of the two terminal provider codes. A network
 * error, a null/unknown error, a 5xx, a 429, a resource-endpoint denial, or any
 * other stage returns false, so none of them can delete a credential.
 */
export function isPermanentRefreshRejection(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const typed = error as {
    stage?: unknown
    status?: unknown
    providerCode?: unknown
    permanent?: unknown
  }
  if (typed.permanent !== true) return false
  if (typed.stage !== 'refresh') return false
  if (typeof typed.status !== 'number' || typed.status !== TERMINAL_REFRESH_STATUS) return false
  return typeof typed.providerCode === 'string'
    && TERMINAL_REFRESH_CODES.has(typed.providerCode as OAuthProviderCode)
}

/** Retained name for callers that only ask the retirement question. */
export function refreshGrantPermanentlyRejected(error: unknown): boolean {
  return isPermanentRefreshRejection(error)
}

/** `Retry-After` seconds or HTTP date to milliseconds, or undefined. */
export function retryAfterMsFromHeader(value: string | null, now = Date.now()): number | undefined {
  if (value === null) return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) ? seconds * 1000 : undefined
  }
  const instant = Date.parse(trimmed)
  if (!Number.isFinite(instant)) return undefined
  return Math.max(0, instant - now)
}
