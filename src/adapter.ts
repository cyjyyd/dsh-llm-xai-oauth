/**
 * Direct-fetch xAI/Grok adapter. Connection facts and the OAuth access token
 * resolve once per request, matching dsh-llm-deepseek so configuration and
 * token refresh reach the next call without a restart.
 */
import { createHash } from 'node:crypto'
import {
  attributionHeaders,
  contentHasImage,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  isContextWindowExceededError,
  isQuotaExceededError,
  LlmAdapter,
  LlmError,
  ProviderRequestId,
  QUOTA_EXCEEDED_CODE,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ModelModality,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { idleWatchdog, timeoutOf } from '@deepseek-ai/dsh-timeout'
import { ProxyAgent, fetch as undiciFetch } from 'undici'
import { serializeRequest, serializeResponsesRequest } from './serialize.js'
import type { ImageDataByAttachmentId, RequestDefaults, XaiReasoningEffort } from './serialize.js'
import { parseSse } from './sse.js'
import { translate, translateResponses } from './translate.js'
import type { WireError, XaiApiBackend } from './types.js'
import { grokClientHeaders, proxyDispatcher } from './oauth.js'
import {
  estimateRequestTokens,
  projectedPromptTokens,
  promptTokensFromUsage,
  planRequestBudget,
  type LastPromptBudget,
} from './context-budget.js'

export interface XaiCatalogModel {
  id: string
  name?: string
  description?: string
  contextWindow?: number
  /** Standard-tier window advertised by the service when known. */
  standardContextWindow?: number
  /** Explicit long-tier window; only active when contextTier is "long". */
  longContextWindow?: number
  /** Explicit tier selection; defaults to the conservative standard tier. */
  contextTier?: 'standard' | 'long'
  maxTokens?: number
  inputModalities?: ModelModality[]
  reasoningEfforts?: XaiReasoningEffort[]
  defaultEffort?: XaiReasoningEffort
  /** Wire protocol reported by the live catalog (`api_backend`) or configured. */
  apiBackend?: XaiApiBackend
  /** Internal provenance of `apiBackend` after merging; never set by user config. */
  apiBackendSource?: 'live' | 'static'
}

export interface XaiConnectionOptions {
  baseURL: string
  /** Outbound proxy URL for this route; unset falls back to the environment. */
  proxy?: string
  clientVersion: string
  clientMode: string
  defaults: RequestDefaults
  maxTokens: number
  defaultContextWindow: number
  models: readonly XaiCatalogModel[]
  streamIdleTimeoutMs: number
  /** Bound for the first model request waiting on the startup live catalog. */
  catalogReadyTimeoutMs: number
  retryPolicy: ResolvedRetryPolicy
}

export type CatalogWaitStatus = 'ready' | 'failed' | 'empty' | 'timeout' | 'cancelled' | 'unavailable'

export interface CatalogWaitOutcome {
  status: CatalogWaitStatus
  source: 'live' | 'static'
  modelCount?: number
  reason?: string
}

export interface ModelRouteDecision {
  model: string
  backend: XaiApiBackend
  /** Which declaration selected the backend, or that no declaration did. */
  source: 'live-catalog' | 'static-config' | 'default-chat'
  reason: string
  catalogWait: string
}

export interface XaiAdapterOptions {
  options: () => XaiConnectionOptions
  resolveAccessToken: (connection: XaiConnectionOptions) => Promise<string>
  /** Called after HTTP 401/403 so the next attempt can use a fresh token. */
  refreshAccessToken?: (connection: XaiConnectionOptions, rejectedAccessToken?: string) => Promise<string>
  resolveAttachments?: () => AttachmentStore | undefined
  /** Live SuperGrok catalog; when present it outranks the static fallback. */
  liveCatalog?: () => readonly XaiCatalogModel[] | undefined
  /**
   * Wait (bounded by the plugin and cancellable by the caller) for the initial
   * trusted catalog attempt before the first model route decision.
   */
  awaitCatalog?: (signal: AbortSignal | undefined, timeoutMs: number) => Promise<CatalogWaitOutcome>
  /** Observability hook for the selected route; never receives credentials. */
  onRouteDecision?: (decision: ModelRouteDecision) => void
  /** Clock seam for bounded prompt-sample TTL tests (defaults to Date.now). */
  now?: () => number
}

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000
export const DEFAULT_CATALOG_READY_TIMEOUT_MS = 5_000
/**
 * Conservative known standard upper bound, not a measured capability claim for
 * an unknown model. The harness's own generic fallback is 256K and the live
 * subscription listing reports the standard tier at 256K; a larger window is
 * only used when a listing/configuration explicitly declares it.
 */
export const DEFAULT_CONTEXT_WINDOW = 256_000
export const DEFAULT_MAX_TOKENS = 64_000
export const PROMPT_SAMPLE_TTL_MS = 30 * 60_000
const MAX_PROMPT_SAMPLES = 256
/** Leave a tiny remainder so compaction, not a 1-token completion, owns a full window. */
export const MIN_COMPLETION_TOKENS = 16
const STREAM_IDLE_TIMEOUT_CODE = 'LLM_STREAM_IDLE_TIMEOUT'

const EFFORT_NAMES: Record<XaiReasoningEffort, string> = {
  off: 'Off',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
}

function modelInfo(provider: string, model: XaiCatalogModel): LlmModelInfo {
  return {
    provider,
    id: model.id,
    name: model.name ?? model.id,
    ...model.description === undefined ? {} : { description: model.description },
    inputModalities: [...(model.inputModalities ?? ['text'])],
  }
}

const KNOWN_EFFORTS = new Set<XaiReasoningEffort>(['off', 'low', 'medium', 'high', 'xhigh'])

function asEffort(value: unknown): XaiReasoningEffort | undefined {
  return typeof value === 'string' && KNOWN_EFFORTS.has(value as XaiReasoningEffort)
    ? value as XaiReasoningEffort
    : undefined
}

function asApiBackend(value: unknown): XaiApiBackend | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  if (normalized === 'responses') return 'responses'
  if (normalized === 'chat_completions' || normalized === 'chat-completions' || normalized === 'chat') {
    return 'chat_completions'
  }
  return undefined
}

