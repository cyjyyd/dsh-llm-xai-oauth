/**
 * Register an `xai` LLM route that authenticates with SuperGrok / X Premium
 * OAuth tokens. On start the plugin searches the machine for a reusable
 * grok-bridge / Grok CLI token, falls back to the xAI device-code login on a
 * TTY, then writes `agent-default-model` so `/model` and new agents land on
 * Grok. Connection facts resolve per request from this plugin's volatile
 * Config in the profile patch; the access token is refreshed from
 * ~/.grok-bridge/auth.json just before each call.
 *
 * @module dsh-llm-xai-oauth
 */
import type { Context } from '@deepseek-ai/cordis'
import { isVolatile } from '@deepseek-ai/cosmokit'
import z from '@deepseek-ai/schemastery'
import { LlmError, resolveRetryPolicy, RetryPolicySchema } from '@deepseek-ai/dsh-llm'
import type { RetryPolicyConfig } from '@deepseek-ai/dsh-llm'
import { deepEqualJson } from './dsh-compat.js'
import { isPermanentRefreshRejection } from './errors.js'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import {
  DEFAULT_CATALOG_READY_TIMEOUT_MS,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  XaiAdapter,
  catalogModelFromListing,
  mergeXaiCatalog,
} from './adapter.js'
import type { CatalogWaitOutcome, XaiCatalogModel, XaiConnectionOptions } from './adapter.js'
import { createAccountSession, verifyAccessOnlyGrant } from './account.js'
import type { AccountSession, PublicAccountStatus } from './account.js'
import { bootstrapXaiOAuth } from './bootstrap.js'
import {
  DEFAULT_CLIENT_MODE,
  DEFAULT_CLIENT_VERSION,
  grokClientHeaders,
  DEFAULT_UPSTREAM_BASE,
  defaultOAuthConfig,
  getAccessToken,
  refreshAccessTokenAfterUnauthorized,
  refreshStoredTokens,
  proxyDispatcher,
} from './oauth.js'
import type { XaiReasoningEffort } from './serialize.js'
import { fetch as undiciFetch } from 'undici'

type CredentialFailureCode = 'MISSING_CREDENTIAL' | 'AUTH' | 'RATE_LIMIT' | 'SERVER'

/**
 * Map a credential failure onto the host's stable codes.
 *
 * A permanent refresh rejection is AUTH. A 5xx is SERVER, and a 429 is
 * RATE_LIMIT (not AUTH): the token endpoint rate-limiting a refresh says
 * nothing about whether the credential is valid, and its own `Retry-After`
 * hint is preserved below instead of being dropped.
 */
export function credentialFailureCode(error: unknown): CredentialFailureCode {
  // Guard the mapper itself: null/undefined and primitives have no fields, and
  // asking for them must classify as a server/unknown failure, not throw.
  if (typeof error !== 'object' || error === null) return 'SERVER'
  if (isPermanentRefreshRejection(error)) return 'AUTH'
  const typed = error as { stage?: unknown; status?: unknown; code?: unknown; name?: unknown }
  const status = typeof typed.status === 'number' ? typed.status : undefined
  const code = typeof typed.code === 'string' ? typed.code : ''
  if (/^(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|UND_ERR_)/u.test(code)) return 'SERVER'
  if (status !== undefined) {
    if (status >= 500) return 'SERVER'
    if (status === 429) return 'RATE_LIMIT'
    if (status >= 400 && typed.stage === 'refresh') return 'AUTH'
  }
  if (typed.stage === 'refresh') return 'AUTH'
  const message = error instanceof Error ? error.message : String(error)
  if (/no refresh_token|expired or unverified|not configured|re-run/u.test(message)) return 'MISSING_CREDENTIAL'
  return 'SERVER'
}

/** Facts the host contract accepts, only when the provider stated them. */
function credentialFailureOptions(error: unknown): { status?: number; providerRetryAfterMs?: number } {
  if (typeof error !== 'object' || error === null) return {}
  const typed = error as { status?: unknown; providerRetryAfterMs?: unknown }
  return {
    ...typeof typed.status === 'number' ? { status: typed.status } : {},
    ...typeof typed.providerRetryAfterMs === 'number' && typed.providerRetryAfterMs > 0
      ? { providerRetryAfterMs: typed.providerRetryAfterMs }
      : {},
  }
}

