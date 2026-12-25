/**
 * Public SuperGrok account surface for the Desktop and Web UI.
 *
 * The client never sees access or refresh tokens, the device code, or the
 * auth file path. Login is a user click: the Host starts the device grant,
 * the page shows the user code and verification URL, and polling finishes
 * the grant. Starting a login is not an agent tool — it grants authority.
 *
 * Authorization evidence and quota evidence are separate. A server-accepted
 * credential is signed in even when the credit payload is missing or cannot be
 * parsed; the quota is then merely unavailable and retryable. Local freshness
 * is never evidence, and a failed check is never rendered as a login prompt.
 */
import type { Context } from '@deepseek-ai/cordis'
import { fetch as undiciFetch } from 'undici'
import { openBrowser } from './browser.js'
import { applyDshDefaultModel } from './dsh-defaults.js'
import {
  defaultOAuthConfig,
  getAccessToken,
  grokClientHeaders,
  loadStoredTokens,
  refreshAccessTokenAfterUnauthorized,
  pollDeviceAuth,
  proxyDispatcher,
  startDeviceAuth,
  tokenFreshness,
} from './oauth.js'
import type { DeviceCode, OAuthConfig, StoredTokens } from './oauth.js'
import { billingUrl, classifyAccountIssue, snapshotFromPayloads, userUrl } from './usage.js'
import type { AccountIssue } from './usage.js'
import type { CreditSnapshot } from './usage.js'
import { retryAfterMsFromHeader } from './errors.js'

export type AccountPhase =
  /** No credential at all, or a retirement the user must act on. */
  | 'signed-out'
  /** A credential exists but the server has not answered for it yet. */
  | 'checking'
  /** Server accepted the credential, credit read still in flight. */
  | 'reading-credit'
  /** The check failed (temporary or refused). Explicit retry, never auto-login. */
  | 'unverified'
  | 'waiting'
  | 'signed-in'
  | 'error'

/** Everything the page is allowed to render. */
export interface PublicAccountStatus {
  phase: AccountPhase
  /** Present only while a device grant is waiting for the user. */
  userCode?: string
  verificationUri?: string
  /** Milliseconds since the epoch when the displayed code stops working. */
  expiresAt?: number
  /** Short reason safe to show; never a token or a filesystem path. */
  message?: string
  plan?: string
  remainingPercent?: number
  usedPercent?: number
  /** Milliseconds since the epoch of the last successful credit read. */
  usageFetchedAt?: number
  /** Explicit reset instant from the provider; absent means unknown. */
  resetsAt?: number
  period?: 'weekly' | 'monthly'
  periodStart?: number
  prepaidCents?: number
  monthlyUsedCents?: number
  monthlyLimitCents?: number
  onDemandUsedCents?: number
  onDemandCapCents?: number
  unifiedBilling?: boolean
  /** Set when the credential is accepted but the credit payload is not usable. */
  usageUnavailable?: boolean
  /** The saved grant was rejected, so the page must start a new authorization. */
  reauthorizationRequired?: boolean
  /** Public classification of the latest refresh or credit read. */
  issue?: AccountIssue
  /** Provider hint for the next permitted retry, from Retry-After. */
  retryAfterMs?: number
}

/** One authenticated credit read. `accepted` is the authorization evidence. */
export interface CreditReadOutcome {
  snapshot: CreditSnapshot | null
  accepted: boolean
  retryAfterMs?: number
}

export interface AccountReader {
  loadTokens(config: OAuthConfig): Promise<StoredTokens | null>
  accessToken(config: OAuthConfig, signal?: AbortSignal): Promise<string>
  /** Force one refresh after the provider rejected this exact access token. */
  refreshAfterUnauthorized(config: OAuthConfig, rejectedAccessToken?: string, signal?: AbortSignal): Promise<string>
  startDevice(config: OAuthConfig, signal?: AbortSignal): Promise<DeviceCode>
  pollDevice(config: OAuthConfig, device: DeviceCode, signal?: AbortSignal): Promise<StoredTokens>
  open(url: string): Promise<boolean>
  /** Persist Grok as the harness default after a grant completes. */
  applyDefault(ctx: Context | undefined): Promise<unknown>
  readCredits(
    baseURL: string,
    token: string,
    clientVersion: string,
    clientMode: string,
    signal?: AbortSignal,
    proxy?: string,
  ): Promise<CreditSnapshot | null>
  /**
   * Same read, but reports whether the server accepted the credential even when
   * the quota payload is missing. Older scripted readers may omit it.
   */
  readCreditsDetailed?(
    baseURL: string,
    token: string,
    clientVersion: string,
    clientMode: string,
    signal?: AbortSignal,
    proxy?: string,
  ): Promise<CreditReadOutcome>
}