function smallerPositive(declared: number | undefined, listed: number | undefined): number | undefined {
  if (declared === undefined) return listed
  if (listed === undefined) return declared
  return Math.min(declared, listed)
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** Parse one SuperGrok / OpenAI-compatible model listing into a catalog entry. */
export function catalogModelFromListing(value: unknown): XaiCatalogModel | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const id = stringField(record.id) ?? stringField(record.model)
  if (id === undefined) return undefined
  const effortsRaw = Array.isArray(record.reasoning_efforts) ? record.reasoning_efforts : []
  const efforts: XaiReasoningEffort[] = []
  let listedDefault: XaiReasoningEffort | undefined
  for (const item of effortsRaw) {
    if (typeof item === 'string') {
      const effort = asEffort(item)
      if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort)
      continue
    }
    if (item === null || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    const effort = asEffort(entry.id) ?? asEffort(entry.value)
    if (effort === undefined) continue
    if (!efforts.includes(effort)) efforts.push(effort)
    if (entry.default === true) listedDefault = effort
  }
  if (efforts.length > 0 && !efforts.includes('off')) efforts.unshift('off')
  const defaultEffort = listedDefault
    ?? asEffort(record.reasoning_effort)
    ?? (efforts.includes('high') ? 'high' : efforts.find(effort => effort !== 'off'))
  const apiBackend = asApiBackend(record.api_backend) ?? asApiBackend(record.apiBackend)
  return {
    id,
    ...stringField(record.name) === undefined ? {} : { name: stringField(record.name) },
    ...stringField(record.description) === undefined ? {} : { description: stringField(record.description) },
    ...numberField(record.context_window) === undefined ? {} : { contextWindow: numberField(record.context_window) },
    ...numberField(record.max_tokens) === undefined && numberField(record.max_output_tokens) === undefined
      ? {}
      : { maxTokens: numberField(record.max_tokens) ?? numberField(record.max_output_tokens) },
    inputModalities: ['text', 'image'],
    ...efforts.length === 0 ? {} : { reasoningEfforts: efforts },
    ...defaultEffort === undefined ? {} : { defaultEffort },
    ...apiBackend === undefined ? {} : { apiBackend },
  }
}