export {
  DEFAULT_CATALOG_READY_TIMEOUT_MS,
  XaiAdapter,
  catalogModelFromListing,
  explicitResetAtMs,
  mergeXaiCatalog,
  providerRetryAfterMs,
} from './adapter.js'
export type { CatalogWaitOutcome, CatalogWaitStatus, ModelRouteDecision, XaiAdapterOptions, XaiCatalogModel, XaiConnectionOptions } from './adapter.js'
export {
  estimateRequestTokens,
  projectPromptTokens,
  projectedPromptTokens,
  promptTokensFromUsage,
  planRequestBudget,
  shouldTriggerCompaction,
} from './context-budget.js'
export { httpErrorCode } from './adapter.js'
export {
  DEFAULT_AUTH_BASE,
  DEFAULT_CLIENT_ID,
  DEFAULT_SCOPE,
  DEFAULT_UPSTREAM_BASE,
  getAccessToken,
  refreshAccessTokenAfterUnauthorized,
  refreshGrantRejected,
  refreshStoredTokens,
  tokenFreshness,
  tokenNeedsRefresh,
  tokenWasRejected,
  rememberRejectedTokens,
  loadCanonicalTokens,
  loadStoredTokens,
} from './oauth.js'
export { main as cliMain, runRefreshDaemon } from './cli.js'
export { bootstrapXaiOAuth } from './bootstrap.js'
export { renderOnboardingPage, runVisualDeviceLogin, startOnboarding } from './onboarding.js'
export type { OnboardingHandle, OnboardingOptions } from './onboarding.js'
export { searchLocalTokens } from './discover.js'
export { applyDshDefaultModel, defaultModelSelection } from './dsh-defaults.js'
export { AccountSession, createAccountSession, publicLoginMessage } from './account.js'
export type { AccountPhase, AccountReader, PublicAccountStatus } from './account.js'
export {
  clientVersionAccepted,
  compareClientVersions,
  DEFAULT_CLIENT_VERSION,
  grokClientHeaders,
  MIN_CLIENT_VERSION,
} from './oauth.js'
export { classifyAccountIssue, remainingPercent, resetAtFromPayload, snapshotFromPayloads, usedPercentFromBilling } from './usage.js'
export type { AccountIssue } from './usage.js'
export type { CreditReadResult, CreditSnapshot } from './usage.js'

export const name = 'llm-xai-oauth'
export const inject = ['llm']

const PROVIDER = 'xai'

const DEFAULT_MODELS: XaiCatalogModel[] = [
  {
    id: 'grok-4.7',
    name: 'Grok 4.7',
    // Conservative known standard fallback; the 500K long window is only an
    // explicit opt-in estimate, not a measured subscription capability.
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    standardContextWindow: DEFAULT_CONTEXT_WINDOW,
    longContextWindow: 500_000,
    maxTokens: 64_000,
    inputModalities: ['text', 'image'],
    reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
  },
  {
    id: 'grok-4.6',
    name: 'Grok 4.6',
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    standardContextWindow: DEFAULT_CONTEXT_WINDOW,
    longContextWindow: 500_000,
    maxTokens: 64_000,
    inputModalities: ['text', 'image'],
    reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'grok-4.5',
    name: 'Grok 4.5',
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    standardContextWindow: DEFAULT_CONTEXT_WINDOW,
    longContextWindow: 500_000,
    maxTokens: 64_000,
    inputModalities: ['text', 'image'],
    reasoningEfforts: ['off', 'low', 'medium', 'high'],
  },
  {
    id: 'grok-4.3',
    name: 'Grok 4.3',
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    standardContextWindow: DEFAULT_CONTEXT_WINDOW,
    longContextWindow: 1_000_000,
    maxTokens: 30_000,
    inputModalities: ['text', 'image'],
    reasoningEfforts: ['off', 'low', 'medium', 'high'],
  },
]

export interface Config {
  /** Subscription proxy used with OAuth (default cli-chat-proxy.grok.com/v1). */
  baseURL?: string
  /**
   * Outbound HTTP(S) proxy for this route's xAI calls (inference, OAuth token
   * refresh/device login, live catalog, and credit reads). Empty falls back to
   * `HTTPS_PROXY` / `HTTP_PROXY`; `direct`, `none`, or `off` forces a direct
   * connection. Other providers are unaffected.
   */
  proxyUrl?: string
  /** Metered API fallback, unused while OAuth tokens exist. */
  apiBaseURL?: string
  clientVersion?: string
  clientMode?: string
  reasoningEffort?: XaiReasoningEffort
  maxTokens?: number
  defaultContextWindow?: number
  models?: XaiCatalogModel[]
  streamIdleTimeoutMs?: number
  /** Bounded wait for the startup live catalog on the first model request. */
  catalogReadyTimeoutMs?: number
  retryPolicy?: RetryPolicyConfig
}