export function liveAccountReader(): AccountReader {
  return {
    loadTokens: config => loadStoredTokens(config),
    accessToken: (config, signal) => getAccessToken(config, signal),
    refreshAfterUnauthorized: (config, rejectedAccessToken, signal) => refreshAccessTokenAfterUnauthorized(config, rejectedAccessToken, signal),
    startDevice: (config, signal) => startDeviceAuth(config, signal),
    pollDevice: (config, device, signal) => pollDeviceAuth(config, device, signal),
    open: url => openBrowser(url),
    applyDefault: ctx => applyDshDefaultModel(ctx),
    readCredits: (baseURL, token, clientVersion, clientMode, signal, proxy) =>
      readCreditSnapshot(baseURL, token, clientVersion, clientMode, signal, proxy),
    readCreditsDetailed: (baseURL, token, clientVersion, clientMode, signal, proxy) =>
      readCreditsDetailed(baseURL, token, clientVersion, clientMode, signal, proxy),
  }
}

async function readBody(response: { text(): Promise<string> }): Promise<string> {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

/**
 * A resource endpoint that refuses the access token with one of the two typed
 * grant codes. That is an access-token refusal, so the caller may refresh once;
 * it must never be treated as proof that the refresh grant is dead.
 */
function rejectedGrantResponse(status: number, body: string): boolean {
  if (status !== 400) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(body) as unknown
  } catch {
    return false
  }
  if (parsed === null || typeof parsed !== 'object') return false
  const code = (parsed as { error?: unknown }).error
  return code === 'invalid_grant' || code === 'invalid_token'
}

async function readJson(response: { ok: boolean; status: number; json(): Promise<unknown> }): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

/** Hard ceiling for one account HTTP read, so no poll can hang the route. */
const CREDIT_READ_TIMEOUT_MS = 10_000
/** The optional profile lookup must never extend the billing wait. */
const USER_READ_TIMEOUT_MS = 5_000

function boundedSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (signal === undefined) return timeout
  const anyOf = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any
  return typeof anyOf === 'function' ? anyOf([signal, timeout]) : timeout
}

/**
 * Read remaining credits and report whether the credential itself was accepted.
 *
 * A 401/403 means the token was refused; anything else (including an unexpected
 * body) is unauthoritative for the quota but still proves the server accepted
 * the credential when the response was 2xx, except an explicit typed resource
 * denial, which the caller may refresh once.
 */
export async function readCreditsDetailed(
  baseURL: string,
  token: string,
  clientVersion: string,
  clientMode: string,
  signal?: AbortSignal,
  proxy?: string,
): Promise<CreditReadOutcome> {
  const dispatcher = proxyDispatcher(proxy)
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/json',
    'x-xai-token-auth': 'xai-grok-cli',
    ...grokClientHeaders(clientVersion, clientMode),
  }
  const billing = await undiciFetch(billingUrl(baseURL), {
    method: 'GET',
    headers,
    signal: boundedSignal(signal, CREDIT_READ_TIMEOUT_MS),
    ...dispatcher === undefined ? {} : { dispatcher },
  })
  if (billing.status === 401 || billing.status === 403) {
    throw new CreditUnauthorized()
  }
  if (!billing.ok) {
    const body = await readBody(billing)
    if (rejectedGrantResponse(billing.status, body)) throw new CreditUnauthorized(body)
    const retryAfterMs = retryAfterMsFromHeader(billing.headers.get('retry-after'))
    return { snapshot: null, accepted: false, ...retryAfterMs === undefined ? {} : { retryAfterMs } }
  }
  const billingBody = await readJson(billing)
  let userBody: unknown = null
  try {
    const user = await undiciFetch(userUrl(baseURL), {
      method: 'GET',
      headers,
      signal: boundedSignal(signal, USER_READ_TIMEOUT_MS),
      ...dispatcher === undefined ? {} : { dispatcher },
    })
    if (user.ok) userBody = await readJson(user)
  } catch {
    userBody = null
  }
  const parsed = snapshotFromPayloads(billingBody, userBody)
  return { snapshot: parsed.ok ? parsed.snapshot : null, accepted: true }
}

/**
 * Read remaining credits. A 401/403 means the token was refused; anything else
 * (including an unexpected body) is reported as unavailable by the caller,
 * except an explicit typed resource denial, which the caller may refresh once.
 */