/** Merge a live `/models` listing over the static fallback catalog. */
export function mergeXaiCatalog(
  fallback: readonly XaiCatalogModel[],
  listed: readonly XaiCatalogModel[],
): XaiCatalogModel[] {
  if (listed.length === 0) return [...fallback]
  const byId = new Map<string, XaiCatalogModel>()
  for (const model of listed) byId.set(model.id, model)
  for (const model of fallback) {
    const live = byId.get(model.id)
    if (live === undefined) continue
    const listedWindow = numberField(live.contextWindow)
    const declaredWindow = numberField(model.contextWindow)
    // Provenance order: a live listing is the measured/declared standard
    // capability; otherwise an explicit standard/configured fallback is kept.
    const standardContextWindow = listedWindow
      ?? numberField(model.standardContextWindow)
      ?? declaredWindow
    const tier = model.contextTier ?? live.contextTier
    const longContextWindow = numberField(live.longContextWindow) ?? numberField(model.longContextWindow)
    let contextWindow: number | undefined
    if (tier === 'long') {
      // Long context is only active on an explicit opt-in, never by taking a
      // maximum between the standard listing and a larger fallback.
      contextWindow = longContextWindow ?? declaredWindow ?? standardContextWindow
    } else if (listedWindow !== undefined) {
      // The service's listing reports the standard tier; do not silently
      // upgrade it to a larger unverified/estimated fallback.
      contextWindow = listedWindow
    } else {
      contextWindow = declaredWindow ?? standardContextWindow
    }
    byId.set(model.id, {
      ...model,
      ...live,
      ...(live.apiBackend !== undefined
        ? { apiBackendSource: 'live' as const }
        : model.apiBackend !== undefined
          ? { apiBackendSource: 'static' as const }
          : {}),
      reasoningEfforts: live.reasoningEfforts ?? model.reasoningEfforts,
      defaultEffort: live.defaultEffort ?? model.defaultEffort,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...standardContextWindow === undefined ? {} : { standardContextWindow },
      ...longContextWindow === undefined ? {} : { longContextWindow },
      ...tier === undefined ? {} : { contextTier: tier },
      // A listing can advertise an output cap larger than the context window.
      // Keep the declared cap unless the listing names a smaller positive one.
      maxTokens: smallerPositive(model.maxTokens, live.maxTokens),
      name: live.name ?? model.name,
    })
  }
  return [...byId.values()]
}

function collectImageRefs(blocks: readonly ContentBlock[], refs: Map<string, ImageAttachmentRef>): void {
  for (const block of blocks) {
    if (block.type === 'image') {
      // An offloaded occurrence (0.1.7) is placeholder text; it has no bytes.
      if ((block as { offloaded?: unknown }).offloaded === true) continue
      refs.set(block.attachment.attachmentId, block.attachment)
      continue
    }
    // 0.1.5 nests tool-result images inside the user message.
    const nested = (block as { type?: unknown; content?: unknown }).content
    if ((block as { type?: unknown }).type === 'tool-result' && Array.isArray(nested)) {
      collectImageRefs(nested as readonly ContentBlock[], refs)
    }
  }
}

export function providerRetryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (value === null) return undefined
  if (/^\d+$/.test(value)) {
    const delay = Number(value) * 1_000
    return Number.isFinite(delay) && delay > 0 ? delay : undefined
  }
  const delay = Date.parse(value) - now
  return Number.isFinite(delay) && delay > 0 ? delay : undefined
}

/**
 * A reset instant the provider explicitly names. Relative delays and ambiguous
 * numbers are rejected so a 429 without a real window is not guessed.
 */
export function explicitResetAtMs(payload: unknown, now = Date.now()): number | undefined {
  const values = resetCandidates(payload)
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 1_000_000_000_000 && value > now) return value
    if (typeof value === 'string') {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed) && parsed > now) return parsed
    }
  }
  return undefined
}

function resetCandidates(value: unknown, depth = 0): unknown[] {
  if (depth > 4 || value === null || typeof value !== 'object') return []
  const found: unknown[] = []
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (/reset|retry/u.test(key)) found.push(nested)
    found.push(...resetCandidates(nested, depth + 1))
  }
  return found
}

function resetDelayMs(error: WireError['error'] | undefined): number | undefined {
  const resetAt = explicitResetAtMs(error)
  if (resetAt === undefined) return undefined
  const delay = resetAt - Date.now()
  return delay > 0 ? delay : undefined
}

function requestId(headers: Headers): ReturnType<typeof ProviderRequestId> | undefined {
  const value = headers.get('x-request-id') ?? headers.get('x-grok-request-id')
  return value === null || value.length === 0 ? undefined : ProviderRequestId(value)
}