const catalogModel = z.object({
  id: z.string().required(),
  name: z.string(),
  description: z.string(),
  contextWindow: z.number().step(1).min(1),
  standardContextWindow: z.number().step(1).min(1),
  longContextWindow: z.number().step(1).min(1),
  contextTier: z.union(['standard', 'long']),
  maxTokens: z.number().step(1).min(1),
  inputModalities: z.array(z.union(['text', 'image'])),
  reasoningEfforts: z.array(z.union(['off', 'low', 'medium', 'high', 'xhigh'])),
  apiBackend: z.union(['responses', 'chat_completions']),
})

/**
 * Mark a field volatile and keep the caller's view of the schema.
 *
 * On dsh 0.1.7 a volatile field updates this running instance without
 * remounting it, and it is the only kind of field the settings forms edit.
 * `.volatile()` returns a different schema type on each schemastery version,
 * so the marker is applied for its runtime effect and the original schema is
 * what callers see. `plainConfig` dereferences the resulting reference.
 */
function live<S extends z>(schema: S): S {
  const marker = (schema as S & { volatile?: () => S }).volatile
  return typeof marker === 'function' ? marker.call(schema) : schema
}

export const Config: z = z.object({
  baseURL: live(z.string()),
  proxyUrl: live(z.string()),
  apiBaseURL: live(z.string()),
  clientVersion: live(z.string()),
  clientMode: live(z.string()),
  reasoningEffort: live(z.union(['off', 'low', 'medium', 'high', 'xhigh'])),
  maxTokens: live(z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_TOKENS)),
  defaultContextWindow: live(z.number().step(1).min(1).default(DEFAULT_CONTEXT_WINDOW)),
  models: live(z.array(catalogModel)),
  streamIdleTimeoutMs: live(z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS)),
  catalogReadyTimeoutMs: live(z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_CATALOG_READY_TIMEOUT_MS)),
  retryPolicy: live(RetryPolicySchema),
})

function resolveModels(models: readonly XaiCatalogModel[] | undefined): XaiCatalogModel[] {
  // A volatile array with no schema default is `{}` until the user configures
  // it. That is not a catalog, and treating it as one drops every declared
  // window so the live 256K tier becomes the session meter.
  const declared = Array.isArray(models) && models.length > 0 ? models : DEFAULT_MODELS
  const seen = new Set<string>()
  return declared.map((model) => {
    if (model.id.length === 0) throw new Error('llm-xai-oauth: catalog model ids must be non-empty')
    if (seen.has(model.id)) throw new Error(`llm-xai-oauth: duplicate catalog model "${model.id}"`)
    seen.add(model.id)
    return {
      id: model.id,
      ...model.name === undefined ? {} : { name: model.name },
      ...model.description === undefined ? {} : { description: model.description },
      ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
      ...model.standardContextWindow === undefined ? {} : { standardContextWindow: model.standardContextWindow },
      ...model.longContextWindow === undefined ? {} : { longContextWindow: model.longContextWindow },
      ...model.contextTier === undefined ? {} : { contextTier: model.contextTier },
      ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
      ...model.inputModalities === undefined || model.inputModalities.length === 0
        ? { inputModalities: ['text', 'image'] as const }
        : { inputModalities: [...model.inputModalities] },
      ...model.reasoningEfforts === undefined || model.reasoningEfforts.length === 0
        ? {}
        : { reasoningEfforts: [...model.reasoningEfforts] },
      ...model.apiBackend === undefined ? {} : { apiBackend: model.apiBackend },
    }
  })
}

/**
 * Read one config snapshot.
 *
 * A volatile field (0.1.7) contributes its current snapshot, including an
 * absent one, which is what lets a settings edit reach the next request. A
 * plain field contributes only a value that is actually present, so a 0.1.5
 * section entry does not restate every schema default as if the user set it.
 */
