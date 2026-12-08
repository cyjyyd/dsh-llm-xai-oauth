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
import { readFileSync } from 'node:fs'
import { link, mkdir, open, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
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
/** Stores whose transaction this process currently holds; nesting is a bug. */
const heldInProcess = new Set<string>()

/** How long a waiter may block on the store lock before it reports a conflict. */
const STORE_LOCK_WAIT_MS = 30_000
/** Poll interval while another live process owns the store lock. */
const STORE_LOCK_POLL_MS = 40
/**
 * A lock this version never wrote (unparseable content) can only be a leftover
 * of a corrupted write, so it is reclaimed after a short grace period. A
 * parseable lock is never reclaimed by age: its owner pid is checked instead.
 */
const STORE_LOCK_CORRUPT_GRACE_MS = 2_000
/** Upper bound for the tiny critical section that removes a dead owner's lock. */
const STORE_LOCK_REAPER_GRACE_MS = 5_000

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

/**
 * Legacy entry point kept for callers that only have the rejected token pair.
 * It still records the digests before deleting anything.
 */
export async function discardRejectedTokens(config: OAuthConfig, rejected?: StoredTokens): Promise<void> {
  await withStoreLock(config, undefined, async () => {
    if (rejected !== undefined) await rememberRejectedLocked(config, rejected)
    await discardAuthFile(config.authFile)
  })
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

export function proxyDispatcher(): ProxyAgent | undefined {
  const url = process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy
  if (url === undefined || url === '') return undefined
  return new ProxyAgent(url)
}

async function postForm(
  url: string,
  fields: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; body: Record<string, unknown>; retryAfterMs?: number }> {
  const dispatcher = proxyDispatcher()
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
  }, signal)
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
      return await createLockFileExclusive(lockPath, owner)
    }
    throw error
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

async function createLockFileExclusive(lockPath: string, owner: LockOwner): Promise<boolean> {
  let handle
  try {
    handle = await open(lockPath, 'wx', 0o600)
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw error
  }
  try {
    await handle.writeFile(JSON.stringify(owner))
  } finally {
    await handle.close()
  }
  return true
}

/**
 * Serialize the (short) removal of a dead owner's lock. The reaper itself is a
 * directory created with `mkdir`, which is atomic; the critical section below
 * re-reads the token it proved dead, so even if two reapers ever overlapped,
 * only a lock carrying that exact token could be removed.
 */
async function acquireReaper(reaperDir: string): Promise<boolean> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      await mkdir(reaperDir, { mode: 0o700 })
      await writeFile(join(reaperDir, 'owner'), String(process.pid), { mode: 0o600 }).catch(() => undefined)
      return true
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const info = await stat(reaperDir).catch(() => undefined)
    if (info !== undefined && Date.now() - info.mtimeMs > STORE_LOCK_REAPER_GRACE_MS) {
      // The critical section is two filesystem calls, so a directory older than
      // the grace period belongs to a crashed reaper, not a live one.
      await rm(reaperDir, { recursive: true, force: true }).catch(() => undefined)
      continue
    }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return false
}

async function reapDeadLock(lockPath: string, expectedToken: string): Promise<void> {
  const reaperDir = `${lockPath}.reaper`
  if (!await acquireReaper(reaperDir)) return
  try {
    const owner = await readLockOwner(lockPath)
    if (owner !== undefined && owner.token === expectedToken && !processAlive(owner.pid)) {
      await unlink(lockPath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
    }
  } finally {
    await rm(reaperDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * One non-reentrant exclusive transaction over a token store.
 *
 * Waits are bounded, abortable, and never steal a live owner. A dead owner is
 * removed only after re-reading the exact lock that was proved dead, and
 * release only unlinks this caller's own lock.
 */
async function withStoreLock<T>(
  config: OAuthConfig,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const key = config.authFile
  if (heldInProcess.has(key)) {
    throw new Error('dsh-llm-xai-oauth: internal error: nested token store transaction')
  }
  await mkdir(dirname(config.authFile), { recursive: true, mode: 0o700 })
  const lockPath = storeLockFile(config)
  const owner: LockOwner = { pid: process.pid, token: randomUUID(), created: Date.now() }
  const deadline = Date.now() + STORE_LOCK_WAIT_MS
  for (;;) {
    signal?.throwIfAborted()
    if (await createLockFile(lockPath, owner)) break
    const current = await readLockOwner(lockPath)
    if (current === undefined) {
      // Unparseable content is never written by a live owner of this version.
      const info = await stat(lockPath).catch(() => undefined)
      if (info !== undefined && Date.now() - info.mtimeMs > STORE_LOCK_CORRUPT_GRACE_MS) {
        await unlink(lockPath).catch(() => undefined)
        continue
      }
    } else if (!processAlive(current.pid)) {
      await reapDeadLock(lockPath, current.token)
      continue
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `xAI OAuth token store is locked by another process (pid ${current?.pid ?? 'unknown'}); `
        + `waited ${STORE_LOCK_WAIT_MS} ms. Finish the other sign-in and retry.`,
      )
    }
    await sleep(STORE_LOCK_POLL_MS, signal)
  }
  heldInProcess.add(key)
  try {
    signal?.throwIfAborted()
    return await operation()
  } finally {
    heldInProcess.delete(key)
    const ownerNow = await readLockOwner(lockPath).catch(() => undefined)
    if (ownerNow?.token === owner.token) await unlink(lockPath).catch(() => undefined)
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
  options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<StoredTokens> {
  const tokens = await loadStoredTokens(config)
  if (tokens === null) throw missingTokenError()
  if (tokens.refreshToken === null) {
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
  signal?: AbortSignal,
): Promise<string> {
  return (await refreshStoredTokens(config, { force: true, signal })).accessToken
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
  }, signal)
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
    }, signal)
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