/**
 * Failure codes this route can raise. Every member is built into dsh-llm, but
 * the narrower `BuiltinLlmFailureCode` export only exists from 0.2.2 on, so the
 * union is declared here to keep the source compiling on 0.2.1 hosts too.
 */
type XaiFailureCode =
  | 'AUTH'
  | 'QUOTA'
  | 'RATE_LIMIT'
  | 'CONTEXT_WINDOW_EXCEEDED'
  | 'INVALID_REQUEST'
  | 'SERVER'
  | `HTTP_${number}`

export function httpErrorCode(status: number, error?: WireError['error']): XaiFailureCode {
  if (status === 401 || status === 403) return 'AUTH'
  const detail = [error?.code, error?.type, error?.message].filter(Boolean).join(' ')
  if (isQuotaExceededError(detail)) return QUOTA_EXCEEDED_CODE
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400) {
    if (isContextWindowExceededError(detail)) return CONTEXT_WINDOW_EXCEEDED_CODE
    // SuperGrok often returns a generic 400. Only map it to overflow when the
    // body still names remaining/max context, not every mention of "token".
    if (
      /\bmax_tokens\b/i.test(detail)
      || /\b(?:remaining|available)\b.{0,40}\bcontext\b/i.test(detail)
      || /\bcontext\b.{0,40}\b(?:remaining|available)\b/i.test(detail)
    ) {
      return CONTEXT_WINDOW_EXCEEDED_CODE
    }
    // Empty / stripped 400 bodies are the common SuperGrok overflow shape.
    if (detail.trim() === '') return CONTEXT_WINDOW_EXCEEDED_CODE
    return 'INVALID_REQUEST'
  }
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

function contextWindowForEntry(entry: XaiCatalogModel | undefined, fallback: number): number {
  if (entry === undefined) return fallback
  const direct = numberField(entry.contextWindow)
  if (direct !== undefined) return direct
  if (entry.contextTier === 'long') {
    const longWindow = numberField(entry.longContextWindow)
    if (longWindow !== undefined) return longWindow
  }
  return numberField(entry.standardContextWindow) ?? fallback
}

function contextTierForEntry(entry: XaiCatalogModel | undefined): 'standard' | 'long' {
  return entry?.contextTier === 'long' ? 'long' : 'standard'
}

interface RequestScope {
  provider: string
  sessionId?: string
  account?: string
  model: string
  backend: XaiApiBackend
  contextWindow: number
  contextTier: 'standard' | 'long'
  routeSource: ModelRouteDecision['source']
  routeReason: string
  catalogWait: string
}

function sampleKey(scope: RequestScope): string | undefined {
  if (scope.sessionId === undefined || scope.account === undefined) return undefined
  return JSON.stringify([
    scope.provider,
    scope.sessionId,
    scope.account,
    scope.model,
    scope.backend,
    scope.contextWindow,
    scope.contextTier,
  ])
}

interface PromptSampleEntry {
  budget: LastPromptBudget
  recordedAt: number
  sequence: number
}

function stableSessionId(options: GenerateOptions): string | undefined {
  if (options.sessionId === undefined) return undefined
  const value = String(options.sessionId).trim()
  return value.length === 0 ? undefined : value
}

function validBudget(budget: LastPromptBudget): boolean {
  return Number.isFinite(budget.promptTokens)
    && budget.promptTokens >= 0
    && Number.isFinite(budget.estimate)
    && budget.estimate >= 0
}

function accountDigest(accessToken: string): string | undefined {
  const token = accessToken.trim()
  if (token.length === 0) return undefined
  // Store only an irreversible opaque fingerprint; never the token itself.
  return createHash('sha256').update(token).digest('hex').slice(0, 32)
}

function overflowError(promptTokens: number, contextWindow: number, maxTokens: number): LlmError {
  return new LlmError(
    `xAI prompt is ${promptTokens} tokens with max_tokens ${maxTokens}; `
    + `the model context window is ${contextWindow}`,
    CONTEXT_WINDOW_EXCEEDED_CODE,
    { status: 400 },
  )
}

export class XaiAdapter extends LlmAdapter {
  constructor(private readonly config: XaiAdapterOptions) {
    super()
  }

  /**
   * This route prices images as inline bytes, not as provider visual tokens,
   * so measurement falls back to the harness text estimate. Declared outright:
   * 0.1.5 and 0.1.7 both call it while metering a request.
   */
  override imageRequestPricing(_provider: string, _model: string): undefined {
    return undefined
  }

