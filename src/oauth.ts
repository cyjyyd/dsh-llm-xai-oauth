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
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { ProxyAgent, fetch as undiciFetch } from 'undici'
import { expiresInSeconds, searchLocalTokens } from './discover.js'
import { OAuthOperationError, providerCode, refreshGrantPermanentlyRejected } from './errors.js'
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

const inflightByStore = new Map<string, Promise<StoredTokens>>()
const REFRESH_LOCK_WAIT_MS = 30_000
const ORPHAN_LOCK_MS = 2_000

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

export async function rememberRejectedTokens(config: OAuthConfig, tokens: StoredTokens): Promise<void> {
  const digests = (await loadRejectedDigests(config)).filter(digest =>
    digest !== tokenDigest(tokens.accessToken)
    && digest !== (tokens.refreshToken === null ? undefined : tokenDigest(tokens.refreshToken)))
  digests.push(tokenDigest(tokens.accessToken))
  if (tokens.refreshToken !== null) digests.push(tokenDigest(tokens.refreshToken))
  // Digests are 32 hex characters, so retaining every rejected grant stays
  // small. Dropping the oldest would let that exact login be adopted again.
  const kept = digests
  try {
    await mkdir(dirname(rejectedFile(config)), { recursive: true, mode: 0o700 })
    await writeFile(rejectedFile(config), `${JSON.stringify({ rejected: kept }, null, 2)}\n`, { mode: 0o600 })
  } catch {
    // Best effort: the token files are still removed, so the next start fails
    // its refresh again and takes this path once more.
  }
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

export async function adoptTokens(
  config: OAuthConfig,
  tokens: StoredTokens,
): Promise<StoredTokens> {
  return saveTokens(config, {
    access_token: tokens.accessToken,
    ...tokens.refreshToken === null ? {} : { refresh_token: tokens.refreshToken },
    expires_at: tokens.expiresAt,
  }, tokens.refreshToken, tokens.clientId)
}

/**
 * A refresh grant the authorization server has permanently rejected.
 * The saved refresh token can never authorize again, so keeping the file
 * makes every later login reuse it instead of starting a device grant.
 */
export function refreshGrantRejected(error: unknown): boolean {
  const typed = error as { stage?: unknown; providerCode?: unknown; permanent?: unknown }
  return (typed.stage === 'refresh' && typed.permanent === true
    && (typed.providerCode === 'invalid_grant' || typed.providerCode === 'invalid_token'))
    || refreshGrantPermanentlyRejected(error)
}

/** Remove one stale auth file. A missing file is already the desired state. */
export async function discardAuthFile(path: string): Promise<void> {
  await rm(path, { force: true })
}

export async function discardRejectedTokens(config: OAuthConfig, rejected?: StoredTokens): Promise<void> {
  if (rejected !== undefined) await rememberRejectedTokens(config, rejected)
  // The Grok CLI file belongs to another program. Remember the rejected digest,
  // but never delete that external credential.
  await discardAuthFile(config.authFile)
}

export async function loadStoredTokens(config: OAuthConfig): Promise<StoredTokens | null> {
  const canonical = await loadCanonicalTokens(config)
  if (canonical !== null && !await tokenWasRejected(config, canonical)) return canonical
  if (canonical !== null) {
    await discardRejectedTokens(config, canonical)
    return null
  }
  const discovered = await searchLocalTokens(config, undefined, candidate => tokenWasRejected(config, candidate))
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

export async function saveTokens(
  config: OAuthConfig,
  tokenResponse: { access_token: string; refresh_token?: string; expires_in?: number; expires_at?: number | null },
  previousRefreshToken?: string | null,
  clientId?: string | null,
  expectedRefreshToken?: string | null,
): Promise<StoredTokens> {
  return withStoreLock(config, undefined, async () => {
    if (expectedRefreshToken !== undefined) {
      const current = await loadCanonicalTokens(config)
      const currentRefresh = current?.refreshToken ?? null
      if (current !== null && currentRefresh !== expectedRefreshToken) return current
    }
    await mkdir(dirname(config.authFile), { recursive: true, mode: 0o700 })
    const expiresAt = tokenResponse.expires_at !== undefined
      ? tokenResponse.expires_at
      : tokenResponse.expires_in === undefined ? undefined : Date.now() + tokenResponse.expires_in * 1000
    const record = {
      access_token: tokenResponse.access_token,
      refresh_token: tokenResponse.refresh_token ?? previousRefreshToken ?? null,
      ...expiresAt === undefined ? {} : { expires_at: expiresAt },
      ...clientId === undefined || clientId === null ? {} : { oidc_client_id: clientId },
      saved_at: new Date().toISOString(),
    }
    const temporary = `${config.authFile}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    await rename(temporary, config.authFile)
    const stored = normalizeTokens(record, 'grok-bridge')
    if (stored === null) throw new Error('dsh-llm-xai-oauth: failed to persist refreshed tokens')
    return stored
  })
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
): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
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
  return { ok: response.ok, status: response.status, body }
}

export async function refreshTokens(
  config: OAuthConfig,
  refreshToken: string,
  clientId?: string | null,
  signal?: AbortSignal,
): Promise<StoredTokens> {
  const response = await postForm(`${config.authBase}${config.tokenPath}`, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId && clientId.length > 0 ? clientId : config.clientId,
  }, signal)
  const access = typeof response.body.access_token === 'string' ? response.body.access_token : ''
  if (!response.ok || access === '') {
    const code = providerCode(response.body.error)
    throw new OAuthOperationError({
      message: 'xAI OAuth token refresh failed',
      stage: 'refresh',
      status: response.status,
      ...code === undefined ? {} : { providerCode: code },
      permanent: response.status === 400 && (code === 'invalid_grant' || code === 'invalid_token'),
    })
  }
  return saveTokens(config, {
    access_token: access,
    refresh_token: typeof response.body.refresh_token === 'string' ? response.body.refresh_token : undefined,
    expires_in: typeof response.body.expires_in === 'number' ? response.body.expires_in : undefined,
  }, refreshToken, clientId, refreshToken)
}

export function missingTokenError(): Error {
  return new Error(
    'xAI OAuth is not configured. The plugin searched ~/.grok-bridge, ~/.grok, and common config dirs. '
    + 'Run `npx dsh-llm-xai-oauth login` from a terminal, or set DSH_XAI_OAUTH_NO_LOGIN=1 to skip the device flow.',
  )
}

export type TokenFreshness = 'usable' | 'refresh-due' | 'unverified' | 'expired-unrefreshable'

/** Refresh need and refresh ability are separate: an expired token without a grant cannot be reused. */
export function tokenFreshness(tokens: StoredTokens, now = Date.now(), skewMs = REFRESH_SKEW_MS): TokenFreshness {
  if (tokens.expiresAt !== null && tokens.expiresAt <= now) {
    return tokens.refreshToken === null ? 'expired-unrefreshable' : 'refresh-due'
  }
  if (tokens.expiresAt !== null && tokens.expiresAt - now < skewMs && tokens.refreshToken !== null) return 'refresh-due'
  if (tokens.expiresAt === null) return 'unverified'
  return 'usable'
}

export function tokenNeedsRefresh(tokens: StoredTokens, now = Date.now(), skewMs = REFRESH_SKEW_MS): boolean {
  return tokenFreshness(tokens, now, skewMs) === 'refresh-due'
}

function refreshLockFile(config: OAuthConfig): string {
  return join(dirname(config.authFile), 'refresh.lock')
}

async function withStoreLock<T>(
  config: OAuthConfig,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  await mkdir(dirname(config.authFile), { recursive: true, mode: 0o700 })
  const path = refreshLockFile(config)
  const deadline = Date.now() + REFRESH_LOCK_WAIT_MS
  let handle
  while (handle === undefined) {
    signal?.throwIfAborted()
    try {
      handle = await open(path, 'wx', 0o600)
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw error
      const info = await stat(path).catch(() => undefined)
      if (info !== undefined && Date.now() - info.mtimeMs > ORPHAN_LOCK_MS) {
        await unlink(path).catch(() => undefined)
        continue
      }
      if (Date.now() >= deadline) throw new Error('xAI OAuth refresh lock timed out')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  try {
    return await operation()
  } finally {
    await handle.close()
    await unlink(path).catch(() => undefined)
  }
}

export async function refreshStoredTokens(
  config: OAuthConfig,
  options: { force?: boolean; signal?: AbortSignal } = {},
): Promise<StoredTokens> {
  const tokens = await loadStoredTokens(config)
  if (tokens === null) throw missingTokenError()
  if (tokens.refreshToken === null) {
    throw new Error('xAI OAuth has no refresh_token; re-run `dsh-llm-xai-oauth login --force`.')
  }
  if (options.force !== true && !tokenNeedsRefresh(tokens)) return tokens
  const key = config.authFile
  const existing = inflightByStore.get(key)
  if (existing !== undefined) return existing
  const attempt = tokens
  const operation = withStoreLock(config, options.signal, async () => {
    const current = await loadCanonicalTokens(config)
    if (current === null) throw missingTokenError()
    if (current.refreshToken !== attempt.refreshToken || current.accessToken !== attempt.accessToken) return current
    if (options.force !== true && !tokenNeedsRefresh(current)) return current
    if (current.refreshToken === null) {
      throw new Error('xAI OAuth has no refresh_token; re-run `dsh-llm-xai-oauth login --force`.')
    }
    return refreshTokens(config, current.refreshToken, current.clientId, options.signal)
  }).catch(async (error: unknown) => {
    if (refreshGrantRejected(error)) await discardRejectedTokens(config, attempt)
    throw error
  }).finally(() => { inflightByStore.delete(key) })
  inflightByStore.set(key, operation)
  return operation
}

export async function getAccessToken(config: OAuthConfig, signal?: AbortSignal): Promise<string> {
  const tokens = await loadStoredTokens(config)
  if (tokens === null) throw missingTokenError()
  const freshness = tokenFreshness(tokens)
  if (freshness === 'refresh-due') return (await refreshStoredTokens(config, { signal })).accessToken
  if (freshness !== 'usable') {
    throw new Error('xAI OAuth access token is expired or unverified and has no refresh token; re-run `dsh-llm-xai-oauth login --force`.')
  }
  return tokens.accessToken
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
      return saveTokens(config, {
        access_token: response.body.access_token,
        refresh_token: typeof response.body.refresh_token === 'string' ? response.body.refresh_token : undefined,
        expires_in: typeof response.body.expires_in === 'number' ? response.body.expires_in : undefined,
      }, null, config.clientId)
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
