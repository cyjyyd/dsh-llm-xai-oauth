/**
 * Public SuperGrok account surface for the Desktop and Web UI.
 *
 * The client never sees access or refresh tokens, the device code, or the
 * auth file path. Login is a user click: the Host starts the device grant,
 * the page shows the user code and verification URL, and polling finishes
 * the grant. Starting a login is not an agent tool — it grants authority.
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

export type AccountPhase = 'signed-out' | 'unverified' | 'checking' | 'waiting' | 'signed-in' | 'error'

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
  /** Set when credits could not be read but the account is otherwise signed in. */
  usageUnavailable?: boolean
  /** The saved grant was rejected, so the page must start a new authorization. */
  reauthorizationRequired?: boolean
  /** Public classification of the latest refresh or credit read. */
  issue?: AccountIssue
}

export interface AccountReader {
  loadTokens(config: OAuthConfig): Promise<StoredTokens | null>
  accessToken(config: OAuthConfig): Promise<string>
  /** Force one refresh after the provider rejected this exact access token. */
  refreshAfterUnauthorized(config: OAuthConfig, rejectedAccessToken?: string): Promise<string>
  startDevice(config: OAuthConfig, signal?: AbortSignal): Promise<DeviceCode>
  pollDevice(config: OAuthConfig, device: DeviceCode, signal?: AbortSignal): Promise<StoredTokens>
  open(url: string): Promise<boolean>
  /** Persist Grok as the harness default after a grant completes. */
  applyDefault(ctx: Context | undefined): Promise<unknown>
  readCredits(baseURL: string, token: string, clientVersion: string, clientMode: string, signal?: AbortSignal): Promise<CreditSnapshot | null>
}