  private readonly promptSamples = new Map<string, PromptSampleEntry>()
  private readonly legacyPrompt = new Map<string, PromptSampleEntry>()
  private requestSequence = 0

  private now(): number {
    return this.config.now?.() ?? Date.now()
  }

  /**
   * Test / recovery hook: seed a prompt sample for one session. An empty session
   * id is ignored. Production code never calls this; every live request
   * stores and looks up samples under its full frozen attempt scope.
   */
  rememberPrompt(sessionId: string, budget: LastPromptBudget): void {
    const key = sessionId.trim()
    if (key.length === 0 || !validBudget(budget)) return
    this.pruneSamples(this.legacyPrompt, this.now())
    this.setBounded(this.legacyPrompt, key, {
      budget: { promptTokens: budget.promptTokens, estimate: budget.estimate },
      recordedAt: this.now(),
      sequence: 0,
    })
  }

  /** Drop every cached prompt sample (bounded store explicit clear). */
  clearPromptSamples(): void {
    this.promptSamples.clear()
    this.legacyPrompt.clear()
  }

  private pruneSamples(store: Map<string, PromptSampleEntry>, now: number): void {
    for (const [key, entry] of store) {
      if (now - entry.recordedAt >= PROMPT_SAMPLE_TTL_MS) store.delete(key)
    }
  }

  private setBounded(store: Map<string, PromptSampleEntry>, key: string, entry: PromptSampleEntry): void {
    store.delete(key)
    store.set(key, entry)
    while (store.size > MAX_PROMPT_SAMPLES) {
      const oldest = store.keys().next().value
      if (oldest === undefined) break
      store.delete(oldest)
    }
  }

  private lookupLegacy(options: GenerateOptions): LastPromptBudget | undefined {
    const sessionId = stableSessionId(options)
    if (sessionId === undefined) return undefined
    const now = this.now()
    this.pruneSamples(this.legacyPrompt, now)
    return this.legacyPrompt.get(sessionId)?.budget
  }

  private modelRoute(
    connection: XaiConnectionOptions,
    model: string,
    wait?: CatalogWaitOutcome,
  ): {
    backend: XaiApiBackend
    contextWindow: number
    contextTier: 'standard' | 'long'
    source: ModelRouteDecision['source']
    reason: string
    catalogWait: string
  } {
    // Read the dynamic catalog once so backend, window and tier describe the
    // same model entry for one frozen request attempt.
    const live = this.config.liveCatalog?.()
    const liveReady = live !== undefined && live.length > 0
    const catalog = liveReady ? live : connection.models
    const entry = catalog.find(candidate => candidate.id === model)
    const declared = entry?.apiBackend
    const declaredSource = declared === undefined
      ? undefined
      : entry?.apiBackendSource ?? (liveReady ? 'live' : 'static')
    const source: ModelRouteDecision['source'] = declared !== undefined
      ? (declaredSource === 'static' ? 'static-config' : 'live-catalog')
      : 'default-chat'
    const reason = declared !== undefined
      ? (declaredSource === 'static'
        ? 'configured api_backend declaration'
        : 'live api_backend declaration')
      : entry === undefined
        ? 'model is not present in the trusted catalog'
        : liveReady
          ? 'live catalog entry has no api_backend declaration'
          : 'static catalog entry has no api_backend declaration'
    return {
      backend: declared ?? 'chat_completions',
      contextWindow: contextWindowForEntry(entry, connection.defaultContextWindow),
      contextTier: contextTierForEntry(entry),
      source,
      reason,
      catalogWait: wait?.status ?? (liveReady ? 'ready' : 'not-waited'),
    }
  }

  private captureScope(
    options: GenerateOptions,
    connection: XaiConnectionOptions,
    token: string,
    catalogWait?: CatalogWaitOutcome,
  ): RequestScope {
    const route = this.modelRoute(connection, options.model, catalogWait)
    return {
      provider: options.provider,
      sessionId: stableSessionId(options),
      account: accountDigest(token),
      model: options.model,
      backend: route.backend,
      contextWindow: route.contextWindow,
      contextTier: route.contextTier,
      routeSource: route.source,
      routeReason: route.reason,
      catalogWait: route.catalogWait,
    }
  }