export async function readCreditSnapshot(
  baseURL: string,
  token: string,
  clientVersion: string,
  clientMode: string,
  signal?: AbortSignal,
  proxy?: string,
): Promise<CreditSnapshot | null> {
  return (await readCreditsDetailed(baseURL, token, clientVersion, clientMode, signal, proxy)).snapshot
}

/**
 * Prove an access-only grant with one bounded authenticated read.
 *
 * Authorization evidence is the server-accepted response; a missing or
 * unrecognized quota payload is a separate state and must not reject a valid
 * token. Used by both the CLI bootstrap and the plugin's startup verifier.
 */
export async function verifyAccessOnlyGrant(
  baseURL: string,
  token: string,
  clientVersion: string,
  clientMode: string,
  signal?: AbortSignal,
  proxy?: string,
): Promise<void> {
  const outcome = await readCreditsDetailed(baseURL, token, clientVersion, clientMode, signal, proxy)
  if (!outcome.accepted) throw new Error('the xAI endpoint did not accept the saved access token')
}

export class CreditUnauthorized extends Error {
  constructor(detail = '') {
    super(detail === '' ? 'xAI billing refused the access token' : detail)
    this.name = 'CreditUnauthorized'
  }
}

interface PendingGrant {
  userCode: string
  verificationUri: string
  expiresAt: number
  controller: AbortController
}

const USAGE_FRESH_MS = 30_000
/** First delay after a failed check; doubles up to the cap. */
const RETRY_BASE_MS = 5_000
const RETRY_MAX_MS = 60_000

/** True when the provider explicitly refused the access token. */
function isAccessDenied(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  return (error as { accessDenied?: unknown }).accessDenied === true
}

