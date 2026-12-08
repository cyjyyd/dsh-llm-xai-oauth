export type OAuthStage = 'refresh' | 'billing' | 'device' | 'discovery'
export type OAuthProviderCode = 'invalid_grant' | 'invalid_token' | 'authorization_pending' | 'slow_down' | 'access_denied'

/** Typed provider failure. Retirement decisions use these fields, never prose. */
export class OAuthOperationError extends Error {
  readonly stage: OAuthStage
  readonly status: number | undefined
  readonly providerCode: OAuthProviderCode | undefined
  readonly permanent: boolean

  constructor(input: {
    message: string
    stage: OAuthStage
    status?: number
    providerCode?: OAuthProviderCode
    permanent: boolean
    cause?: unknown
  }) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause })
    this.name = 'OAuthOperationError'
    this.stage = input.stage
    this.status = input.status
    this.providerCode = input.providerCode
    this.permanent = input.permanent
  }
}

const PROVIDER_CODES = new Set<OAuthProviderCode>([
  'invalid_grant', 'invalid_token', 'authorization_pending', 'slow_down', 'access_denied',
])

export function providerCode(value: unknown): OAuthProviderCode | undefined {
  return typeof value === 'string' && PROVIDER_CODES.has(value as OAuthProviderCode)
    ? value as OAuthProviderCode
    : undefined
}

export function operationError(error: unknown): OAuthOperationError | undefined {
  return error instanceof OAuthOperationError ? error : undefined
}

/** Only the refresh endpoint can permanently retire a grant. */
export function refreshGrantPermanentlyRejected(error: unknown): boolean {
  const typed = operationError(error)
  return typed?.stage === 'refresh'
    && typed.permanent
    && (typed.providerCode === 'invalid_grant' || typed.providerCode === 'invalid_token')
}
