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
  discardRejectedTokens,
  getAccessToken,
  grokClientHeaders,
  loadStoredTokens,
  refreshAccessTokenAfterUnauthorized,
  refreshGrantRejected,
  pollDeviceAuth,
  proxyDispatcher,
  startDeviceAuth,
} from './oauth.js'
import { tokenFreshness } from './oauth.js'
import type { DeviceCode, OAuthConfig, StoredTokens } from './oauth.js'
import { OAuthOperationError, refreshGrantPermanentlyRejected } from './errors.js'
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
  /** Drop a refresh grant the authorization server permanently rejected. */
  discardRejected?: (config: OAuthConfig) => Promise<void>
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
    discardRejected: config => discardRejectedTokens(config),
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

function rejectedGrantResponse(status: number, body: string): boolean {
  void status
  void body
  return false
}

async function readJson(response: { ok: boolean; status: number; json(): Promise<unknown> }): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

/**
 * Read remaining credits. A 401 means the token was refused; anything else
 * (including an unexpected body) is reported as unavailable by the caller.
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
  private usageToken = ''
  private usageAt = 0
  private usageFailure = false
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
    await this.refreshPresence()
    if (refreshUsage && this.signedIn) await this.refreshUsage(false)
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
    await this.refreshPresence()
    if (!this.signedIn) return this.view()
    if (!force && this.usage !== undefined && Date.now() - this.usageAt < USAGE_FRESH_MS) return this.view()
    let generation = ''
    try {
      const stored = await this.reader.loadTokens(this.config)
      generation = stored?.accessToken ?? ''
      const snapshot = await this.readCreditsWithRefresh(stored, generation)
      const current = await this.reader.loadTokens(this.config)
      if ((current?.accessToken ?? '') !== generation) return this.view()
      this.usageAt = Date.now()
      if (snapshot === null) {
        this.usageFailure = true
        this.issue = 'temporary-unavailable'
      } else {
        this.usage = snapshot
        this.usageToken = stored?.accessToken ?? ''
        this.usageFailure = false
        this.issue = snapshot.remainingPercent <= 0
          ? 'quota-exhausted'
          : this.issue === 'refresh-succeeded' ? 'refresh-succeeded' : undefined
        if (snapshot.plan !== null) this.plan = snapshot.plan
      }
    } catch (error) {
      const failedGeneration = generation
      this.usageAt = Date.now()
      this.usageFailure = true
      const issue = classifyAccountIssue(error)
      this.issue = issue
      // A billing 401 only means this access token was refused. Retire the
      // login solely when the forced refresh itself was permanently rejected.
      if (issue === 'refresh-rejected') await this.retireRejectedGrant(failedGeneration)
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
  private async readCreditsWithRefresh(stored: StoredTokens | null, generation: string): Promise<CreditSnapshot | null> {
    const connection = this.connection()
    const read = async (token: string): Promise<CreditSnapshot | null> => await this.reader.readCredits(
      connection.baseURL,
      token,
      connection.clientVersion,
      connection.clientMode,
    )
    let token = ''
    try {
      token = await this.reader.accessToken(this.config)
    } catch (error) {
      if (classifyAccountIssue(error) === 'refresh-rejected') throw error
      throw error
    }
    if (stored !== null && this.usageToken !== '' && this.usageToken !== stored.accessToken) {
      this.usage = undefined
      this.usageFailure = false
    }
    try {
      return await read(token)
    } catch (error) {
      if (!(error instanceof CreditUnauthorized)) throw error
    }
    const refreshed = await this.reader.refreshAfterUnauthorized(this.config)
    if (refreshed === generation) return null
    this.issue = 'refresh-succeeded'
    return await read(refreshed)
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
      this.usage = undefined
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

  private async refreshPresence(): Promise<void> {
    try {
      const tokens = await this.reader.loadTokens(this.config)
      const freshness = tokens === null ? 'signed-out' : tokenFreshness(tokens)
      this.signedIn = freshness === 'usable' || (freshness === 'refresh-due' && !this.reauthorizationRequired)
      this.unverified = freshness === 'unverified'
      this.reauthorizationRequired = freshness === 'expired-unrefreshable'
      if (!this.signedIn) {
        this.usage = undefined
        this.plan = undefined
      }
    } catch {
      this.signedIn = false
    }
  }

  /** A dead refresh grant must not keep the UI signed in or hide the login. */
  private async retireRejectedGrant(generation: string): Promise<void> {
    const current = await this.reader.loadTokens(this.config)
    if (current !== null && current.accessToken !== generation) return
    try {
      await this.reader.discardRejected?.(this.config)
    } catch {
      // The file may be locked or absent; the UI still has to offer a new grant.
    }
    this.signedIn = false
    this.reauthorizationRequired = true
    this.usage = undefined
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