/** The generation that was actually refused, when it is known. */
function accessDeniedGeneration(error: unknown): string | undefined {
  if (!isAccessDenied(error)) return undefined
  const value = (error as { rejectedGeneration?: unknown }).rejectedGeneration
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Keep the refusal context when a refresh cannot prove the grant either way. */
function markAccessDenied(error: unknown, generation: string): Error {
  const target = error instanceof Error ? error : new Error(String(error))
  Object.assign(target, { accessDenied: true, rejectedGeneration: generation })
  return target
}

function errorRetryAfterMs(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const value = (error as { providerRetryAfterMs?: unknown }).providerRetryAfterMs
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

interface CreditRead {
  snapshot: CreditSnapshot | null
  /** The server accepted this access token (even if the quota is unreadable). */
  accepted: boolean
  retryAfterMs?: number
  /** The access token the snapshot was actually read with. */
  token: string
}

/**
 * One account session. Login polling and credit caching live here so the
 * page and the slash commands share a single in-flight grant.
 */
export class AccountSession {
  private pending: PendingGrant | undefined
  private loginEpoch = 0
  private starting: Promise<PublicAccountStatus> | undefined
  private failure: string | undefined
  private usage: CreditSnapshot | undefined
  /** Access token the cached snapshot was read with; never the pre-refresh one. */
  private usageToken = ''
  private usageAt = 0
  private usageFailure = false
  /** Monotonic request id so a slow older read can never overwrite a newer one. */
  private usageEpoch = 0
  /** Same-generation credit read already in flight; redundant polls join it. */
  private usageFlight: Promise<PublicAccountStatus> | undefined
  private usageFlightGeneration = ''
  private signedIn = false
  /** A check for the current generation failed; the UI may offer retry. */
  private checkFailed = false
  /** Access token currently in the store; a switch invalidates cached state. */
  private currentGeneration = ''
  /** Access token the authorization server last accepted in this session. */
  private verifiedGeneration = ''
  /** Generation an explicit refusal already invalidated; retried on demand only. */
  private deniedGeneration = ''
  /** Earliest instant for the next automatic check after a failure. */
  private nextAttemptAt = 0
  /** Consecutive failed checks; reset on success or a new generation. */
  private failureCount = 0
  /** A provider Retry-After that even an explicit retry must honor. */
  private providerCooldownUntil = 0
  /** Generation the cooldown belongs to; a new grant starts clean. */
  private cooldownGeneration = ''
  /** The last token read failed without proving the file is absent. */
  private storeUnreadable = false
  /** Bumped when the store generation changes, so a parked refresh cannot commit. */
  private presenceEpoch = 0
  private refreshFlight: Promise<void> | undefined
  private refreshFlightGeneration = ''
  private retryAfterMs: number | undefined
  private reauthorizationRequired = false
  /** Generation the retirement latch describes; a new generation clears it. */
  private reauthGeneration = ''
  private issue: AccountIssue | undefined
  private plan: string | undefined

  constructor(
    private readonly config: OAuthConfig,
    private readonly reader: AccountReader,
    private readonly connection: () => { baseURL: string; clientVersion: string; clientMode: string; proxy?: string },
    private readonly ctx: Context | undefined,
    private readonly clock: () => number = Date.now,
  ) {}

  /**
   * The OAuth config handed to the reader. The route's live proxy choice is
   * layered over the session's config so login and refresh follow the same
   * outbound path as inference and quota reads.
   */
  private readerConfig(): OAuthConfig {
    const proxy = this.connection().proxy
    if (proxy === undefined || proxy === this.config.proxy) return this.config
    return { ...this.config, proxy }
  }

  /**
   * The public state a passive poll may render without starting another read.
   * An in-flight verification stays `checking` instead of looking signed out.
   */
  async preview(): Promise<PublicAccountStatus> {
    return this.view()
  }

  /**
   * The registered passive GET. `refresh` keeps the old "read now" meaning;
   * `retry` is an explicit user action and may bypass a failure backoff once.
   */
  async status(refresh = false, retry = false): Promise<PublicAccountStatus> {
    const tokens = await this.loadTokens()
    if (tokens === null) {
      if (this.storeUnreadable) return this.view()
      await this.refreshPresence(tokens)
      return this.view()
    }
    // A provider cooldown is authoritative for every caller, including an
    // explicit retry and a refresh-due grant. Nothing upstream runs until it ends.
    if (this.cooling(tokens.accessToken, retry)) return this.view()
    await this.refreshPresence(tokens)
    if (this.reauthorizationRequired && !retry) return this.view()
    if (retry) return this.readUsage(true)
    if (refresh || this.signedIn || this.verifiedGeneration !== this.currentGeneration) {
      if (this.signedIn && this.usageFlight !== undefined && this.usageFlightGeneration === this.currentGeneration) {
        return this.view()
      }
      return this.readUsage(false)
    }
    return this.view()
  }

  /**
   * Start a device grant. A grant already in flight is returned as-is so a
   * double click does not mint a second code.
   */
  async beginLogin(openVerification = false): Promise<PublicAccountStatus> {
    if (this.starting !== undefined) return this.starting
    if (this.pending !== undefined && this.pending.expiresAt > Date.now()) {
      if (openVerification) void this.reader.open(this.pending.verificationUri)
      return this.view()
    }
    const epoch = ++this.loginEpoch
    this.starting = this.startLogin(openVerification, epoch).finally(() => { this.starting = undefined })
    return this.starting
  }

  private async startLogin(openVerification: boolean, epoch: number): Promise<PublicAccountStatus> {
    this.stopPending()
    this.failure = undefined
    const device = await this.reader.startDevice(this.readerConfig())
    if (epoch !== this.loginEpoch) return this.view()
    const controller = new AbortController()
    const pending: PendingGrant = {
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      expiresAt: Date.now() + device.expiresInSeconds * 1000,
      controller,
    }
    this.pending = pending
    if (openVerification) void this.reader.open(device.verificationUri)
    void this.watch(device, pending, controller.signal)
    return this.view()
  }

  cancel(): PublicAccountStatus {
    this.loginEpoch += 1
    this.stopPending()
    this.failure = undefined
    return this.view()
  }

  async refreshUsage(force: boolean): Promise<PublicAccountStatus> {
    const tokens = await this.loadTokens()
    if (tokens !== null && this.cooling(tokens.accessToken, force)) return this.view()
    await this.refreshPresence(tokens)
    return this.readUsage(force)
  }

  /**
   * Read credits at most once per verified credential generation.
   *
   * `usable` is local freshness, not server evidence: a generation this session
   * has not seen accepted is checked here by one authenticated read, which is
   * also what proves an unexpired token has not been revoked. The cache is keyed
   * by the access token that produced it, a slow older read can only commit
   * while it is still the newest request and the store still holds exactly that
   * generation, and a failure never advances the freshness clock.
   */
  private async readUsage(force: boolean): Promise<PublicAccountStatus> {
    const generation = this.currentGeneration
    if (this.usageFlight !== undefined && this.usageFlightGeneration === generation) return this.usageFlight
    if (this.cooling(generation, force)) return this.view()
    const flight = this.readUsageOnce(force, generation)
    this.usageFlight = flight
    this.usageFlightGeneration = generation
    void flight.finally(() => {
      if (this.usageFlight === flight) {
        this.usageFlight = undefined
        this.usageFlightGeneration = ''
      }
    })
    return flight
  }

  private async readUsageOnce(force: boolean, startedFor: string): Promise<PublicAccountStatus> {
    const epoch = ++this.usageEpoch
    const stored = await this.loadTokens()
    if (stored === null) return this.view()
    const generation = stored.accessToken
    // An explicit refusal of this exact generation is re-probed only on demand.
    if (!force && this.deniedGeneration === generation) return this.view()
    const verifying = this.verifiedGeneration !== generation
    if (!force && !verifying && !this.signedIn) return this.view()
    if (!force && !verifying
      && this.usage !== undefined
      && this.usageToken === generation
      && this.clock() - this.usageAt < USAGE_FRESH_MS) {
      return this.view()
    }
    if (this.usageToken !== generation) {
      this.usage = undefined
      this.plan = undefined
      this.issue = undefined
      this.usageFailure = false
    }
    let effective = generation
    try {
      const result = await this.readCreditsWithRefresh()
      effective = result.token
      if (epoch !== this.usageEpoch || this.currentGeneration !== startedFor) return this.view()
      const current = await this.loadTokens()
      // Re-check after the awaited store read: a newer generation may have won.
      if (epoch !== this.usageEpoch || this.currentGeneration !== startedFor) return this.view()
      if (current === null || current.accessToken !== effective) return this.view()
      // A retirement that happened during this same read is authoritative and
      // must not be undone by an earlier success in this call.
      if (this.reauthorizationRequired) return this.view()
      if (!result.accepted) {
        // The credential was not accepted as proof of authorization. Keep a
        // previously verified generation signed in on a temporary failure, but
        // never claim a never-verified one is signed in.
        this.usageFailure = true
        this.issue = 'temporary-unavailable'
        this.deniedGeneration = ''
        this.checkFailed = true
        if (this.verifiedGeneration === effective) {
          this.signedIn = true
        } else {
          this.signedIn = false
        }
        this.scheduleRetry(result.retryAfterMs, effective)
        return this.view()
      }
      // Authoritative: the server accepted this exact generation.
      this.currentGeneration = effective
      this.verifiedGeneration = effective
      this.deniedGeneration = ''
      this.signedIn = true
      this.reauthorizationRequired = false
      this.reauthGeneration = ''
      this.issue = 'refresh-succeeded' === this.issue ? 'refresh-succeeded' : undefined
      if (result.snapshot === null) {
        // Accepted credential, unusable quota payload: signed in, quota unknown.
        // The retry state stays, so a passive poll cannot bypass the backoff.
        this.usageFailure = true
        this.checkFailed = true
        this.issue = 'temporary-unavailable'
        this.scheduleRetry(result.retryAfterMs, effective)
        return this.view()
      }
      this.checkFailed = false
      this.failureCount = 0
      this.nextAttemptAt = 0
      this.providerCooldownUntil = 0
      this.retryAfterMs = undefined
      this.usage = result.snapshot
      this.usageToken = effective
      this.usageAt = this.clock()
      this.usageFailure = false
      this.issue = result.snapshot.remainingPercent <= 0
        ? 'quota-exhausted'
        : this.issue === 'refresh-succeeded' ? 'refresh-succeeded' : undefined
      if (result.snapshot.plan !== null) this.plan = result.snapshot.plan
    } catch (error) {
      if (epoch !== this.usageEpoch || this.currentGeneration !== startedFor) return this.view()
      const latest = await this.loadTokens()
      if (epoch !== this.usageEpoch || this.currentGeneration !== startedFor) return this.view()
      const issue = classifyAccountIssue(error)
      const target = accessDeniedGeneration(error) ?? generation
      if (issue === 'refresh-rejected') {
        // The oauth transaction retires that exact generation. Publish the
        // requirement even when the store is already gone, but never let a
        // stale rejection describe a different generation.
        if (latest === null || latest.accessToken === target) {
          this.issue = issue
          this.signedIn = false
          this.checkFailed = false
          this.reauthorizationRequired = true
          this.reauthGeneration = target
          this.usage = undefined
          this.plan = undefined
          this.usageToken = ''
          this.verifiedGeneration = ''
          this.deniedGeneration = ''
          this.usageFailure = true
        }
        return this.view()
      }
      // A failure says nothing about a generation the store no longer holds.
      if (latest === null || (latest.accessToken !== target && latest.accessToken !== generation)) {
        return this.view()
      }
      this.issue = issue
      this.usageFailure = true
      this.checkFailed = true
      this.scheduleRetry(errorRetryAfterMs(error), generation)
      if (isAccessDenied(error)) {
        // An explicit refusal ends the verified claim for the generation that
        // was actually refused, without deleting the recoverable credential.
        // When a refresh rotated the store, that generation is the rotated one:
        // adopt it as current and drop the refused generation's cached facts.
        this.signedIn = false
        this.verifiedGeneration = ''
        this.deniedGeneration = target
        if (latest.accessToken === target && target !== generation) {
          this.currentGeneration = target
          this.usage = undefined
          this.usageToken = ''
          this.plan = undefined
        }
        return this.view()
      }
      // A transport-only failure keeps a generation that was already verified
      // recoverable; a never-verified generation is not "signed in".
      this.signedIn = this.verifiedGeneration === generation
    }
    return this.view()
  }

  /**
   * Whether this generation must not touch the provider yet.
   * A provider `Retry-After` blocks every caller, including an explicit retry;
   * the ordinary local delay stays bypassable.
   */
  private cooling(generation: string, explicit: boolean): boolean {
    if (this.cooldownGeneration !== generation) return false
    if (this.clock() < this.providerCooldownUntil) return true
    return !explicit && this.checkFailed && this.clock() < this.nextAttemptAt
  }

  private scheduleRetry(retryAfterMs: number | undefined, generation: string): void {
    this.failureCount = Math.min(this.failureCount + 1, 6)
    this.cooldownGeneration = generation
    const local = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (this.failureCount - 1))
    if (retryAfterMs !== undefined) {
      this.retryAfterMs = retryAfterMs
      this.providerCooldownUntil = this.clock() + retryAfterMs
      this.nextAttemptAt = this.providerCooldownUntil
      return
    }
    this.retryAfterMs = undefined
    this.providerCooldownUntil = 0
    this.nextAttemptAt = this.clock() + local
  }

  /**
   * Read credits, telling a refused access token apart from a dead grant.
   *
   * The billing endpoint answers 401/403 (and sometimes HTTP 400
   * `invalid_grant`) for an access token that has simply aged out, so the first
   * refusal forces one refresh and retry. The refused generation travels with
   * that refresh: if another process already rotated the store, the newer token
   * is reused instead of being rotated a second time. The login is retired only
   * when the refresh itself is permanently rejected.
   */
  private async readCreditsWithRefresh(): Promise<CreditRead> {
    const connection = this.connection()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), CREDIT_READ_TIMEOUT_MS)
    const signal = controller.signal
    const read = async (token: string): Promise<CreditReadOutcome> => {
      if (this.reader.readCreditsDetailed !== undefined) {
        return await this.reader.readCreditsDetailed(
          connection.baseURL,
          token,
          connection.clientVersion,
          connection.clientMode,
          signal,
          connection.proxy,
        )
      }
      const snapshot = await this.reader.readCredits(
        connection.baseURL,
        token,
        connection.clientVersion,
        connection.clientMode,
        signal,
        connection.proxy,
      )
      return { snapshot, accepted: snapshot !== null }
    }
    try {
      const token = await this.reader.accessToken(this.readerConfig(), signal)
      try {
        return { ...await read(token), token }
      } catch (error) {
        if (!(error instanceof CreditUnauthorized)) throw error
      }
      let refreshed: string
      try {
        refreshed = await this.reader.refreshAfterUnauthorized(this.readerConfig(), token, signal)
      } catch (error) {
        // Keep the refusal context: the failed refresh alone would look like a
        // transport problem and wrongly preserve a verified claim.
        throw markAccessDenied(error, token)
      }
      this.issue = 'refresh-succeeded'
      // Always retry the resource, even when the refresh returned the same token
      // text: an unchanged string is not proof that the refusal went away (the
      // expiry or refresh token may have changed). A retry denial is a denial.
      try {
        return { ...await read(refreshed), token: refreshed }
      } catch (error) {
        if (!(error instanceof CreditUnauthorized)) throw error
        throw markAccessDenied(error, refreshed)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  dispose(): void {
    this.stopPending()
  }

  private async watch(device: DeviceCode, pending: PendingGrant, signal: AbortSignal): Promise<void> {
    try {
      const granted = await this.reader.pollDevice(this.readerConfig(), device, signal)
      if (signal.aborted || this.pending !== pending) return
      this.pending = undefined
      this.failure = undefined
      this.signedIn = true
      this.reauthorizationRequired = false
      this.reauthGeneration = ''
      this.checkFailed = false
      this.issue = undefined
      // A completed device grant is server evidence for its own generation.
      this.currentGeneration = granted.accessToken
      this.verifiedGeneration = granted.accessToken
      this.usage = undefined
      this.usageToken = ''
      this.usageFailure = false
      try {
        await this.reader.applyDefault(this.ctx)
      } catch {
        // The grant itself succeeded; a default-model write is not the login.
      }
      await this.refreshUsage(true)
    } catch (error) {
      if (this.pending !== pending) return
      this.pending = undefined
      if (signal.aborted) return
      this.failure = error instanceof Error ? publicLoginMessage(error.message) : 'Login failed'
    }
  }

  private stopPending(): void {
    const pending = this.pending
    this.pending = undefined
    pending?.controller.abort()
  }

  private async loadTokens(): Promise<StoredTokens | null> {
    try {
      const tokens = await this.reader.loadTokens(this.readerConfig())
      this.storeUnreadable = false
      return tokens
    } catch {
      // A read error is not proof the file is gone. Keep the last evidence and
      // say the check failed, instead of deleting a login that is still there.
      this.storeUnreadable = true
      this.checkFailed = true
      this.usageFailure = true
      return null
    }
  }

  /**
   * Presence is evidence, not a guess.
   *
   * A usable token is local freshness only. It counts as signed in when this
   * session already saw that exact generation accepted (or after the bounded
   * authenticated read in `status`/`refreshUsage`), which is what catches an
   * unexpired but revoked credential. A refresh-due grant — including an
   * unknown expiry that has a refresh token — is verified by one bounded
   * refresh. An elapsed grant without a refresh grant needs a new
   * authorization, and that state is latched until a login succeeds or the
   * store moves to a different generation.
   */
  private async refreshPresence(tokens: StoredTokens | null): Promise<void> {
    if (tokens === null) {
      this.currentGeneration = ''
      this.verifiedGeneration = ''
      this.signedIn = false
      this.checkFailed = false
      this.usage = undefined
      this.usageToken = ''
      this.plan = undefined
      this.issue = undefined
      this.usageFailure = false
      this.deniedGeneration = ''
      this.nextAttemptAt = 0
      // Keep `reauthorizationRequired`: a missing file does not cancel a
      // retirement the user still has to act on.
      return
    }
    const generation = tokens.accessToken
    if (generation !== this.currentGeneration) {
      // A different credential invalidates every cached fact about the old one.
      // A retirement or denial that belonged to a different generation must not
      // keep the new grant out: the new generation is unproven, not refused.
      if (this.reauthGeneration !== generation) {
        this.reauthorizationRequired = false
        this.reauthGeneration = ''
      }
      if (this.deniedGeneration !== generation) this.deniedGeneration = ''
      this.presenceEpoch += 1
      this.currentGeneration = generation
      this.usage = undefined
      this.usageToken = ''
      this.plan = undefined
      this.issue = undefined
      this.usageFailure = false
      this.checkFailed = false
      this.failureCount = 0
      this.nextAttemptAt = 0
      this.providerCooldownUntil = 0
      this.retryAfterMs = undefined
      if (this.verifiedGeneration !== generation) this.signedIn = false
    }
    const freshness = tokenFreshness(tokens)
    if (freshness === 'expired-unrefreshable') {
      this.signedIn = false
      this.reauthorizationRequired = true
      this.reauthGeneration = generation
      this.usage = undefined
      this.plan = undefined
      return
    }
    if (freshness === 'unverified') {
      // Unknown expiry and no way to ask the server: this needs a new grant,
      // not a retry that can never succeed.
      this.signedIn = false
      this.reauthorizationRequired = true
      this.reauthGeneration = generation
      return
    }
    if (freshness === 'refresh-due') {
      if (this.cooling(generation, false)) return
      if (this.refreshFlight !== undefined && this.refreshFlightGeneration === generation) return
      const epoch = this.presenceEpoch
      const flight = this.refreshDue(generation, epoch)
      this.refreshFlight = flight
      this.refreshFlightGeneration = generation
      void flight.finally(() => {
        if (this.refreshFlight === flight) {
          this.refreshFlight = undefined
          this.refreshFlightGeneration = ''
        }
      })
      await flight
      return
    }
    this.signedIn = this.verifiedGeneration === generation
  }

  /** One bounded refresh for a refresh-due grant, committed only for its generation. */
  private async refreshDue(generation: string, epoch: number): Promise<void> {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), CREDIT_READ_TIMEOUT_MS)
      try {
        const token = await this.reader.accessToken(this.readerConfig(), controller.signal)
        const latest = await this.loadTokens()
        if (epoch !== this.presenceEpoch || latest === null) return
        if (latest.accessToken !== token && latest.accessToken !== generation) return
        if (this.currentGeneration !== generation && this.currentGeneration !== token) return
        // A successful refresh is server evidence for the rotated generation.
        this.currentGeneration = token
        this.verifiedGeneration = token
        this.signedIn = true
        this.checkFailed = false
        this.failureCount = 0
        this.nextAttemptAt = 0
        this.providerCooldownUntil = 0
        this.reauthorizationRequired = false
        this.reauthGeneration = ''
        this.issue = 'refresh-succeeded'
      } catch (error) {
        const latest = await this.loadTokens()
        if (epoch !== this.presenceEpoch || this.currentGeneration !== generation) return
        if (latest !== null && latest.accessToken !== generation) return
        if (classifyAccountIssue(error) === 'refresh-rejected') {
          this.signedIn = false
          this.reauthorizationRequired = true
          this.reauthGeneration = this.currentGeneration
          this.usage = undefined
          this.plan = undefined
          this.verifiedGeneration = ''
        } else {
          this.signedIn = false
          this.checkFailed = true
          this.issue = classifyAccountIssue(error)
          this.scheduleRetry(errorRetryAfterMs(error), this.currentGeneration)
        }
      } finally {
        clearTimeout(timer)
      }
  }

  private view(): PublicAccountStatus {
    // Never render a snapshot as current when the store moved to another token.
    const usage = this.usageToken !== '' && this.usageToken === this.currentGeneration
      ? this.usage
      : undefined
    let phase: AccountPhase
    if (this.reauthorizationRequired) phase = 'signed-out'
    else if (this.storeUnreadable) phase = 'unverified'
    else if (this.currentGeneration === '') phase = 'signed-out'
    else if (this.signedIn) phase = usage === undefined && !this.usageFailure ? 'reading-credit' : 'signed-in'
    else if (this.checkFailed) phase = 'unverified'
    else phase = 'checking'
    const base: PublicAccountStatus = {
      phase,
      ...this.plan === undefined ? {} : { plan: this.plan },
      ...usage === undefined ? {} : {
        remainingPercent: usage.remainingPercent,
        usedPercent: usage.usedPercent,
        usageFetchedAt: usage.fetchedAt,
        ...usage.resetsAt === undefined ? {} : { resetsAt: usage.resetsAt },
        ...usage.period === undefined ? {} : { period: usage.period },
        ...usage.periodStart === undefined ? {} : { periodStart: usage.periodStart },
        ...usage.prepaidCents === undefined ? {} : { prepaidCents: usage.prepaidCents },
        ...usage.monthlyUsedCents === undefined ? {} : { monthlyUsedCents: usage.monthlyUsedCents },
        ...usage.monthlyLimitCents === undefined ? {} : { monthlyLimitCents: usage.monthlyLimitCents },
        ...usage.onDemandUsedCents === undefined ? {} : { onDemandUsedCents: usage.onDemandUsedCents },
        ...usage.onDemandCapCents === undefined ? {} : { onDemandCapCents: usage.onDemandCapCents },
        ...usage.unifiedBilling === undefined ? {} : { unifiedBilling: usage.unifiedBilling },
        ...usage.plan === null ? {} : { plan: usage.plan },
      },
      ...this.usageFailure ? { usageUnavailable: true } : {},
      ...this.reauthorizationRequired ? { reauthorizationRequired: true } : {},
      ...this.retryAfterMs === undefined ? {} : { retryAfterMs: this.retryAfterMs },
      ...this.issue === undefined ? {} : { issue: this.issue },
    }
    if (this.pending !== undefined) {
      return {
        ...base,
        phase: 'waiting',
        userCode: this.pending.userCode,
        verificationUri: this.pending.verificationUri,
        expiresAt: this.pending.expiresAt,
      }
    }
    if (this.failure !== undefined && !this.signedIn) {
      return { ...base, phase: 'error', message: this.failure }
    }
    return base
  }
}

/** Drop endpoint prose that might mention a token, path, or raw OAuth body. */
export function publicLoginMessage(message: string): string {
  if (message.length === 0) return 'Login failed'
  if (/expired/iu.test(message)) return 'The device code expired. Start the login again.'
  if (/cancel/iu.test(message)) return 'Login cancelled'
  if (/access_denied|denied/iu.test(message)) return 'Authorization was declined.'
  return 'Login did not finish. Start it again.'
}

export function createAccountSession(
  ctx: Context | undefined,
  connection: () => { baseURL: string; clientVersion: string; clientMode: string; proxy?: string },
  reader: AccountReader = liveAccountReader(),
  clock: () => number = Date.now,
): AccountSession {
  return new AccountSession(defaultOAuthConfig(), reader, connection, ctx, clock)
}
