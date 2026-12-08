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

export type AccountPhase = 'signed-out' | 'unverified' | 'waiting' | 'signed-in' | 'error'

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
  /** Force one refresh after the provider rejected the current access token. */
  refreshAfterUnauthorized(config: OAuthConfig): Promise<string>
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
    refreshAfterUnauthorized: config => refreshAccessTokenAfterUnauthorized(config),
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
  private signedIn = false
  private unverified = false
  private reauthorizationRequired = false
  private issue: AccountIssue | undefined
  private plan: string | undefined

  constructor(
    private readonly config: OAuthConfig,
    private readonly reader: AccountReader,
    private readonly connection: () => { baseURL: string; clientVersion: string; clientMode: string },
    private readonly ctx: Context | undefined,
  ) {}

  async status(refreshUsage = false): Promise<PublicAccountStatus> {
    const tokens = await this.loadTokens()
    await this.refreshPresence(tokens)
    if (refreshUsage && this.signedIn) await this.readUsage(false)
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
   * Read credits at most once per credential generation.
   *
   * The cache is keyed by the access token it was read with. A slow older read
   * can only commit while it is still the newest request and the store still
   * holds the exact generation that read used; a rotated refresh commits the
   * snapshot read with the *new* token instead of discarding it. A failure never
   * advances the freshness clock, so a stale snapshot ages visibly.
   */
  private async readUsage(force: boolean): Promise<PublicAccountStatus> {
    const epoch = ++this.usageEpoch
    const stored = await this.loadTokens()
    if (!this.signedIn || stored === null) return this.view()
    const generation = stored.accessToken
    if (!force
      && this.usage !== undefined
      && this.usageToken === generation
      && Date.now() - this.usageAt < USAGE_FRESH_MS) {
      return this.view()
    }
    if (this.usageToken !== '' && this.usageToken !== generation) {
      this.usage = undefined
      this.usageFailure = false
    }
    let effective = generation
    try {
      const result = await this.readCreditsWithRefresh(generation)
      effective = result.token
      if (epoch !== this.usageEpoch) return this.view()
      const current = await this.loadTokens()
      // Commit only while the store still holds the generation this read used
      // (the retry's rotated token), or the one it started from. A third
      // generation means a newer login won and this snapshot is stale.
      if (current === null || (current.accessToken !== effective && current.accessToken !== generation)) {
        return this.view()
      }
      if (result.snapshot === null) {
        this.usageFailure = true
        this.issue = 'temporary-unavailable'
        return this.view()
      }
      this.usage = result.snapshot
      this.usageToken = effective
      this.usageAt = Date.now()
      this.usageFailure = false
      this.issue = result.snapshot.remainingPercent <= 0
        ? 'quota-exhausted'
        : this.issue === 'refresh-succeeded' ? 'refresh-succeeded' : undefined
      if (result.snapshot.plan !== null) this.plan = result.snapshot.plan
    } catch (error) {
      if (epoch !== this.usageEpoch) return this.view()
      const issue = classifyAccountIssue(error)
      this.issue = issue
      this.usageFailure = true
      // A billing refusal only means this access token was refused; the
      // credential is retired inside the oauth transaction (never here), so the
      // session only reflects the resulting state.
      if (issue === 'refresh-rejected') {
        this.signedIn = false
        this.reauthorizationRequired = true
        this.usage = undefined
      }
    }
    return this.view()
  }

  /**
   * Read credits, telling an expired access token apart from a dead grant.
   *
   * The billing endpoint answers 401/403 (and sometimes HTTP 400
   * `invalid_grant`) for an access token that has simply aged out, so the
   * first refusal must force one refresh and retry. The login is retired only
   * when that refresh is itself rejected, which is the state a token left by
   * an older version reaches and cannot recover from.
   */
  private async readCreditsWithRefresh(generation: string): Promise<CreditRead> {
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
    const refreshed = await this.reader.refreshAfterUnauthorized(this.config)
    if (refreshed === generation) return { snapshot: null, token: refreshed }
    this.issue = 'refresh-succeeded'
    // The retry is read with the new access token and reported with it, so the
    // snapshot is committed against the generation that actually produced it.
    return { snapshot: await read(refreshed), token: refreshed }
  }

  dispose(): void {
    this.stopPending()
  }

  private async watch(device: DeviceCode, pending: PendingGrant, signal: AbortSignal): Promise<void> {
    try {
      await this.reader.pollDevice(this.config, device, signal)
      if (signal.aborted || this.pending !== pending) return
      this.pending = undefined
      this.failure = undefined
      this.signedIn = true
      this.reauthorizationRequired = false
      this.unverified = false
      this.issue = undefined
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
   * A usable token (unexpired, outside the skew, or unexpired without a refresh
   * grant) is enough. A refresh-due grant — including an unknown expiry that has
   * a refresh token — is verified by one bounded refresh; a failure cannot claim
   * "signed in". An elapsed grant without a refresh token needs a new
   * authorization, and that state is latched until a login succeeds.
   */
  private async refreshPresence(tokens: StoredTokens | null): Promise<void> {
    if (tokens === null) {
      this.signedIn = false
      this.unverified = false
      this.usage = undefined
      this.plan = undefined
      return
    }
    const freshness = tokenFreshness(tokens)
    this.unverified = freshness === 'unverified'
    if (freshness === 'expired-unrefreshable') {
      this.signedIn = false
      this.reauthorizationRequired = true
      this.usage = undefined
      this.plan = undefined
      return
    }
    if (freshness === 'usable') {
      this.signedIn = true
      this.reauthorizationRequired = false
      return
    }
    try {
      await this.reader.accessToken(this.config)
      this.signedIn = true
      this.reauthorizationRequired = false
      this.issue = 'refresh-succeeded'
    } catch (error) {
      if (classifyAccountIssue(error) === 'refresh-rejected') {
        this.signedIn = false
        this.reauthorizationRequired = true
        this.usage = undefined
        this.plan = undefined
      } else {
        // No server evidence: report "unverified", never "signed in".
        this.signedIn = false
        this.unverified = true
        this.issue = classifyAccountIssue(error)
      }
    }
  }

  private view(): PublicAccountStatus {
    const usage = this.usage
    const base: PublicAccountStatus = {
      phase: this.unverified ? 'unverified' : 'signed-out',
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