  private lookupScoped(scope: RequestScope): LastPromptBudget | undefined {
    const key = sampleKey(scope)
    if (key === undefined) return undefined
    const now = this.now()
    this.pruneSamples(this.promptSamples, now)
    return this.promptSamples.get(key)?.budget
  }

  private recordSample(
    options: GenerateOptions,
    scope: RequestScope,
    sequence: number,
    budget: LastPromptBudget,
  ): void {
    if (!validBudget(budget) || options.purpose === 'compaction' || options.purpose === 'session-title') return
    const key = sampleKey(scope)
    if (key === undefined) return
    const now = this.now()
    this.pruneSamples(this.promptSamples, now)
    const existing = this.promptSamples.get(key)
    if (existing !== undefined && existing.sequence > sequence) return
    this.setBounded(this.promptSamples, key, {
      budget: { promptTokens: budget.promptTokens, estimate: budget.estimate },
      recordedAt: now,
      sequence,
    })
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'xAI (Grok OAuth)' }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return this.config.options().retryPolicy
  }

  private catalog(): readonly XaiCatalogModel[] {
    const live = this.config.liveCatalog?.()
    const fallback = this.config.options().models
    return live === undefined || live.length === 0 ? fallback : live
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.catalog().map(model => modelInfo(provider, model)))
  }

  override resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const connection = this.config.options()
    const catalog = this.catalog()
    const configured = catalog.find(entry => entry.id === model)
    const contextWindow = contextWindowForEntry(configured, connection.defaultContextWindow)
    const efforts = configured?.reasoningEfforts ?? ['off', 'low', 'medium', 'high', 'xhigh']
    const defaultEffort = configured?.defaultEffort
      ?? connection.defaults.reasoningEffort
      ?? 'high'
    const selected = efforts.includes(defaultEffort) ? defaultEffort : efforts[0]
    return Promise.resolve({
      ...configured === undefined
        ? { provider, id: model, name: model, inputModalities: ['text', 'image'] as ModelModality[] }
        : modelInfo(provider, configured),
      context: { contextWindow },
      defaultMaxTokens: configured?.maxTokens ?? connection.maxTokens,
      reasoning: {
        efforts: efforts.map(id => ({ id: ReasoningEffortId(id), name: EFFORT_NAMES[id] ?? id })),
        ...selected === undefined ? {} : { defaultEffort: ReasoningEffortId(selected) },
      },
    })
  }

  private planBudget(
    options: GenerateOptions,
    connection: XaiConnectionOptions,
    contextWindow: number,
    sample?: LastPromptBudget,
  ) {
    const estimate = estimateRequestTokens(options)
    const promptTokens = projectedPromptTokens(sample, estimate) ?? estimate
    return {
      estimate,
      promptTokens,
      ...planRequestBudget({
        promptTokens,
        contextWindow,
        requestedMax: options.maxTokens ?? connection.maxTokens,
        minRemaining: MIN_COMPLETION_TOKENS,
        purpose: options.purpose,
      }),
    }
  }

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const connection = this.config.options()
    const live = this.config.liveCatalog?.()
    const catalogWait: CatalogWaitOutcome = this.config.awaitCatalog === undefined
      ? {
        status: live !== undefined && live.length > 0 ? 'ready' : 'unavailable',
        source: live !== undefined && live.length > 0 ? 'live' : 'static',
      }
      : await this.config.awaitCatalog(options.signal, connection.catalogReadyTimeoutMs)
    if (catalogWait.status === 'cancelled' || options.signal?.aborted) {
      throw new LlmError('xAI request aborted by caller', 'ABORTED')
    }
    const earlyRoute = this.modelRoute(connection, options.model, catalogWait)
    const earlyPlan = this.planBudget(options, connection, earlyRoute.contextWindow, this.lookupLegacy(options))
    if (earlyPlan.overflow) {
      throw overflowError(
        earlyPlan.promptTokens ?? 0,
        earlyRoute.contextWindow,
        options.maxTokens ?? connection.maxTokens,
      )
    }
    let accessToken = await this.config.resolveAccessToken(connection)
    let attemptScope = this.captureScope(options, connection, accessToken, catalogWait)
    const scopedSample = this.lookupScoped(attemptScope)
    const initialPlan = this.planBudget(
      options,
      connection,
      attemptScope.contextWindow,
      scopedSample ?? this.lookupLegacy(options),
    )
    if (initialPlan.overflow) {
      throw overflowError(
        initialPlan.promptTokens ?? 0,
        attemptScope.contextWindow,
        options.maxTokens ?? connection.maxTokens,
      )
    }
    const sequence = ++this.requestSequence
    const consumer = new AbortController()
    const upstream = options.signal === undefined
      ? consumer.signal
      : AbortSignal.any([options.signal, consumer.signal])
    using watchdog = idleWatchdog(upstream, connection.streamIdleTimeoutMs, STREAM_IDLE_TIMEOUT_CODE)
    const images = await this.resolveImages(options, connection)
    const startRequest = (token: string, scope: RequestScope) => this.request(
      options,
      watchdog.signal,
      connection,
      token,
      scope,
      images,
      () => { watchdog.pulse() },
      sequence,
    )
    let iterator = startRequest(accessToken, attemptScope)[Symbol.asyncIterator]()
    let exhausted = false
    let emitted = false
    try {
      while (true) {
        const result = await watchdog.next(iterator)
        if (result.done) {
          exhausted = true
          return
        }
        emitted = true
        yield result.value
      }
    } catch (error: unknown) {
      if (
        !emitted
        && error instanceof LlmError
        && this.config.refreshAccessToken !== undefined
        && (error.code === 'AUTH' || error.failure.status === 401 || error.failure.status === 403)
      ) {
        // The refused generation travels with the request so a refresh that is
        // already superseded reuses the newer verified token.
        accessToken = await this.config.refreshAccessToken(connection, accessToken)
        // The new attempt reads the real fresh token and the current catalog
        // scope again; the failed attempt's snapshot is never reused.
        attemptScope = this.captureScope(options, connection, accessToken, catalogWait)
        iterator = startRequest(accessToken, attemptScope)[Symbol.asyncIterator]()
        try {
          while (true) {
            const result = await watchdog.next(iterator)
            if (result.done) {
              exhausted = true
              return
            }
            emitted = true
            yield result.value
          }
        } catch (retryError: unknown) {
          if (timeoutOf(watchdog.signal, STREAM_IDLE_TIMEOUT_CODE) !== undefined) {
            throw new LlmError(
              `xAI stream idle timeout after ${connection.streamIdleTimeoutMs}ms`,
              'TIMEOUT',
              { cause: retryError },
            )
          }
          if (options.signal?.aborted) {
            throw new LlmError('xAI request aborted by caller', 'ABORTED', { cause: retryError })
          }
          if (retryError instanceof LlmError) throw retryError
          throw new LlmError(`xAI API stream from ${connection.baseURL} failed`, 'TRANSPORT', { cause: retryError })
        }
      }
      if (timeoutOf(watchdog.signal, STREAM_IDLE_TIMEOUT_CODE) !== undefined) {
        throw new LlmError(
          `xAI stream idle timeout after ${connection.streamIdleTimeoutMs}ms`,
          'TIMEOUT',
          { cause: error },
        )
      }
      if (options.signal?.aborted) {
        throw new LlmError('xAI request aborted by caller', 'ABORTED', { cause: error })
      }
      if (error instanceof LlmError) throw error
      throw new LlmError(`xAI API stream from ${connection.baseURL} failed`, 'TRANSPORT', { cause: error })
    } finally {
      consumer.abort('xAI stream consumer stopped')
      if (!exhausted && iterator.return !== undefined) {
        try {
          await iterator.return()
        } catch {
          // The consumer controller already owns termination.
        }
      }
    }
  }

  private async resolveImages(
    options: GenerateOptions,
    connection: XaiConnectionOptions,
  ): Promise<ImageDataByAttachmentId> {
    const hasImage = options.messages.some(message => contentHasImage(message.content))
    if (!hasImage) return new Map()
    const configured = connection.models.find(entry => entry.id === options.model)
    const modalities = configured?.inputModalities ?? ['text', 'image']
    if (!modalities.includes('image')) {
      throw new LlmError(`xAI model "${options.model}" does not support image input`, 'UNSUPPORTED_CONTENT')
    }
    const attachments = this.config.resolveAttachments?.()
    if (attachments === undefined) {
      throw new LlmError('xAI image input requires the durable attachment service', 'UNSUPPORTED_CONTENT')
    }
    const refs = new Map<string, ImageAttachmentRef>()
    for (const message of options.messages) collectImageRefs(message.content, refs)
    const images = new Map<string, string>()
    for (const ref of refs.values()) {
      const stored = await attachments.readImage(ref, options.signal)
      images.set(ref.attachmentId, Buffer.from(stored.data).toString('base64'))
    }
    return images
  }

  private async * request(
    options: GenerateOptions,
    signal: AbortSignal,
    connection: XaiConnectionOptions,
    accessToken: string,
    scope: RequestScope,
    images: ImageDataByAttachmentId,
    onComment: () => void,
    sequence: number,
  ): AsyncIterable<StreamChunk> {
    // Lookup, backend selection and the terminal sample write all use this
    // frozen attempt scope. A catalog edit during streaming cannot move the
    // old request's usage into the new backend/window/tier key.
    const scopedSample = this.lookupScoped(scope)
    const budget = this.planBudget(
      options,
      connection,
      scope.contextWindow,
      scopedSample ?? this.lookupLegacy(options),
    )
    if (budget.overflow) {
      throw overflowError(
        budget.promptTokens ?? 0,
        scope.contextWindow,
        options.maxTokens ?? connection.maxTokens,
      )
    }
    const backend = scope.backend
    try {
      this.config.onRouteDecision?.({
        model: options.model,
        backend: scope.backend,
        source: scope.routeSource,
        reason: scope.routeReason,
        catalogWait: scope.catalogWait,
      })
    } catch {
      // Route observability must never affect the request.
    }
    const wireOptions = budget.maxTokens === undefined
      ? options
      : { ...options, maxTokens: budget.maxTokens }
    const body = backend === 'responses'
      ? serializeResponsesRequest(wireOptions, connection.defaults, images)
      : serializeRequest(wireOptions, connection.defaults, images)
    const payload = JSON.stringify(body)
    const headers: Record<string, string> = {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
      // Keep the Grok workspace identity from the same client-version pin as
      // the version header; the generic attribution header would otherwise
      // overwrite `user-agent` with the harness identity.
      ...attributionHeaders(),
      ...grokClientHeaders(connection.clientVersion, connection.clientMode),
      ...options.sessionId !== undefined
        ? { 'x-deepseek-harness-session-id': String(options.sessionId) }
        : {},
    }
    const dispatcher = proxyDispatcher(connection.proxy)
    let response: Response
    try {
      response = await undiciFetch(`${connection.baseURL}/${backend === 'responses' ? 'responses' : 'chat/completions'}`, {
        method: 'POST',
        headers,
        body: payload,
        signal,
        ...dispatcher === undefined ? {} : { dispatcher },
      }) as unknown as Response
    } catch (error: unknown) {
      if (signal.aborted) throw error
      throw new LlmError(`xAI API request to ${connection.baseURL} failed`, 'TRANSPORT', { cause: error })
    }

    if (!response.ok) {
      let message = `xAI API error (HTTP ${response.status})`
      let providerError: WireError['error']
      try {
        const parsed = await response.json() as WireError
        providerError = parsed.error
        if (providerError?.message) message = providerError.message
      } catch {
        // Keep the HTTP status as the failure identity.
      }
      const delay = providerRetryAfterMs(response.headers.get('retry-after'))
        ?? resetDelayMs(providerError)
      const id = requestId(response.headers)
      throw new LlmError(message, httpErrorCode(response.status, providerError), {
        status: response.status,
        ...delay === undefined ? {} : { providerRetryAfterMs: delay },
        ...id === undefined ? {} : { requestId: id },
      })
    }
    if (!response.body) throw new LlmError('xAI API returned no response body', 'EMPTY_RESPONSE')
    const payloads = parseSse(
      response.body,
      onComment,
      backend === 'responses' ? { requireDone: false } : undefined,
    )
    const chunks = backend === 'responses' ? translateResponses(payloads) : translate(payloads)
    let lastUsage: Extract<StreamChunk, { type: 'usage' }> | undefined
    for await (const chunk of chunks) {
      if (chunk.type === 'usage') {
        lastUsage = chunk
      }
      if (
        chunk.type === 'finish'
        && lastUsage !== undefined
        && (chunk.reason.kind === 'stop' || chunk.reason.kind === 'tool-calls')
        && options.purpose !== 'compaction'
        && options.purpose !== 'session-title'
      ) {
        this.recordSample(options, scope, sequence, {
          promptTokens: promptTokensFromUsage(lastUsage.usage),
          estimate: budget.estimate,
        })
      }
      yield chunk
    }
  }
}