export function plainConfig(config: Config): Config {
  const read = (key: keyof Config): Partial<Config> => {
    const value = config[key]
    if (isVolatile(value)) {
      const current = value.get()
      return current === undefined ? {} : { [key]: current }
    }
    return value === undefined ? {} : { [key]: value }
  }
  return {
    ...read('baseURL'),
    ...read('proxyUrl'),
    ...read('apiBaseURL'),
    ...read('clientVersion'),
    ...read('clientMode'),
    ...read('reasoningEffort'),
    ...read('maxTokens'),
    ...read('defaultContextWindow'),
    ...read('models'),
    ...read('streamIdleTimeoutMs'),
    ...read('catalogReadyTimeoutMs'),
    ...read('retryPolicy'),
  }
}

export function resolveAdapterOptions(config: Config): XaiConnectionOptions {
  const environment = process.env
  const streamIdleTimeoutMs = config.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
  return {
    baseURL: config.baseURL
      ?? environment.GROK_UPSTREAM_BASE
      ?? DEFAULT_UPSTREAM_BASE,
    proxy: typeof config.proxyUrl === 'string' && config.proxyUrl.trim() !== ''
      ? config.proxyUrl.trim()
      : undefined,
    clientVersion: config.clientVersion ?? environment.GROK_CLIENT_VERSION ?? DEFAULT_CLIENT_VERSION,
    clientMode: config.clientMode ?? environment.GROK_CLIENT_MODE ?? DEFAULT_CLIENT_MODE,
    defaults: {
      reasoningEffort: config.reasoningEffort ?? 'high',
    },
    maxTokens: config.maxTokens ?? DEFAULT_MAX_TOKENS,
    defaultContextWindow: config.defaultContextWindow ?? DEFAULT_CONTEXT_WINDOW,
    models: resolveModels(config.models),
    streamIdleTimeoutMs,
    catalogReadyTimeoutMs: config.catalogReadyTimeoutMs ?? DEFAULT_CATALOG_READY_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy(config.retryPolicy, 'llm-xai-oauth: retryPolicy'),
  }
}

/**
 * Announce a committed live-catalog update. Cordis 0.3.0 runs every listener
 * and aggregates synchronous failures; the catalog has already been updated,
 * so a listener failure is logged as such instead of surfacing as a catalog
 * fetch failure.
 */
export function notifyModelsUpdated(ctx: Context): void {
  try {
    ;(ctx as unknown as { emit: (event: string, provider: string) => void }).emit('llm/models-updated', PROVIDER)
  } catch (error: unknown) {
    ctx.logger.warn('llm-xai-oauth: model catalog updated, but a listener threw')
    ctx.logger.warn(error)
  }
}

