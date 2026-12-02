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
  pollDeviceAuth,
  proxyDispatcher,
  startDeviceAuth,
} from './oauth.js'
import type { DeviceCode, OAuthConfig, StoredTokens } from './oauth.js'
import { billingUrl, snapshotFromPayloads, userUrl } from './usage.js'
import type { CreditSnapshot } from './usage.js'

export type AccountPhase = 'signed-out' | 'waiting' | 'signed-in' | 'error'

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
  /** Set when credits could not be read but the account is otherwise signed in. */
  usageUnavailable?: boolean
}

export interface AccountReader {
  loadTokens(config: OAuthConfig): Promise<StoredTokens | null>
  accessToken(config: OAuthConfig): Promise<string>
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
    startDevice: (config, signal) => startDeviceAuth(config, signal),
    pollDevice: (config, device, signal) => pollDeviceAuth(config, device, signal),
    open: url => openBrowser(url),
    applyDefault: ctx => applyDshDefaultModel(ctx),
    readCredits: (baseURL, token, clientVersion, clientMode, signal) =>
      readCreditSnapshot(baseURL, token, clientVersion, clientMode, signal),
  }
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
  if (!billing.ok) return null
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
  constructor() {
    super('xAI billing refused the access token')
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
  private failure: string | undefined
  private usage: CreditSnapshot | undefined
  private usageAt = 0
  private usageFailure = false
  private signedIn = false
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
    if (this.pending !== undefined && this.pending.expiresAt > Date.now()) {
      if (openVerification) void this.reader.open(this.pending.verificationUri)
      return this.view()
    }
    this.stopPending()
    this.failure = undefined
    const device = await this.reader.startDevice(this.config)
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
    this.stopPending()
    this.failure = undefined
    return this.view()
  }

  async refreshUsage(force: boolean): Promise<PublicAccountStatus> {
    await this.refreshPresence()
    if (!this.signedIn) return this.view()
    if (!force && this.usage !== undefined && Date.now() - this.usageAt < USAGE_FRESH_MS) return this.view()
    try {
      const token = await this.reader.accessToken(this.config)
      const connection = this.connection()
      const snapshot = await this.reader.readCredits(
        connection.baseURL,
        token,
        connection.clientVersion,
        connection.clientMode,
      )
      this.usageAt = Date.now()
      if (snapshot === null) {
        this.usageFailure = true
      } else {
        this.usage = snapshot
        this.usageFailure = false
        if (snapshot.plan !== null) this.plan = snapshot.plan
      }
    } catch (error) {
      this.usageAt = Date.now()
      this.usageFailure = true
      if (error instanceof CreditUnauthorized) this.signedIn = false
    }
    return this.view()
  }

  dispose(): void {
    this.stopPending()
  }

  private async watch(device: DeviceCode, pending: PendingGrant, signal: AbortSignal): Promise<void> {
    try {
      await this.reader.pollDevice(this.config, device, signal)
      if (this.pending !== pending) return
      this.pending = undefined
      this.failure = undefined
      this.signedIn = true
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
      this.signedIn = tokens !== null
    } catch {
      this.signedIn = false
    }
  }

  private view(): PublicAccountStatus {
    const usage = this.usage
    const base: PublicAccountStatus = {
      phase: 'signed-out',
      ...this.plan === undefined ? {} : { plan: this.plan },
      ...usage === undefined ? {} : {
        remainingPercent: usage.remainingPercent,
        usedPercent: usage.usedPercent,
        usageFetchedAt: usage.fetchedAt,
        ...usage.plan === null ? {} : { plan: usage.plan },
      },
      ...this.usageFailure ? { usageUnavailable: true } : {},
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