export function liveAccountReader(): AccountReader {
  return {
    loadTokens: config => loadStoredTokens(config),
    accessToken: config => getAccessToken(config),
    refreshAfterUnauthorized: (config, rejectedAccessToken) => refreshAccessTokenAfterUnauthorized(config, rejectedAccessToken),
    startDevice: (config, signal) => startDeviceAuth(config, signal),
    pollDevice: (config, device, signal) => pollDeviceAuth(config, device, signal),
    open: url => openBrowser(url),
    applyDefault: ctx => applyDshDefaultModel(ctx),
    readCredits: (baseURL, token, clientVersion, clientMode, signal) =>
      readCreditSnapshot(baseURL, token, clientVersion, clientMode, signal),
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
): Promise<CreditSnapshot | null> {
  const dispatcher = proxyDispatcher()
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/json',
    'x-xai-token-auth': 'xai-grok-cli',
    ...grokClientHeaders(clientVersion, clientMode),
  }
  const init = {
    method: 'GET' as const,
    headers,
    signal,
    ...dispatcher === undefined ? {} : { dispatcher },
  }
  const billing = await undiciFetch(billingUrl(baseURL), init)
  if (billing.status === 401 || billing.status === 403) {
    throw new CreditUnauthorized()
  }
  if (!billing.ok) {
    const body = await readBody(billing)
    if (rejectedGrantResponse(billing.status, body)) throw new CreditUnauthorized(body)
    return null
  }
  const billingBody = await readJson(billing)
  let userBody: unknown = null
  try {
    const user = await undiciFetch(userUrl(baseURL), init)
    if (user.ok) userBody = await readJson(user)
  } catch {
    userBody = null
  }
  const parsed = snapshotFromPayloads(billingBody, userBody)
  return parsed.ok ? parsed.snapshot : null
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

interface CreditRead {
  snapshot: CreditSnapshot | null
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
  private unverified = false
  /** Access token currently in the store; a switch invalidates cached state. */
  private currentGeneration = ''
  /** Access token the authorization server last accepted in this session. */
  private verifiedGeneration = ''
  /** Generation an explicit refusal already invalidated; retried on demand only. */
  private deniedGeneration = ''
  private reauthorizationRequired = false
  private issue: AccountIssue | undefined
  private plan: string | undefined

  constructor(
    private readonly config: OAuthConfig,
    private readonly reader: AccountReader,
    private readonly connection: () => { baseURL: string; clientVersion: string; clientMode: string },
    private readonly ctx: Context | undefined,
  ) {}

  /**
   * The public state a passive poll may render without starting another read.
   * An in-flight verification stays `checking` instead of looking signed out.
   */
  async preview(): Promise<PublicAccountStatus> {
    return this.view()
  }

  async status(refreshUsage = false): Promise<PublicAccountStatus> {
    const tokens = await this.loadTokens()
    await this.refreshPresence(tokens)
    if (refreshUsage && this.signedIn) {
      await this.readUsage(false)
    } else if (this.currentGeneration !== '' && this.verifiedGeneration !== this.currentGeneration) {
      // One authenticated read is the bounded check for a generation this
      // session has not seen accepted yet. It never forces a refresh.
      await this.readUsage(false)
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
    const device = await this.reader.startDevice(this.config)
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
    const stored = await this.loadTokens()
    if (stored !== null
      && this.usageFlight !== undefined
      && this.usageFlightGeneration === stored.accessToken
      && !force) {
      return this.usageFlight
    }
    const flight = this.readUsageOnce(force)
    if (stored !== null) {
      this.usageFlight = flight
      this.usageFlightGeneration = stored.accessToken
      void flight.finally(() => {
        if (this.usageFlight === flight) {
          this.usageFlight = undefined
          this.usageFlightGeneration = ''
        }
      })
    }
    return flight
  }

  private async readUsageOnce(force: boolean): Promise<PublicAccountStatus> {
    const epoch = ++this.usageEpoch
    const stored = await this.loadTokens()
    if (stored === null) return this.view()
    const generation = stored.accessToken
    const verifying = this.verifiedGeneration !== generation
    if (verifying && !force && this.deniedGeneration === generation) return this.view()
    if (!verifying && !this.signedIn) return this.view()
    if (!force && !verifying
      && this.usage !== undefined
      && this.usageToken === generation
      && Date.now() - this.usageAt < USAGE_FRESH_MS) {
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
      if (epoch !== this.usageEpoch) return this.view()
      const current = await this.loadTokens()
      // Commit only while the newest request still sees exactly the generation
      // this read used; a third generation means a newer login won.
      if (current === null || current.accessToken !== effective) return this.view()
      // A refusal during this same read already published the authoritative state.
      // The first billing response in that call must not be committed afterwards.
      if (this.issue === 'refresh-rejected' || this.reauthorizationRequired) return this.view()
      if (result.snapshot === null) {
        this.usageFailure = true
        this.issue = 'temporary-unavailable'
        return this.view()
      }
      this.usage = result.snapshot
      this.usageToken = effective
      this.currentGeneration = effective
      this.verifiedGeneration = effective
      this.deniedGeneration = ''
      this.signedIn = true
      this.unverified = false
      this.reauthorizationRequired = false
      this.usageAt = Date.now()
      this.usageFailure = false
      this.issue = result.snapshot.remainingPercent <= 0
        ? 'quota-exhausted'
        : this.issue === 'refresh-succeeded' ? 'refresh-succeeded' : undefined
      if (result.snapshot.plan !== null) this.plan = result.snapshot.plan
    } catch (error) {
      if (epoch !== this.usageEpoch) return this.view()
      const latest = await this.loadTokens()
      const issue = classifyAccountIssue(error)
      const target = accessDeniedGeneration(error) ?? generation
      if (issue === 'refresh-rejected') {
        // The oauth transaction retires that exact generation. Publish the
        // requirement even when the store is already gone, but never let a
        // stale rejection describe a different generation.
        if (latest === null || latest.accessToken === target) {
          this.issue = issue
          this.signedIn = false
          this.unverified = false
          this.reauthorizationRequired = true
          this.usage = undefined
          this.plan = undefined
          this.usageToken = ''
          this.verifiedGeneration = ''
          this.deniedGeneration = ''
        }
        this.usageFailure = true
        return this.view()
      }
      // A failure says nothing about a generation the store no longer holds.
      if (latest === null || (latest.accessToken !== target && latest.accessToken !== generation)) {
        return this.view()
      }
      this.issue = issue
      this.usageFailure = true
      if (isAccessDenied(error)) {
        // An explicit refusal ends the verified claim for the generation that
        // was actually refused, without deleting the recoverable credential.
        // When a refresh rotated the store, that generation is the rotated one:
        // adopt it as current and drop the refused generation's cached facts.
        this.signedIn = false
        this.unverified = true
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
      if (this.verifiedGeneration === generation) {
        this.signedIn = true
      } else {
        this.signedIn = false
        this.unverified = true
      }
    }
    return this.view()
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
    const read = async (token: string): Promise<CreditSnapshot | null> => await this.reader.readCredits(
      connection.baseURL,
      token,
      connection.clientVersion,
      connection.clientMode,
    )
    const token = await this.reader.accessToken(this.config)
    try {
      return { snapshot: await read(token), token }
    } catch (error) {
      if (!(error instanceof CreditUnauthorized)) throw error
    }
    let refreshed: string
    try {
      refreshed = await this.reader.refreshAfterUnauthorized(this.config, token)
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
      return { snapshot: await read(refreshed), token: refreshed }
    } catch (error) {
      if (!(error instanceof CreditUnauthorized)) throw error
      throw markAccessDenied(error, refreshed)
    }
  }
  dispose(): void {
    this.stopPending()
  }

  private async watch(device: DeviceCode, pending: PendingGrant, signal: AbortSignal): Promise<void> {
    try {
      const granted = await this.reader.pollDevice(this.config, device, signal)
      if (signal.aborted || this.pending !== pending) return
      this.pending = undefined
      this.failure = undefined
      this.signedIn = true
      this.reauthorizationRequired = false
      this.unverified = false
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
      return await this.reader.loadTokens(this.config)
    } catch {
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
   * authorization, and that state is latched until a login succeeds.
   */
  private async refreshPresence(tokens: StoredTokens | null): Promise<void> {
    if (tokens === null) {
      this.currentGeneration = ''
      this.verifiedGeneration = ''
      this.signedIn = false
      this.unverified = false
      this.usage = undefined
      this.usageToken = ''
      this.plan = undefined
      this.issue = undefined
      this.usageFailure = false
      // Keep `reauthorizationRequired`: a missing file does not cancel a
      // retirement the user still has to act on.
      return
    }
    const generation = tokens.accessToken
    if (generation !== this.currentGeneration) {
      // A different credential invalidates every cached fact about the old one,
      // but a denial marker for the generation the store just moved to stays
      // (otherwise the next poll would re-probe an already refused token).
      if (this.deniedGeneration !== generation) this.deniedGeneration = ''
      this.currentGeneration = generation
      this.usage = undefined
      this.usageToken = ''
      this.plan = undefined
      this.issue = undefined
      this.usageFailure = false
    }
    const freshness = tokenFreshness(tokens)
    if (freshness === 'expired-unrefreshable') {
      this.signedIn = false
      this.unverified = false
      this.reauthorizationRequired = true
      this.usage = undefined
      this.plan = undefined
      return
    }
    if (freshness === 'unverified') {
      this.signedIn = false
      this.unverified = true
      return
    }
    if (freshness === 'refresh-due') {
      try {
        const token = await this.reader.accessToken(this.config)
        // A successful refresh is server evidence for the rotated generation.
        this.currentGeneration = token
        this.verifiedGeneration = token
        this.signedIn = true
        this.unverified = false
        this.reauthorizationRequired = false
        this.issue = 'refresh-succeeded'
      } catch (error) {
        if (classifyAccountIssue(error) === 'refresh-rejected') {
          this.signedIn = false
          this.unverified = false
          this.reauthorizationRequired = true
          this.usage = undefined
          this.plan = undefined
          this.verifiedGeneration = ''
        } else {
          this.signedIn = false
          this.unverified = true
          this.issue = classifyAccountIssue(error)
        }
      }
      return
    }
    this.signedIn = this.verifiedGeneration === generation
    this.unverified = !this.signedIn
  }
  private view(): PublicAccountStatus {
    // Never render a snapshot as current when the store moved to another token.
    const usage = this.usageToken !== '' && this.usageToken === this.currentGeneration
      ? this.usage
      : undefined
    const base: PublicAccountStatus = {
      phase: this.reauthorizationRequired
        ? 'signed-out'
        : this.unverified
          ? (this.usageFlight !== undefined && this.usageFlightGeneration === this.currentGeneration ? 'checking' : 'unverified')
          : 'signed-out',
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
    if (this.signedIn) return { ...base, phase: 'signed-in' }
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
  connection: () => { baseURL: string; clientVersion: string; clientMode: string },
  reader: AccountReader = liveAccountReader(),
): AccountSession {
  return new AccountSession(defaultOAuthConfig(), reader, connection, ctx)
}