export async function apply(ctx: Context, config: Config): Promise<void> {
  const oauth = defaultOAuthConfig()

  const current: () => Config = () => plainConfig(config)
  let lastRaw: Config | undefined
  let lastGood: XaiConnectionOptions | undefined
  const options = (): XaiConnectionOptions => {
    const raw = current()
    if (raw === lastRaw && lastGood !== undefined) return lastGood
    try {
      const next = resolveAdapterOptions(raw)
      // OAuth calls (token refresh, device login) read this shared config
      // object; keep its proxy in step with the live plugin settings.
      oauth.proxy = next.proxy
      lastRaw = raw
      lastGood = next
      return next
    } catch (error) {
      if (lastGood === undefined) throw error
      lastRaw = raw
      ctx.logger.error('llm-xai-oauth: keeping the last good configuration after an invalid settings section')
      ctx.logger.error(error)
      return lastGood
    }
  }
  options()

  // Bootstrap needs a verifier that uses this route's real endpoint. One
  // bounded authenticated read proves an access-only grant; a refresh-bearing
  // grant is proved by one forced refresh.
  const ready = bootstrapXaiOAuth(oauth, ctx, {
    verify: async candidate => {
      if (candidate.refreshToken !== null) {
        await refreshStoredTokens(oauth, { force: true })
        return
      }
      const connection = options()
      // Authorization and quota are separate evidence: an accepted 2xx read
      // proves the access-only grant even if the quota payload is unusable.
      await verifyAccessOnlyGrant(
        connection.baseURL,
        candidate.accessToken,
        connection.clientVersion,
        connection.clientMode,
        undefined,
        connection.proxy,
      )
    },
  }).catch((error: unknown) => {
    ctx.logger.warn('llm-xai-oauth: startup token search / login did not finish')
    ctx.logger.warn(error)
    return undefined
  })

  const resolveAccessToken = async (): Promise<string> => {
    await ready
    try {
      return await getAccessToken(oauth)
    } catch (error) {
      throw new LlmError(
        error instanceof Error ? error.message : 'xAI OAuth token is unavailable',
        credentialFailureCode(error),
        { cause: error, ...credentialFailureOptions(error) },
      )
    }
  }

  const refreshAccessToken = async (
    connection: XaiConnectionOptions,
    rejectedAccessToken?: string,
  ): Promise<string> => {
    void connection
    await ready
    try {
      // The refused generation travels with the retry so a store that another
      // process already rotated is reused instead of rotated again.
      return await refreshAccessTokenAfterUnauthorized(oauth, rejectedAccessToken)
    } catch (error) {
      throw new LlmError(
        error instanceof Error ? error.message : 'xAI OAuth token refresh failed',
        credentialFailureCode(error),
        { cause: error, ...credentialFailureOptions(error) },
      )
    }
  }

  let liveCatalog: XaiCatalogModel[] | undefined
  type LiveCatalogOutcome = { status: 'ready' | 'empty' | 'failed'; modelCount?: number; reason?: string }
  let catalogOutcome: LiveCatalogOutcome | undefined
  let catalogFetch: Promise<LiveCatalogOutcome> | undefined
  // One coalesced startup catalog request: concurrent first requests share it,
  // a timeout only bounds the caller's wait, and a settled failure is not
  // retried on every later request.
  const refreshLiveCatalog = (): Promise<LiveCatalogOutcome> => {
    if (catalogOutcome !== undefined) return Promise.resolve(catalogOutcome)
    if (catalogFetch !== undefined) return catalogFetch
    const pending = (async (): Promise<LiveCatalogOutcome> => {
      try {
        await ready
        const connection = options()
        const token = await resolveAccessToken()
        const dispatcher = proxyDispatcher(connection.proxy)
        const response = await undiciFetch(`${connection.baseURL.replace(/\/$/u, '')}/models`, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            ...grokClientHeaders(connection.clientVersion, connection.clientMode),
          },
          signal: AbortSignal.timeout(15_000),
          ...dispatcher === undefined ? {} : { dispatcher },
        })
        if (!response.ok) {
          return { status: 'failed', reason: `HTTP ${response.status}` }
        }
        const payload = await response.json() as unknown
        const rows = payload !== null && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data)
          ? (payload as { data: unknown[] }).data
          : Array.isArray(payload) ? payload : []
        const listed = rows
          .map(catalogModelFromListing)
          .filter((model): model is XaiCatalogModel => model !== undefined)
        if (listed.length === 0) {
          return { status: 'empty', reason: 'listing contained no usable models' }
        }
        liveCatalog = mergeXaiCatalog(connection.models, listed)
        // 0.2.2 declared this event so consumers reload `listModels()`; older
        // hosts do not declare it, and an unknown event is a no-op there.
        notifyModelsUpdated(ctx)
        return { status: 'ready', modelCount: listed.length }
      } catch (error: unknown) {
        return { status: 'failed', reason: error instanceof Error ? error.message : String(error) }
      }
    })()
    catalogFetch = pending
    void pending.then((outcome) => {
      catalogOutcome = outcome
      if (catalogFetch === pending) catalogFetch = undefined
      if (outcome.status === 'ready') {
        ctx.logger.info(`llm-xai-oauth: live SuperGrok catalog ready (${outcome.modelCount ?? 0} models)`)
      } else if (outcome.status === 'empty') {
        ctx.logger.warn('llm-xai-oauth: live SuperGrok catalog returned no usable models; using the static fallback')
      } else {
        ctx.logger.warn(`llm-xai-oauth: live SuperGrok catalog unavailable (${outcome.reason ?? 'unknown error'}); using the static fallback`)
      }
    })
    return pending
  }

  const awaitLiveCatalog = (
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<CatalogWaitOutcome> => {
    if (liveCatalog !== undefined && liveCatalog.length > 0) {
      return Promise.resolve({ status: 'ready', source: 'live', modelCount: liveCatalog.length })
    }
    if (signal?.aborted) {
      return Promise.resolve({ status: 'cancelled', source: 'static', reason: 'caller aborted before the live catalog was ready' })
    }
    const refresh = refreshLiveCatalog()
    const bound = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_CATALOG_READY_TIMEOUT_MS
    return new Promise<CatalogWaitOutcome>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (outcome: CatalogWaitOutcome): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
        resolve(outcome)
      }
      const onAbort = (): void => {
        finish({ status: 'cancelled', source: 'static', reason: 'caller aborted while waiting for the live catalog' })
      }
      timer = setTimeout(() => {
        ctx.logger.warn(`llm-xai-oauth: live catalog not ready within ${bound}ms; routing this request with the static fallback`)
        finish({ status: 'timeout', source: 'static', reason: `live catalog not ready within ${bound}ms` })
      }, bound)
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
      refresh.then((outcome) => {
        if (outcome.status === 'ready') {
          finish({ status: 'ready', source: 'live', modelCount: outcome.modelCount })
        } else {
          finish({ status: outcome.status, source: 'static', reason: outcome.reason })
        }
      })
    })
  }
  const adapter = new XaiAdapter({
    options,
    resolveAccessToken,
    refreshAccessToken,
    resolveAttachments: () => ctx.get('attachments'),
    liveCatalog: () => liveCatalog,
    awaitCatalog: awaitLiveCatalog,
    onRouteDecision: (decision) => {
      ctx.logger.info(
        `llm-xai-oauth: route model=${decision.model} backend=${decision.backend} source=${decision.source} reason=${decision.reason} catalogWait=${decision.catalogWait}`,
      )
    },
  })
  // Do not registerConfigurableProviders('xai'): llm-pi-ai already advertises
  // the catalog key. This plugin owns the live adapter route instead, which is
  // what /model and agent-default-model dispatch through.
  const registration = ctx.llm.registerAdapter([PROVIDER], adapter)
  void ready.then(() => refreshLiveCatalog()).catch((error: unknown) => {
    ctx.logger.warn('llm-xai-oauth: live SuperGrok catalog unavailable; using the static fallback')
    ctx.logger.warn(error)
  })
  let registeredPolicy = options().retryPolicy
  const ensureRegistrationFacts = (): void => {
    const policy = options().retryPolicy
    if (deepEqualJson(policy, registeredPolicy)) return
    registration.replace([PROVIDER])
    registeredPolicy = policy
  }

  // Every supported host reads Config directly, so a committed settings change
  // reaches `current` through the volatile fields. The loader announces those
  // writes, and a moved retry policy re-registers the route.
  // Declared by the loader plugin, whose augmentation is not part of this
  // package's compile graph, so the event name is widened rather than asserted.
  ;(ctx as { on: (event: string, listener: () => void) => void })
    .on('loader/volatile-update', () => ensureRegistrationFacts())

  // 0.1.7 builds a settings page per plugin unless the plugin opts out. This
  // one has no custom page, and the call is a no-op where `configure` is absent.
  const account = createAccountSession(ctx, () => {
    const connection = options()
    return {
      baseURL: connection.baseURL,
      clientVersion: connection.clientVersion,
      clientMode: connection.clientMode,
      proxy: connection.proxy,
    }
  })
  ctx.effect(() => () => { account.dispose() }, 'llm-xai-oauth: account session')
  registerAccountSurface(ctx, account)

  const settingsHost = ctx as {
    inject?: (services: readonly string[], callback: (child: Context) => void) => void
  }
  settingsHost.inject?.(['settings'], (child) => {
    const forms = (child as { settings?: { configure?: (presentation: { auto?: boolean }, owner?: unknown) => () => void } }).settings
    if (typeof forms?.configure !== 'function') return
    child.effect(() => forms.configure!({ auto: false }, (ctx as { fiber?: unknown }).fiber))
  })

  await ready
}

