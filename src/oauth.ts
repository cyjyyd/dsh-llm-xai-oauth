/**
 * Load and refresh the machine's xAI OAuth tokens.
 *
 * Token files follow grok-bridge / official Grok CLI:
 *   ~/.grok-bridge/auth.json
 *   ~/.grok/auth.json
 *
 * At plugin start the bootstrap also walks a small set of home/config
 * locations. Refresh uses the same client id and token endpoint as
 * grok-bridge, so an existing SuperGrok / X Premium login works without a
 * second browser dance.
 *
 * Every write to the token store happens inside one non-reentrant
 * cross-process transaction (`withStoreLock`). The lock is owner-identified:
 * a live owner is never stolen, a dead owner is reaped only after its exact
 * lock is proved dead and re-read, and release only removes the caller's own
 * lock. Nothing here decides "stale" from age alone.
 */
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readFileSync } from 'node:fs'
import { link, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { ProxyAgent, fetch as undiciFetch } from 'undici'
import { searchLocalTokens } from './discover.js'
import { OAuthOperationError, isPermanentRefreshRejection, providerCode, retryAfterMsFromHeader } from './errors.js'
import { normalizeTokens } from './tokens.js'
import type { OAuthConfig, StoredTokens } from './tokens.js'
export type { OAuthConfig, StoredTokens } from './tokens.js'
export { normalizeTokens } from './tokens.js'

export const DEFAULT_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828'
export const DEFAULT_SCOPE = 'openid profile email offline_access grok-cli:access api:access'
export const DEFAULT_AUTH_BASE = 'https://auth.x.ai'
export const DEFAULT_TOKEN_PATH = '/oauth2/token'
export const DEFAULT_DEVICE_CODE_PATH = '/oauth2/device/code'
export const DEFAULT_UPSTREAM_BASE = 'https://cli-chat-proxy.grok.com/v1'
export const DEFAULT_API_BASE = 'https://api.x.ai/v1'
/**
 * Grok CLI version advertised as `x-grok-client-version`.
 *
 * cli-chat-proxy.grok.com answers HTTP 426 when this is below its floor
 * (observed: 1.0.13, "Your Grok CLI version (1.0.0) is outdated"). The pin
 * tracks the stable release at https://x.ai/cli/stable (1.0.98 on 2026-12-02).
 * `GROK_CLIENT_VERSION` and the plugin's `clientVersion` config still override it.
 */
export const DEFAULT_CLIENT_VERSION = '1.0.98'
/** Lowest `x-grok-client-version` known to pass the chat-proxy version gate. */
export const MIN_CLIENT_VERSION = '1.0.13'
export const DEFAULT_CLIENT_MODE = 'cli'
export const REFRESH_SKEW_MS = 5 * 60 * 1000
const DEFAULT_TOKEN_LIFETIME_SECONDS = 3600
/** How often the independent refresher re-reads the token file. */
export const REFRESH_DAEMON_POLL_MS = 60 * 1000

export interface AccessToken {
  accessToken: string
  mode: 'oauth'
}

/** One store's single in-flight refresh, so one process never queues itself. */
const inflightByStore = new Map<string, Promise<StoredTokens>>()
/**
 * Same-process callers of one store queue behind each other. Independence is
 * proved by async context, not by a bare key: only a call made *inside* the
 * running transaction is true recursion.
 */
const insideStoreTransaction = new AsyncLocalStorage<string>()
const localGates = new Map<string, LocalGate>()

/** How long a waiter may block on the store lock before it reports a conflict. */
const STORE_LOCK_WAIT_MS = 30_000
/** Poll interval while another live process owns the store lock. */
const STORE_LOCK_POLL_MS = 40

/** Filename (inside the auth directory) remembering grants the server rejected. */
const REJECTED_FILENAME = 'rejected-tokens.json'

function rejectedFile(config: OAuthConfig): string {
  return join(dirname(config.authFile), REJECTED_FILENAME)
}

function tokenDigest(value: string): string {
  return createHash('sha256').update(`dsh-xai-oauth:${value}`).digest('hex').slice(0, 32)
}

/**
 * Digests of grants the authorization server permanently rejected.
 *
 * Without this record a deleted token file is not enough: the local search
 * walks several grok-bridge / Grok CLI locations and would adopt the same
 * dead token again, which is how a stale token kept blocking re-authorization.
 */
async function loadRejectedDigests(config: OAuthConfig): Promise<string[]> {
  const raw = await readJson(rejectedFile(config))
  const list = Array.isArray(raw?.rejected) ? raw.rejected : []
  return list.filter((entry): entry is string => typeof entry === 'string')
}

/** True when this exact token pair was already rejected and can never work again. */
export async function tokenWasRejected(config: OAuthConfig, tokens: StoredTokens): Promise<boolean> {
  const digests = new Set(await loadRejectedDigests(config))
  if (digests.size === 0) return false
  if (digests.has(tokenDigest(tokens.accessToken))) return true
  return tokens.refreshToken !== null && digests.has(tokenDigest(tokens.refreshToken))
}

/** Record both token digests. Assumes the store transaction is held. */
async function rememberRejectedLocked(config: OAuthConfig, tokens: StoredTokens): Promise<void> {
  const digests = (await loadRejectedDigests(config)).filter(digest =>
    digest !== tokenDigest(tokens.accessToken)
    && digest !== (tokens.refreshToken === null ? undefined : tokenDigest(tokens.refreshToken)))
  digests.push(tokenDigest(tokens.accessToken))
  if (tokens.refreshToken !== null) digests.push(tokenDigest(tokens.refreshToken))
  // Digests are 32 hex characters, so retaining every rejected grant stays
  // small. Dropping the oldest would let that exact login be adopted again.
  const kept = digests
  await mkdir(dirname(rejectedFile(config)), { recursive: true, mode: 0o700 })
  const temporary = `${rejectedFile(config)}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify({ rejected: kept }, null, 2)}\n`, { mode: 0o600 })
  try {
    await rename(temporary, rejectedFile(config))
  } catch (error: unknown) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function rememberRejectedTokens(config: OAuthConfig, tokens: StoredTokens): Promise<void> {
  await withStoreLock(config, undefined, () => rememberRejectedLocked(config, tokens))
}

export function defaultOAuthConfig(): OAuthConfig {
  const home = homedir()
  const env = process.env
  const configDir = join(home, '.grok-bridge')
  const fileCfg = readJsonSync(join(configDir, 'config.json')) ?? {}
  return {
    authBase: env.GROK_OAUTH_BASE || stringField(fileCfg, 'authBase') || DEFAULT_AUTH_BASE,
    tokenPath: env.GROK_OAUTH_TOKEN_PATH || stringField(fileCfg, 'tokenPath') || DEFAULT_TOKEN_PATH,
    deviceCodePath: env.GROK_OAUTH_DEVICE_PATH || stringField(fileCfg, 'deviceCodePath') || DEFAULT_DEVICE_CODE_PATH,
    clientId: env.GROK_OAUTH_CLIENT_ID || stringField(fileCfg, 'clientId') || DEFAULT_CLIENT_ID,
    scope: env.GROK_OAUTH_SCOPE || stringField(fileCfg, 'scope') || DEFAULT_SCOPE,
    authFile: join(configDir, 'auth.json'),
    grokCliAuthFile: join(home, '.grok', 'auth.json'),
    configFile: join(configDir, 'config.json'),
  }
}

function stringField(value: Record<string, unknown>, key: string): string | undefined {
  const field = value[key]
  return typeof field === 'string' && field.length > 0 ? field : undefined
}

function readJsonSync(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

export async function loadCanonicalTokens(config: OAuthConfig): Promise<StoredTokens | null> {
  const own = normalizeTokens(await readJson(config.authFile), 'grok-bridge')
  if (own !== null) return own
  return normalizeTokens(await readJson(config.grokCliAuthFile), 'grok-cli')
}

/**
 * The identity of one credential generation: the access token, the refresh
 * token it came with, and the OIDC client that issued it. A write or a
 * retirement is only allowed while the store still holds exactly this triple.
 */
export interface TokenGeneration {
  accessToken?: string
  refreshToken?: string | null
  clientId?: string | null
}

function generationOf(tokens: StoredTokens): TokenGeneration {
  return {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    clientId: tokens.clientId,
  }
}

/** Fields that are present in `expected` must match; absent ones are ignored. */
function generationMatches(current: StoredTokens | null, expected: TokenGeneration): boolean {
  if (current === null) return false
  if (expected.accessToken !== undefined && current.accessToken !== expected.accessToken) return false
  if (expected.refreshToken !== undefined && current.refreshToken !== expected.refreshToken) return false
  if (expected.clientId !== undefined && current.clientId !== expected.clientId) return false
  return true
}

export async function adoptTokens(
  config: OAuthConfig,
  tokens: StoredTokens,
): Promise<StoredTokens> {
  return withStoreLock(config, undefined, () => persistTokens(config, {
    access_token: tokens.accessToken,
    ...tokens.refreshToken === null ? {} : { refresh_token: tokens.refreshToken },
    expires_at: tokens.expiresAt,
  }, {
    previousRefreshToken: tokens.refreshToken,
    clientId: tokens.clientId,
    expected: generationOf(tokens),
    // Adoption legitimately starts from an empty canonical slot, and may
    // replace a slot that still holds the rejected grant.
    allowMissingCanonical: true,
    allowRejectedCurrent: true,
  }))
}

/**
 * A refresh grant the authorization server has permanently rejected.
 * The saved refresh token can never authorize again, so keeping the file
 * makes every later login reuse it instead of starting a device grant.
 */
export function refreshGrantRejected(error: unknown): boolean {
  return isPermanentRefreshRejection(error)
}

/** Remove one stale auth file. A missing file is already the desired state. */
export async function discardAuthFile(path: string): Promise<void> {
  await rm(path, { force: true })
}

/**
 * Retire the grant that was rejected, but only if the store still holds that
 * exact generation. The rejection record is written before the file is
 * removed, so a failed record keeps the credential (and the retry path) alive
 * instead of deleting evidence.
 *
 * Returns true when this call retired the store.
 */
export async function retireRejectedGrant(config: OAuthConfig, expected: TokenGeneration): Promise<boolean> {
  return withStoreLock(config, undefined, () => retireLocked(config, expected))
}

/** Assumes the store transaction is held. */
async function retireLocked(config: OAuthConfig, expected: TokenGeneration): Promise<boolean> {
  const current = await loadCanonicalTokens(config)
  if (current === null || !generationMatches(current, expected)) return false
  await rememberRejectedLocked(config, current)
  // The Grok CLI file belongs to another program. Remember the rejected digest,
  // but never delete that external credential.
  await discardAuthFile(config.authFile)
  return true
}

interface TokenResponse {
  access_token: string
  refresh_token?: string
  expires_in?: number
  expires_at?: number | null
}

interface PersistOptions {
  previousRefreshToken?: string | null
  clientId?: string | null
  expected?: TokenGeneration
  allowMissingCanonical?: boolean
  /** Adoption may replace a canonical slot that holds a rejected grant. */
  allowRejectedCurrent?: boolean
  signal?: AbortSignal
}

/** Write one token record. Assumes the store transaction is held. */
async function persistTokens(
  config: OAuthConfig,
  tokenResponse: TokenResponse,
  options: PersistOptions = {},
): Promise<StoredTokens> {
  if (options.expected !== undefined) {
    const current = await loadCanonicalTokens(config)
    if (current === null) {
      // A refresh must never resurrect a grant that was retired or replaced
      // while its HTTP request was in flight.
      if (options.allowMissingCanonical !== true) throw missingTokenError()
    } else if (!generationMatches(current, options.expected)
      && !(options.allowRejectedCurrent === true && await tokenWasRejected(config, current))) {
      // A live newer generation wins. A rejected one is dead, not newer: an
      // adoption may replace it, but a refresh result never may.
      return current
    }
  }
  options.signal?.throwIfAborted()
  await mkdir(dirname(config.authFile), { recursive: true, mode: 0o700 })
  const expiresAt = tokenResponse.expires_at !== undefined
    ? tokenResponse.expires_at
    : tokenResponse.expires_in === undefined ? undefined : Date.now() + tokenResponse.expires_in * 1000
  const record = {
    access_token: tokenResponse.access_token,
    refresh_token: tokenResponse.refresh_token ?? options.previousRefreshToken ?? null,
    ...expiresAt === undefined ? {} : { expires_at: expiresAt },
    ...options.clientId === undefined || options.clientId === null ? {} : { oidc_client_id: options.clientId },
    saved_at: new Date().toISOString(),
  }
  const temporary = `${config.authFile}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  try {
    // Commit-time cancellation: a login cancelled while its save waited for
    // the store must not persist the grant it just received.
    options.signal?.throwIfAborted()
    await rename(temporary, config.authFile)
  } catch (error: unknown) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
  const stored = normalizeTokens(record, 'grok-bridge')
  if (stored === null) throw new Error('dsh-llm-xai-oauth: failed to persist refreshed tokens')
  return stored
}

/**
 * Public single-shot save. `expectedRefreshToken` gates the write on the store
 * still holding that refresh token; every internal caller that knows the full
 * generation uses `persistTokens` with the complete triple instead.
 */
export async function saveTokens(
  config: OAuthConfig,
  tokenResponse: { access_token: string; refresh_token?: string; expires_in?: number; expires_at?: number | null },
  previousRefreshToken?: string | null,
  clientId?: string | null,
  expectedRefreshToken?: string | null,
  signal?: AbortSignal,
): Promise<StoredTokens> {
  const expected = expectedRefreshToken === undefined
    ? undefined
    : { refreshToken: expectedRefreshToken, clientId: clientId ?? null }
  return withStoreLock(config, signal, () => persistTokens(config, tokenResponse, {
    previousRefreshToken,
    clientId,
    expected,
    allowMissingCanonical: true,
    signal,
  }))
}

/**
 * Compare dotted numeric versions. A missing or non-numeric segment is 0,
 * so "1.0" and "1.0.0" compare equal. Pre-release suffixes are ignored.
 */
export function compareClientVersions(left: string, right: string): number {
  const parse = (value: string): number[] => value.split('.').map(part => {
    const match = /^(\d+)/u.exec(part.trim())
    return match === null ? 0 : Number(match[1])
  })
  const a = parse(left)
  const b = parse(right)
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0)
    if (delta !== 0) return delta < 0 ? -1 : 1
  }
  return 0
}

/** True when `version` is at or above the chat-proxy floor that returns HTTP 426. */
export function clientVersionAccepted(version: string, floor = MIN_CLIENT_VERSION): boolean {
  return compareClientVersions(version, floor) >= 0
}

/**
 * Headers the subscription proxy uses to recognize a current Grok CLI.
 * Both the version header and the user agent come from the same pin, so a
 * raised floor cannot leave one of them behind.
 */
export function grokClientHeaders(clientVersion: string, clientMode: string): Record<string, string> {
  return {
    'x-grok-client-version': clientVersion,
    'x-grok-client-mode': clientMode,
    'user-agent': `xai-grok-workspace/${clientVersion}`,
  }
}

/**
 * Build the dispatcher for one outbound xAI call.
 *
 * A per-plugin proxy URL outranks the ambient environment. `direct`, `none`,
 * and `off` are explicit opt-outs that force a direct connection even when the
 * environment names a proxy. An empty value keeps the environment fallback so
 * existing profiles behave unchanged.
 */
export function proxyDispatcher(configuredProxy?: string): ProxyAgent | undefined {
  const configured = typeof configuredProxy === 'string' ? configuredProxy.trim() : ''
  if (configured !== '') {
    if (/^(?:direct|none|off)$/iu.test(configured)) return undefined
    return new ProxyAgent(configured)
  }
  const url = process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy
  if (url === undefined || url === '') return undefined
  return new ProxyAgent(url)
}

async function postForm(
  url: string,
  fields: Record<string, string>,
  signal?: AbortSignal,
  proxy?: string,
): Promise<{ ok: boolean; status: number; body: Record<string, unknown>; retryAfterMs?: number }> {
  const dispatcher = proxyDispatcher(proxy)
  const response = await undiciFetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(fields).toString(),
    signal,
    ...dispatcher === undefined ? {} : { dispatcher },
  })
  let body: Record<string, unknown> = {}
  try {
    const parsed = await response.json() as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>
    }
  } catch {
    body = { error: 'invalid_response' }
  }
  const retryAfterMs = retryAfterMsFromHeader(response.headers.get('retry-after'))
  return { ok: response.ok, status: response.status, body, ...retryAfterMs === undefined ? {} : { retryAfterMs } }
}

/** One refresh HTTP request. It never writes the store. */
async function requestRefresh(
  config: OAuthConfig,
  refreshToken: string,
  clientId?: string | null,
  signal?: AbortSignal,
): Promise<TokenResponse> {
  const response = await postForm(`${config.authBase}${config.tokenPath}`, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId && clientId.length > 0 ? clientId : config.clientId,
  }, signal, config.proxy)
  const access = typeof response.body.access_token === 'string' ? response.body.access_token : ''
  if (!response.ok || access === '') {
    const code = providerCode(response.body.error)
    throw new OAuthOperationError({
      message: `xAI OAuth token refresh failed (HTTP ${response.status})`,
      stage: 'refresh',
      status: response.status,
      ...code === undefined ? {} : { providerCode: code },
      ...response.retryAfterMs === undefined ? {} : { providerRetryAfterMs: response.retryAfterMs },
      permanent: response.status === 400 && (code === 'invalid_grant' || code === 'invalid_token'),
    })
  }
  return {
    access_token: access,
    ...typeof response.body.refresh_token === 'string' ? { refresh_token: response.body.refresh_token } : {},
    ...typeof response.body.expires_in === 'number' ? { expires_in: response.body.expires_in } : {},
  }
}

/** Refresh and persist under one transaction. Prefer `refreshStoredTokens`. */
export async function refreshTokens(
  config: OAuthConfig,
  refreshToken: string,
  clientId?: string | null,
  signal?: AbortSignal,
): Promise<StoredTokens> {
  return withStoreLock(config, signal, async () => {
    const current = await loadCanonicalTokens(config)
    if (current !== null && current.refreshToken !== refreshToken) return current
    const response = await requestRefresh(config, refreshToken, clientId, signal)
    signal?.throwIfAborted()
    return persistTokens(config, response, {
      previousRefreshToken: refreshToken,
      clientId,
      expected: current === null ? undefined : generationOf(current),
      signal,
    })
  })
}

export function missingTokenError(): Error {
  return new Error(
    'xAI OAuth is not configured. The plugin searched ~/.grok-bridge, ~/.grok, and common config dirs. '
    + 'Run `npx dsh-llm-xai-oauth login` from a terminal, or set DSH_XAI_OAUTH_NO_LOGIN=1 to skip the device flow.',
  )
}

export type TokenFreshness = 'usable' | 'refresh-due' | 'unverified' | 'expired-unrefreshable'

/**
 * Refresh need and refresh ability are separate.
 *
 * An unknown expiry with a refresh token is `refresh-due`, not `unverified`:
 * the only way to learn whether the grant still works is a bounded refresh,
 * so it must be eligible for one. Without a refresh token an unknown expiry is
 * `unverified` and an elapsed expiry is `expired-unrefreshable`.
 */
export function tokenFreshness(tokens: StoredTokens, now = Date.now(), skewMs = REFRESH_SKEW_MS): TokenFreshness {
  if (tokens.expiresAt !== null && tokens.expiresAt <= now) {
    return tokens.refreshToken === null ? 'expired-unrefreshable' : 'refresh-due'
  }
  if (tokens.expiresAt === null) return tokens.refreshToken === null ? 'unverified' : 'refresh-due'
  if (tokens.expiresAt - now < skewMs && tokens.refreshToken !== null) return 'refresh-due'
  return 'usable'
}

export function tokenNeedsRefresh(tokens: StoredTokens, now = Date.now(), skewMs = REFRESH_SKEW_MS): boolean {
  return tokenFreshness(tokens, now, skewMs) === 'refresh-due'
}

function storeLockFile(config: OAuthConfig): string {
  return join(dirname(config.authFile), 'refresh.lock')
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    const onAbort = (): void => { cleanup(); reject(signal?.reason ?? new Error('aborted')) }
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

interface LockOwner {
  pid: number
  token: string
  created: number
}

async function readLockOwner(path: string): Promise<LockOwner | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Partial<LockOwner>
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return undefined
    if (typeof parsed.token !== 'string' || parsed.token.length === 0) return undefined
    return { pid: parsed.pid, token: parsed.token, created: typeof parsed.created === 'number' ? parsed.created : 0 }
  } catch {
    return undefined
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Create the lock with its owner already in it.
 *
 * The owner record is written to a private temp file and hard-linked into
 * place, so the lock never exists in a half-written state: a contender either
 * sees `EEXIST` (a complete owner it can judge) or wins the create. Filesystems
 * without hard links fall back to an exclusive create, whose short empty window
 * is covered by `STORE_LOCK_CORRUPT_GRACE_MS` instead of a live-owner steal.
 */
async function createLockFile(lockPath: string, owner: LockOwner): Promise<boolean> {
  const temporary = `${lockPath}.${process.pid}.${owner.token}.tmp`
  await writeFile(temporary, JSON.stringify(owner), { mode: 0o600 })
  try {
    await link(temporary, lockPath)
    return true
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') return false
    if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS' || code === 'EXDEV') {
      // A filesystem without hard links cannot publish the owner atomically.
      // An exclusive create would expose an empty lock whose ownership cannot
      // be judged, so this fails safely instead of inventing an age rule.
      throw new Error(
        `xAI OAuth token store directory does not support the atomic lock primitive (${code}); `
        + 'move the store to a local filesystem that supports hard links.',
      )
    }
    throw error
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

/**
 * Serialize independent same-process callers of one store.
 *
 * Async context decides whether a call is true recursion: only a call made
 * inside the running transaction sees the store's mark. Anything else queues,
 * bounded by the same deadline and abort signal as the cross-process wait.
 */
class LocalGate {
  private tail: Promise<void> = Promise.resolve()

  async acquire(deadline: number, signal: AbortSignal | undefined): Promise<() => void> {
    const previous = this.tail
    let release = (): void => {}
    this.tail = new Promise<void>(resolve => { release = resolve })
    try {
      await waitForTurn(previous, deadline, signal)
    } catch (error: unknown) {
      release()
      throw error
    }
    return release
  }
}

function waitForTurn(previous: Promise<void>, deadline: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise<void>((resolve, reject) => {
    const remaining = Math.max(0, deadline - Date.now())
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      reject(new Error(
        'xAI OAuth token store is busy in this process; '
        + `waited ${STORE_LOCK_WAIT_MS} ms for the previous transaction.`,
      ))
    }, remaining)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    previous.then(() => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve()
    })
  })
}

function localGateFor(key: string): LocalGate {
  let gate = localGates.get(key)
  if (gate === undefined) {
    gate = new LocalGate()
    localGates.set(key, gate)
  }
  return gate
}


/**
 * One non-reentrant exclusive transaction over a token store.
 *
 * Independent same-process callers queue; true recursion (a call made inside
 * the running transaction) fails fast. Across processes the owner is
 * identified by pid and token: a live owner is never stolen, release only
 * unlinks the caller's own lock, and an unreadable or dead-owner lock is
 * reported instead of being removed. Every wait is bounded and abortable.
 *
 * The protection is cooperative: another program that writes the token file
 * without taking this lock cannot be serialized.
 *
 * Dead-owner recovery is deliberately manual. Atomically removing a lock only
 * while it still carries the dead owner's token is not possible with plain
 * files (an unlink or rename is unconditional), so any automatic recovery
 * could detach a newer live lock that took the freed path. The error names the
 * file so the owner can remove it after confirming nobody is signing in.
 */
async function withStoreLock<T>(
  config: OAuthConfig,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const key = config.authFile
  if (insideStoreTransaction.getStore() === key) {
    throw new Error('dsh-llm-xai-oauth: internal error: nested token store transaction')
  }
  await mkdir(dirname(config.authFile), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + STORE_LOCK_WAIT_MS
  const releaseLocal = await localGateFor(key).acquire(deadline, signal)
  try {
    const lockPath = storeLockFile(config)
    const owner: LockOwner = { pid: process.pid, token: randomUUID(), created: Date.now() }
    for (;;) {
      signal?.throwIfAborted()
      if (await createLockFile(lockPath, owner)) break
      const current = await readLockOwner(lockPath)
      if (current === undefined) {
        // The file can disappear between the failed create and this read when
        // its owner releases it; that is a release, not an unreadable lock.
        if (!existsSync(lockPath)) {
          await sleep(STORE_LOCK_POLL_MS, signal)
          continue
        }
        // Never written by this version, so its ownership is unknown. Do not
        // guess from the clock: report it and leave the file alone.
        throw new Error(
          `xAI OAuth token store lock at ${lockPath} is unreadable; `
          + 'remove it only after confirming no other process is signing in.',
        )
      }
      if (processAlive(current.pid)) {
        if (Date.now() >= deadline) {
          throw new Error(
            `xAI OAuth token store is locked by another process (pid ${current.pid}); `
            + `waited ${STORE_LOCK_WAIT_MS} ms. Finish the other sign-in and retry.`,
          )
        }
        await sleep(STORE_LOCK_POLL_MS, signal)
        continue
      }
      // Fail closed. An atomic compare-and-remove does not exist on a plain
      // filesystem, so removing a dead owner's lock could detach a newer live
      // lock that took the freed path. Recovery stays manual and explicit.
      throw new Error(
        `xAI OAuth token store lock at ${lockPath} belongs to a process that is no longer running `
        + `(pid ${current.pid}). Remove that file only after confirming no other dsh or CLI process `
        + 'is signing in, then retry.',
      )
    }
    try {
      signal?.throwIfAborted()
      return await insideStoreTransaction.run(key, operation)
    } finally {
      const ownerNow = await readLockOwner(lockPath).catch(() => undefined)
      if (ownerNow?.token === owner.token) await unlink(lockPath).catch(() => undefined)
    }
  } finally {
    releaseLocal()
  }
}
export async function loadStoredTokens(config: OAuthConfig, home = homedir()): Promise<StoredTokens | null> {
  const canonical = await loadCanonicalTokens(config)
  if (canonical !== null && !await tokenWasRejected(config, canonical)) return canonical
  if (canonical !== null) {
    // Retire the exact rejected generation inside the transaction, then keep
    // searching: a rejected candidate must not mask a valid later one forever.
    await retireRejectedGrant(config, generationOf(canonical)).catch(() => false)
  }
  const discovered = await searchLocalTokens(config, home, candidate => tokenWasRejected(config, candidate))
  if (discovered === null) return null
  // Never re-adopt a grant the server already refused: that is what made a
  // stale token survive every delete and keep the login button unreachable.
  if (await tokenWasRejected(config, discovered)) return null
  try {
    return await adoptTokens(config, discovered)
  } catch {
    return discovered
  }
}

/**
 * Refresh the saved grant inside one transaction.
 *
 * The refresh HTTP request runs while the store transaction is held, so a
 * login (or another refresh) cannot commit underneath it. The write is gated on
 * the full generation that was read after acquiring the lock: if a newer login
 * won meanwhile, the refresh result is dropped. A permanent rejection retires
 * that exact generation before the error leaves the transaction.
 */
export async function refreshStoredTokens(
  config: OAuthConfig,
  options: { force?: boolean; signal?: AbortSignal; rejectedAccessToken?: string } = {},
): Promise<StoredTokens> {
  const tokens = await loadStoredTokens(config)
  if (tokens === null) throw missingTokenError()
  const rejectedAccessToken = options.rejectedAccessToken
  // A request that failed with an older token is not a reason to fail when a
  // newer usable generation is already in the store: the locked re-read below
  // decides, including the access-only case.
  const superseded = rejectedAccessToken !== undefined && tokens.accessToken !== rejectedAccessToken
  if (tokens.refreshToken === null && !superseded) {
    if (options.force === true || tokenNeedsRefresh(tokens)) {
      throw new Error('xAI OAuth has no refresh_token; re-run `dsh-llm-xai-oauth login --force`.')
    }
    return tokens
  }
  if (options.force !== true && !tokenNeedsRefresh(tokens)) return tokens
  const key = config.authFile
  const existing = inflightByStore.get(key)
  if (existing !== undefined) return existing
  const attempt = tokens
  const operation = withStoreLock(config, options.signal, async () => {
    const current = await loadCanonicalTokens(config)
    if (current === null) throw missingTokenError()
    if (rejectedAccessToken !== undefined && current.accessToken !== rejectedAccessToken) {
      // The rejected request named a generation that is already gone. Reuse
      // the newer one instead of rotating it again, but only if it still works
      // without a refresh grant; a missing grant for a dead token is a real
      // failure, not a superseded success.
      if (current.refreshToken === null && tokenFreshness(current) !== 'usable') {
        throw new Error('xAI OAuth has no refresh_token; re-run `dsh-llm-xai-oauth login --force`.')
      }
      return current
    }
    if (!generationMatches(current, generationOf(attempt))) return current
    if (options.force !== true && !tokenNeedsRefresh(current)) return current
    if (current.refreshToken === null) {
      throw new Error('xAI OAuth has no refresh_token; re-run `dsh-llm-xai-oauth login --force`.')
    }
    let response: TokenResponse
    try {
      response = await requestRefresh(config, current.refreshToken, current.clientId, options.signal)
    } catch (error: unknown) {
      if (isPermanentRefreshRejection(error)) await retireLocked(config, generationOf(current))
      throw error
    }
    options.signal?.throwIfAborted()
    return persistTokens(config, response, {
      previousRefreshToken: current.refreshToken,
      clientId: current.clientId,
      expected: generationOf(current),
      signal: options.signal,
    })
  }).finally(() => { inflightByStore.delete(key) })
  inflightByStore.set(key, operation)
  return operation
}

export async function getAccessToken(config: OAuthConfig, signal?: AbortSignal): Promise<string> {
  const tokens = await loadStoredTokens(config)
  if (tokens === null) throw missingTokenError()
  if (tokenFreshness(tokens) === 'usable') return tokens.accessToken
  if (tokens.refreshToken === null) {
    throw new Error(
      'xAI OAuth access token is expired or unverified and has no refresh token; '
      + 're-run `dsh-llm-xai-oauth login --force`.',
    )
  }
  // A refresh-due or unknown-expiry grant is verified by a bounded refresh
  // instead of being reported as signed in.
  return (await refreshStoredTokens(config, { signal })).accessToken
}

/** Force a refresh after the upstream rejected the current access token. */
export async function refreshAccessTokenAfterUnauthorized(
  config: OAuthConfig,
  rejectedAccessToken?: string,
  signal?: AbortSignal,
): Promise<string> {
  return (await refreshStoredTokens(config, {
    force: true,
    ...rejectedAccessToken === undefined ? {} : { rejectedAccessToken },
    signal,
  })).accessToken
}

export interface DeviceCode {
  deviceCode: string
  userCode: string
  verificationUri: string
  intervalSeconds: number
  expiresInSeconds: number
}

export async function startDeviceAuth(config: OAuthConfig, signal?: AbortSignal): Promise<DeviceCode> {
  const response = await postForm(`${config.authBase}${config.deviceCodePath}`, {
    client_id: config.clientId,
    scope: config.scope,
    referrer: 'dsh',
  }, signal, config.proxy)
  if (!response.ok || typeof response.body.device_code !== 'string') {
    const error = typeof response.body.error === 'string' ? response.body.error : 'unknown error'
    throw new Error(`xAI device authorization failed (HTTP ${response.status}): ${error}`)
  }
  const verification = typeof response.body.verification_uri_complete === 'string'
    ? response.body.verification_uri_complete
    : String(response.body.verification_uri ?? '')
  return {
    deviceCode: response.body.device_code,
    userCode: String(response.body.user_code ?? ''),
    verificationUri: verification,
    intervalSeconds: typeof response.body.interval === 'number' && response.body.interval > 0 ? response.body.interval : 5,
    expiresInSeconds: typeof response.body.expires_in === 'number' ? response.body.expires_in : 600,
  }
}

export async function pollDeviceAuth(
  config: OAuthConfig,
  device: DeviceCode,
  signal?: AbortSignal,
): Promise<StoredTokens> {
  const deadline = Date.now() + device.expiresInSeconds * 1000
  let interval = device.intervalSeconds * 1000
  while (Date.now() < deadline) {
    if (signal?.aborted === true) throw new Error('Login cancelled')
    await new Promise(resolve => setTimeout(resolve, interval))
    const response = await postForm(`${config.authBase}${config.tokenPath}`, {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      client_id: config.clientId,
      device_code: device.deviceCode,
    }, signal, config.proxy)
    if (signal?.aborted) throw new Error('Login cancelled')
    if (response.ok && typeof response.body.access_token === 'string') {
      // The save waits on the store transaction; the signal is handed to it so
      // a cancelled login cannot persist a grant after its commit point.
      return saveTokens(config, {
        access_token: response.body.access_token,
        refresh_token: typeof response.body.refresh_token === 'string' ? response.body.refresh_token : undefined,
        expires_in: typeof response.body.expires_in === 'number' ? response.body.expires_in : undefined,
      }, null, config.clientId, undefined, signal)
    }
    const error = response.body.error
    if (error === 'authorization_pending') continue
    if (error === 'slow_down') {
      interval += 5000
      continue
    }
    throw new Error(`xAI device login failed: ${String(error ?? `HTTP ${response.status}`)}`)
  }
  throw new Error('xAI device code expired before login completed')
}