const ACCOUNT_STATUS_PATH = '/api/llm-xai-oauth/account'
const ACCOUNT_LOGIN_PATH = '/api/llm-xai-oauth/account/login'
const ACCOUNT_CANCEL_PATH = '/api/llm-xai-oauth/account/cancel'

/**
 * Desktop and Web share this surface: an exact `/api` route the page fetches,
 * plus slash commands a person can type. Login is user-only — it is not
 * registered as an agent tool, because completing it grants account authority.
 */
function registerAccountSurface(ctx: Context, account: AccountSession): void {
  const connectionHost = ctx as {
    inject?: (services: readonly string[], callback: (child: Context) => void) => void
  }
  connectionHost.inject?.(['connection'], (child) => {
    const connection = (child as {
      connection?: {
        fetch?: {
          register?: (route: {
            path: string
            methods: readonly ('GET' | 'POST')[]
            requestBody: 'buffered'
            fetch: (request: Request) => Promise<Response>
          }) => () => Promise<void>
        }
      }
    }).connection
    if (typeof connection?.fetch?.register !== 'function') return
    const json = (status: PublicAccountStatus, code = 200): Response => new Response(JSON.stringify(status), {
      status: code,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
    child.effect(() => connection.fetch!.register!({
      path: ACCOUNT_STATUS_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const url = new URL(request.url, 'http://127.0.0.1')
        return json(await account.status(
          url.searchParams.get('refresh') === '1',
          url.searchParams.get('retry') === '1',
        ))
      },
    }), 'llm-xai-oauth: account status route')
    child.effect(() => connection.fetch!.register!({
      path: ACCOUNT_LOGIN_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let open = false
        try {
          const body = await request.json?.()
          if (body !== null && typeof body === 'object' && (body as { open?: unknown }).open === true) open = true
        } catch {
          open = false
        }
        try {
          return json(await account.beginLogin(open))
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Login could not start'
          return json({ phase: 'error', message: message.replace(/https?:\/\/\S+/gu, '').slice(0, 180) }, 502)
        }
      },
    }), 'llm-xai-oauth: account login route')
    child.effect(() => connection.fetch!.register!({
      path: ACCOUNT_CANCEL_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => json(account.cancel()),
    }), 'llm-xai-oauth: account cancel route')
  })

  const commandHost = ctx as {
    inject?: (services: readonly string[], callback: (child: Context) => void) => void
  }
  commandHost.inject?.(['commands'], (child) => {
    const commands = (child as {
      commands?: {
        register?: (definition: {
          name: string
          description: string
          handler: () => Promise<{ kind: 'success'; text: string } | { kind: 'error'; text: string }>
        }) => () => void
      }
    }).commands
    if (typeof commands?.register !== 'function') return
    child.effect(() => commands.register!({
      name: 'xai-login',
      description: 'Sign in to SuperGrok / X Premium and show the device code',
      handler: async () => {
        try {
          const status = await account.beginLogin(false)
          const text = loginCommandText(status)
          return status.phase === 'error' ? { kind: 'error', text } : { kind: 'success', text }
        } catch (error) {
          return { kind: 'error', text: error instanceof Error ? error.message : 'SuperGrok login did not start.' }
        }
      },
    }), 'llm-xai-oauth: /xai-login')
    child.effect(() => commands.register!({
      name: 'xai-usage',
      description: 'Show remaining SuperGrok / X Premium credit',
      handler: async () => {
        const status = await account.refreshUsage(true)
        const text = usageCommandText(status)
        return status.phase === 'signed-out' || status.phase === 'error'
          ? { kind: 'error', text }
          : { kind: 'success', text }
      },
    }), 'llm-xai-oauth: /xai-usage')
  })
}

export function loginCommandText(status: PublicAccountStatus): string {
  if (status.phase === 'waiting') {
    return `SuperGrok login\nOpen: ${status.verificationUri ?? ''}\nCode: ${status.userCode ?? ''}`
  }
  if (status.reauthorizationRequired === true) {
    return 'The saved SuperGrok login has expired. Start sign-in again.'
  }
  if (status.phase === 'signed-in') return 'SuperGrok is already signed in.'
  return status.message ?? 'SuperGrok login did not start.'
}

export function usageCommandText(status: PublicAccountStatus): string {
  if (status.reauthorizationRequired === true) return 'The saved SuperGrok login has expired. Run /xai-login.'
  if (status.phase === 'signed-out' || status.phase === 'error') return 'SuperGrok is not signed in.'
  if (status.issue === 'quota-exhausted') return 'SuperGrok credit is exhausted.'
  if (status.issue === 'temporary-unavailable' || status.remainingPercent === undefined) {
    return 'SuperGrok credit is temporarily unavailable.'
  }
  const plan = status.plan === undefined ? '' : ` (${status.plan})`
  return `SuperGrok credit remaining: ${formatPercent(status.remainingPercent)}%${plan}`
}

function formatPercent(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

export default { name, inject, Config, apply }
