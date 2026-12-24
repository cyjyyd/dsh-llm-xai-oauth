import './isolate.mjs'
/**
 * OAUTH-060-LIVE-REVIEW-FIX-01 tests.
 *
 * Offline only: loopback mock servers, synthetic credentials, isolated fake
 * HOME. Covers A (cold-start live catalog route selection) and B (Chat usage
 * split/inclusive normalization against the DSH TokenUsage contract).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { apply, DEFAULT_CATALOG_READY_TIMEOUT_MS, resolveAdapterOptions } from '../lib/index.js'
import { XaiAdapter } from '../lib/adapter.js'
import { mapResponsesUsage, mapUsage, translate } from '../lib/translate.js'

function listen(handler) {
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      Promise.resolve(handler(request, Buffer.concat(chunks).toString(), response)).catch((error) => {
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'mock_failure', message: String(error) }))
      })
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }))
  })
}

async function closeServer(server) {
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
}

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

function sse(response, frames) {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
  for (const frame of frames) response.write(`data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`)
  response.end()
}

function chatChunk(delta, finishReason, usage, extra = {}) {
  return {
    id: 'chatcmpl_reviewfix',
    object: 'chat.completion.chunk',
    model: 'grok-4.7',
    choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
    ...usage === undefined ? {} : { usage },
    ...extra,
  }
}

function defaultChat(entry, response) {
  const text = 'CHAT_REVIEWFIX_OK'
  sse(response, [
    chatChunk({ role: 'assistant', content: text }),
    chatChunk({}, 'stop', {
      prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 2 },
    }),
    '[DONE]',
  ])
}

function defaultResponses(entry, response) {
  const text = 'RESPONSES_REVIEWFIX_OK'
  sse(response, [
    { type: 'response.output_text.delta', output_index: 0, delta: text },
    {
      type: 'response.completed',
      response: {
        id: 'resp_reviewfix',
        model: 'grok-4.7',
        status: 'completed',
        output: [{ type: 'message', id: 'msg_reviewfix', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
        usage: {
          input_tokens: 10, output_tokens: 5, total_tokens: 15,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 2 },
        },
      },
    },
  ])
}

async function startMock(options = {}) {
  const requests = []
  const events = []
  const mock = {
    requests,
    events,
    modelsReleaseTs: null,
    base: null,
    server: null,
    async close() {
      await closeServer(mock.server)
    },
  }
  const started = await listen((request, raw, response) => {
    const url = new URL(request.url, mock.base)
    const method = request.method ?? 'GET'
    const path = url.pathname
    let body
    try { body = raw === '' ? undefined : JSON.parse(raw) } catch { body = raw }
    if (method === 'GET' && path === '/v1/billing') {
      requests.push({ method, path: `${path}${url.search}`, ts: Date.now() })
      json(response, 200, {
        config: { creditUsagePercent: 10 },
        currentPeriod: { type: 'weekly', end: new Date(Date.now() + 6e6).toISOString() },
      })
      return
    }
    if (method === 'GET' && path === '/v1/user') {
      requests.push({ method, path: `${path}${url.search}`, ts: Date.now() })
      json(response, 200, { subscriptionTier: 'SuperGrok' })
      return
    }
    if (method === 'GET' && path === '/v1/models') {
      requests.push({ method, path, ts: Date.now() })
      const respond = () => {
        mock.modelsReleaseTs = Date.now()
        events.push({ type: 'models_release', ts: mock.modelsReleaseTs })
        const status = options.modelsStatus ?? 200
        const rawBody = options.modelsBody !== undefined
          ? options.modelsBody
          : { data: options.models ?? [] }
        json(response, status, rawBody)
      }
      const delayMs = options.modelsDelayMs ?? 0
      if (delayMs > 0) setTimeout(respond, delayMs)
      else respond()
      return
    }
    if (method === 'POST' && (path === '/v1/chat/completions' || path === '/v1/responses')) {
      const entry = { method, path, body, raw, ts: Date.now(), headers: request.headers }
      requests.push(entry)
      if (path === '/v1/chat/completions') (options.onChat ?? defaultChat)(entry, response)
      else (options.onResponses ?? defaultResponses)(entry, response)
      return
    }
    requests.push({ method, path, ts: Date.now(), unexpected: true })
    json(response, 404, { error: { message: `no mock route for ${method} ${path}` } })
  })
  mock.server = started.server
  mock.base = started.base
  // Resolve relative URLs against the actual bound port.
  return mock
}

const ENV_KEYS = ['HOME', 'USERPROFILE', 'DSH_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'DSH_XAI_OAUTH_NO_LOGIN', 'GROK_UPSTREAM_BASE', 'GROK_OAUTH_BASE', 'GROK_BRIDGE_NO_BROWSER',
  'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']

async function withPlugin(options, run) {
  const mock = await startMock(options)
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-reviewfix-'))
  await mkdir(join(home, '.grok-bridge'), { recursive: true })
  await mkdir(join(home, '.dsh'), { recursive: true })
  await writeFile(join(home, '.grok-bridge', 'auth.json'), `${JSON.stringify({
    access_token: `synthetic-reviewfix-${options.tag ?? 'case'}-access-not-real`,
    refresh_token: null,
    expires_at: Date.now() + 3_600_000,
    token_type: 'Bearer',
  })}\n`, { mode: 0o600 })
  const saved = new Map(ENV_KEYS.map(key => [key, process.env[key]]))
  for (const key of ENV_KEYS) delete process.env[key]
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.DSH_HOME = join(home, '.dsh')
  process.env.XDG_CONFIG_HOME = join(home, '.config')
  process.env.XDG_CACHE_HOME = join(home, '.cache')
  process.env.XDG_DATA_HOME = join(home, '.local', 'share')
  process.env.DSH_XAI_OAUTH_NO_LOGIN = '1'
  process.env.GROK_BRIDGE_NO_BROWSER = '1'

  const logger = []
  const decisions = []
  let catalogUpdates = 0
  const updateWaiters = []
  let registered
  const ctx = {
    logger: {
      info: (...args) => logger.push({ level: 'info', text: args.map(String).join(' ') }),
      warn: (...args) => logger.push({ level: 'warn', text: args.map(String).join(' ') }),
      error: (...args) => logger.push({ level: 'error', text: args.map(String).join(' ') }),
    },
    llm: {
      registerAdapter(providers, adapter) {
        assert.deepEqual(providers, ['xai'])
        registered = adapter
        return { replace() {} }
      },
    },
    get: () => undefined,
    emit(event) {
      if (event === 'llm/models-updated') {
        catalogUpdates += 1
        for (const resolve of updateWaiters.splice(0)) resolve()
      }
    },
    on: () => {},
    effect: (runEffect) => { runEffect(); return () => {} },
    inject: () => {},
  }
  try {
    await apply(ctx, {
      baseURL: `${mock.base}/v1`,
      clientVersion: '1.0.98',
      clientMode: 'cli',
      ...options.config,
    })
    assert.notEqual(registered, undefined)
    const waitCatalogUpdate = () => new Promise(resolve => {
      if (catalogUpdates > 0) resolve()
      else updateWaiters.push(resolve)
    })
    await run({
      registered,
      mock,
      logger,
      decisions,
      waitCatalogUpdate,
      catalogUpdates: () => catalogUpdates,
    })
  } finally {
    await mock.close()
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(home, { recursive: true, force: true })
  }
}

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function streamOptions(overrides = {}) {
  return {
    provider: 'xai',
    model: 'grok-4.7',
    reasoningEffort: 'high',
    sessionId: 'reviewfix-session',
    maxTokens: 64_000,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
    ...overrides,
  }
}

const listingResponses = [{
  id: 'grok-4.7', name: 'Grok 4.7', context_window: 256000, max_output_tokens: 64000,
  api_backend: 'responses', reasoning_effort: 'high',
  reasoning_efforts: [{ id: 'off' }, { id: 'low' }, { id: 'medium' }, { id: 'high', default: true }, { id: 'xhigh' }],
}]

function listingWithoutBackend() {
  return [{
    id: 'grok-4.7', name: 'Grok 4.7', context_window: 256000, max_output_tokens: 64000,
    reasoning_effort: 'high',
    reasoning_efforts: [{ id: 'off' }, { id: 'low' }, { id: 'medium' }, { id: 'high', default: true }, { id: 'xhigh' }],
  }]
}

function postsFor(mock, path) {
  return mock.requests.filter(r => r.method === 'POST' && r.path === path)
}

function modelsRequests(mock) {
  return mock.requests.filter(r => r.method === 'GET' && r.path === '/v1/models')
}

function findLog(logger, pattern) {
  return logger.find(entry => pattern.test(entry.text))
}

// ---------------------------------------------------------------------------
// A — cold-start /models -> backend selection
// ---------------------------------------------------------------------------

test('A cold first request waits for delayed trusted catalog and routes Responses before Chat', { timeout: 20_000 }, async () => {
  await withPlugin({ models: listingResponses, modelsDelayMs: 120 }, async ({ registered, mock, logger }) => {
    const chunks = await collect(registered.stream(streamOptions()))
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 0)
    const responses = postsFor(mock, '/v1/responses')
    assert.equal(responses.length, 1)
    assert.equal(Array.isArray(responses[0].body.input), true)
    assert.equal(Object.hasOwn(responses[0].body, 'messages'), false)
    assert.equal(responses[0].ts >= mock.modelsReleaseTs, true, 'cold POST must wait for catalog release')
    assert.equal(modelsRequests(mock).length, 1)
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.match(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), /RESPONSES_REVIEWFIX_OK/u)
    const decision = findLog(logger, /route model=grok-4\.7 backend=responses source=live-catalog/u)
    assert.notEqual(decision, undefined, JSON.stringify(logger))
    assert.equal(findLog(logger, /catalogWait=ready/u) !== undefined, true)
  })
})

test('A default Chat control remains Chat when delayed live listing omits api_backend', { timeout: 20_000 }, async () => {
  await withPlugin({ models: listingWithoutBackend(), modelsDelayMs: 100 }, async ({ registered, mock, logger }) => {
    const chunks = await collect(registered.stream(streamOptions()))
    assert.equal(postsFor(mock, '/v1/responses').length, 0)
    const chats = postsFor(mock, '/v1/chat/completions')
    assert.equal(chats.length, 1)
    assert.equal(Array.isArray(chats[0].body.messages), true)
    assert.equal(Object.hasOwn(chats[0].body, 'input'), false)
    assert.equal(chats[0].ts >= mock.modelsReleaseTs, true)
    assert.equal(chunks.at(-1).reason.kind, 'stop')
    assert.notEqual(findLog(logger, /backend=chat_completions source=default-chat reason=live catalog entry has no api_backend declaration/u), undefined)
  })
})

test('A catalog timeout falls back to default Chat boundedly, then late refresh switches new requests to Responses', { timeout: 20_000 }, async () => {
  await withPlugin({
    models: listingResponses,
    modelsDelayMs: 350,
    config: { catalogReadyTimeoutMs: 100 },
  }, async ({ registered, mock, logger, waitCatalogUpdate }) => {
    const started = Date.now()
    const first = await collect(registered.stream(streamOptions({ sessionId: 'rf-timeout-1' })))
    const elapsed = Date.now() - started
    assert.equal(postsFor(mock, '/v1/responses').length, 0)
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 1)
    assert.equal(elapsed < 300, true, `bounded timeout fallback must not wait for the 350ms listing (elapsed=${elapsed})`)
    assert.equal(first.at(-1).reason.kind, 'stop')
    assert.notEqual(findLog(logger, /live catalog not ready within 100ms; routing this request with the static fallback/u), undefined)
    assert.notEqual(findLog(logger, /backend=chat_completions source=default-chat .*catalogWait=timeout/u), undefined)
    await waitCatalogUpdate()
    const second = await collect(registered.stream(streamOptions({ sessionId: 'rf-timeout-2' })))
    assert.equal(postsFor(mock, '/v1/responses').length, 1)
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 1)
    assert.equal(modelsRequests(mock).length, 1)
    assert.equal(second.at(-1).reason.kind, 'stop')
    assert.notEqual(findLog(logger, /backend=responses source=live-catalog/u), undefined)
  })
})

test('A catalog 401 failure keeps default Chat, is observable, and is not retried for later requests', { timeout: 20_000 }, async () => {
  await withPlugin({ modelsBody: { error: { message: 'invalid token' } }, modelsStatus: 401 }, async ({ registered, mock, logger }) => {
    await collect(registered.stream(streamOptions({ sessionId: 'rf-401-1' })))
    assert.equal(postsFor(mock, '/v1/responses').length, 0)
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 1)
    assert.notEqual(findLog(logger, /live SuperGrok catalog unavailable \(HTTP 401\); using the static fallback/u), undefined)
    assert.notEqual(findLog(logger, /backend=chat_completions source=default-chat/u), undefined)
    assert.equal(modelsRequests(mock).length, 1)
    await collect(registered.stream(streamOptions({ sessionId: 'rf-401-2' })))
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 2)
    assert.equal(postsFor(mock, '/v1/responses').length, 0)
    assert.equal(modelsRequests(mock).length, 1, 'settled failure must stay coalesced/not retry per request')
  })
})

test('A empty catalog listing keeps default Chat and is observable without a models-updated event', { timeout: 20_000 }, async () => {
  await withPlugin({ models: [] }, async ({ registered, mock, logger, catalogUpdates }) => {
    await collect(registered.stream(streamOptions()))
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 1)
    assert.equal(postsFor(mock, '/v1/responses').length, 0)
    assert.notEqual(findLog(logger, /live SuperGrok catalog returned no usable models; using the static fallback/u), undefined)
    assert.equal(catalogUpdates(), 0)
    assert.equal(modelsRequests(mock).length, 1)
  })
})

test('A missing or differently normalized model id uses default Chat while listed exact id uses its declaration', { timeout: 20_000 }, async () => {
  const listing = [
    ...listingResponses,
    { id: 'grok-4.6', name: 'Grok 4.6', context_window: 256000, max_output_tokens: 64000, api_backend: 'responses' },
  ]
  await withPlugin({ models: listing }, async ({ registered, mock, logger }) => {
    await collect(registered.stream(streamOptions({ model: 'grok-4.7 ' })))
    await collect(registered.stream(streamOptions({ model: 'grok-9.9-unlisted' })))
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 2)
    assert.equal(postsFor(mock, '/v1/responses').length, 0)
    assert.notEqual(findLog(logger, /route model=grok-4\.7  backend=chat_completions source=default-chat reason=model is not present in the trusted catalog/u), undefined)
    assert.notEqual(findLog(logger, /route model=grok-9\.9-unlisted backend=chat_completions source=default-chat reason=model is not present in the trusted catalog/u), undefined)
    await collect(registered.stream(streamOptions({ model: 'grok-4.6' })))
    assert.equal(postsFor(mock, '/v1/responses').length, 1)
    assert.notEqual(findLog(logger, /route model=grok-4\.6 backend=responses source=live-catalog/u), undefined)
  })
})

test('A concurrent cold first requests coalesce into one /models request and all route Responses', { timeout: 20_000 }, async () => {
  await withPlugin({ models: listingResponses, modelsDelayMs: 150 }, async ({ registered, mock }) => {
    const results = await Promise.all([
      collect(registered.stream(streamOptions({ sessionId: 'rf-concurrent-1' }))),
      collect(registered.stream(streamOptions({ sessionId: 'rf-concurrent-2' }))),
      collect(registered.stream(streamOptions({ sessionId: 'rf-concurrent-3' }))),
    ])
    assert.equal(modelsRequests(mock).length, 1)
    assert.equal(postsFor(mock, '/v1/responses').length, 3)
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 0)
    for (const chunks of results) assert.equal(chunks.at(-1).reason.kind, 'stop')
  })
})

test('A caller AbortSignal cancels the catalog wait without a model request; late refresh still serves the next request', { timeout: 20_000 }, async () => {
  await withPlugin({ models: listingResponses, modelsDelayMs: 250 }, async ({ registered, mock, waitCatalogUpdate }) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 40)
    await assert.rejects(
      () => collect(registered.stream(streamOptions({ sessionId: 'rf-abort', signal: controller.signal }))),
      error => error?.code === 'ABORTED',
    )
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 0)
    assert.equal(postsFor(mock, '/v1/responses').length, 0)
    await waitCatalogUpdate()
    const next = await collect(registered.stream(streamOptions({ sessionId: 'rf-abort-next' })))
    assert.equal(postsFor(mock, '/v1/responses').length, 1)
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 0)
    assert.equal(modelsRequests(mock).length, 1)
    assert.equal(next.at(-1).reason.kind, 'stop')
  })
})

test('A configured static api_backend remains effective when catalog fails or live listing omits it', { timeout: 20_000 }, async () => {
  const configured = [{
    id: 'grok-4.7', name: 'Grok 4.7', contextWindow: 256000, maxTokens: 64000,
    reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'], apiBackend: 'responses',
  }]
  await withPlugin({ modelsStatus: 500, modelsBody: { error: 'down' }, config: { models: configured } }, async ({ registered, mock, logger }) => {
    await collect(registered.stream(streamOptions({ sessionId: 'rf-static-failed' })))
    assert.equal(postsFor(mock, '/v1/responses').length, 1)
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 0)
    assert.notEqual(findLog(logger, /backend=responses source=static-config reason=configured api_backend declaration/u), undefined)
  })
  await withPlugin({ models: listingWithoutBackend(), config: { models: configured } }, async ({ registered, mock, logger }) => {
    await collect(registered.stream(streamOptions({ sessionId: 'rf-static-preserved' })))
    assert.equal(postsFor(mock, '/v1/responses').length, 1)
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 0)
    assert.notEqual(findLog(logger, /backend=responses source=static-config reason=configured api_backend declaration/u), undefined)
  })
})

test('A explicit config baseURL wins over environment and adapters with separate live catalogs stay isolated', { timeout: 20_000 }, async () => {
  const mock = await startMock()
  const savedBase = process.env.GROK_UPSTREAM_BASE
  try {
    process.env.GROK_UPSTREAM_BASE = 'http://127.0.0.1:1/not-used'
    const staticOptions = resolveAdapterOptions({
      baseURL: `${mock.base}/v1`,
      models: [{ id: 'grok-4.7', apiBackend: 'chat_completions' }],
    })
    assert.equal(staticOptions.baseURL, `${mock.base}/v1`)
    const liveResponses = [{ id: 'grok-4.7', apiBackend: 'responses' }]
    const staticSnapshot = JSON.stringify(staticOptions.models)
    const adapterA = new XaiAdapter({
      options: () => staticOptions,
      resolveAccessToken: async () => 'synthetic-adapter-a',
      liveCatalog: () => liveResponses,
    })
    const adapterB = new XaiAdapter({
      options: () => staticOptions,
      resolveAccessToken: async () => 'synthetic-adapter-b',
    })
    await collect(adapterA.stream(streamOptions({ sessionId: 'rf-iso-a' })))
    await collect(adapterB.stream(streamOptions({ sessionId: 'rf-iso-b' })))
    assert.equal(postsFor(mock, '/v1/responses').length, 1)
    assert.equal(postsFor(mock, '/v1/chat/completions').length, 1)
    assert.equal(JSON.stringify(staticOptions.models), staticSnapshot, 'static catalog must not be mutated')
  } finally {
    if (savedBase === undefined) delete process.env.GROK_UPSTREAM_BASE
    else process.env.GROK_UPSTREAM_BASE = savedBase
    await mock.close()
  }
})

test('A default catalog timeout constant is bounded and positive', () => {
  assert.equal(Number.isFinite(DEFAULT_CATALOG_READY_TIMEOUT_MS), true)
  assert.equal(DEFAULT_CATALOG_READY_TIMEOUT_MS > 0 && DEFAULT_CATALOG_READY_TIMEOUT_MS <= 30_000, true)
  const options = resolveAdapterOptions({})
  assert.equal(options.catalogReadyTimeoutMs, DEFAULT_CATALOG_READY_TIMEOUT_MS)
})

// ---------------------------------------------------------------------------
// B — Chat usage inclusive/split accounting against DSH TokenUsage
// ---------------------------------------------------------------------------

async function* payloads(frames) {
  for (const frame of frames) yield typeof frame === 'string' ? frame : JSON.stringify(frame)
}

test('B split official usage 32/9/94/135 cached 6 normalizes to DSH TokenUsage without double counting', () => {
  const usage = mapUsage({
    prompt_tokens: 32, completion_tokens: 9, total_tokens: 135,
    prompt_tokens_details: { cached_tokens: 6 },
    completion_tokens_details: { reasoning_tokens: 94 },
  })
  assert.deepEqual(usage, { inputTokens: 26, outputTokens: 103, totalTokens: 135, cacheReadTokens: 6, reasoningTokens: 94 })
  // DSH contract: reasoning is an output subset; input+cacheRead = prompt; total = prompt + output.
  assert.equal(usage.reasoningTokens <= usage.outputTokens, true)
  assert.equal(usage.inputTokens + usage.cacheReadTokens, 32)
  assert.equal(usage.totalTokens, usage.inputTokens + usage.cacheReadTokens + usage.outputTokens)
})

test('B split with reasoning below completion and cached variant normalizes by total arithmetic', () => {
  assert.deepEqual(mapUsage({
    prompt_tokens: 32, completion_tokens: 10, total_tokens: 45,
    prompt_cache_hit_tokens: 6,
    completion_tokens_details: { reasoning_tokens: 3 },
  }), { inputTokens: 26, outputTokens: 13, totalTokens: 45, cacheReadTokens: 6, reasoningTokens: 3 })
  assert.deepEqual(mapUsage({
    prompt_tokens: 64, completion_tokens: 10, total_tokens: 94,
    prompt_tokens_details: { cached_tokens: 8 },
    completion_tokens_details: { reasoning_tokens: 20 },
  }), { inputTokens: 56, outputTokens: 30, totalTokens: 94, cacheReadTokens: 8, reasoningTokens: 20 })
})

test('B inclusive usage, reasoning zero/absent and total absent/zero boundaries are preserved', () => {
  assert.deepEqual(mapUsage({
    prompt_tokens: 32, completion_tokens: 9, total_tokens: 41,
    prompt_tokens_details: { cached_tokens: 6 },
    completion_tokens_details: { reasoning_tokens: 4 },
  }), { inputTokens: 26, outputTokens: 9, totalTokens: 41, cacheReadTokens: 6, reasoningTokens: 4 })
  assert.deepEqual(mapUsage({
    prompt_tokens: 10, completion_tokens: 4, total_tokens: 14,
    completion_tokens_details: { reasoning_tokens: 0 },
  }), { inputTokens: 10, outputTokens: 4, totalTokens: 14, reasoningTokens: 0 })
  assert.deepEqual(mapUsage({
    prompt_tokens: 10, completion_tokens: 4, total_tokens: 14,
  }), { inputTokens: 10, outputTokens: 4, totalTokens: 14 })
  assert.deepEqual(mapUsage({
    prompt_tokens: 10, completion_tokens: 4,
    completion_tokens_details: { reasoning_tokens: 0 },
  }), { inputTokens: 10, outputTokens: 4, reasoningTokens: 0 })
  assert.deepEqual(mapUsage({
    prompt_tokens: 10, completion_tokens: 4,
    prompt_tokens_details: { cached_tokens: 2 },
    completion_tokens_details: { reasoning_tokens: 2 },
  }), { inputTokens: 8, outputTokens: 4, cacheReadTokens: 2, reasoningTokens: 2 })
})

test('B contradictory totals, ambiguous reasoning and invalid counts stay conservatively rejected', () => {
  const rejects = [
    // Ambiguous split without total: reasoning above completion stays rejected as before.
    { prompt_tokens: 32, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 94 } },
    // Total claims inclusive while reasoning exceeds completion.
    { prompt_tokens: 32, completion_tokens: 9, total_tokens: 41, completion_tokens_details: { reasoning_tokens: 94 } },
    // Total is neither inclusive nor split.
    { prompt_tokens: 32, completion_tokens: 9, total_tokens: 135, completion_tokens_details: { reasoning_tokens: 90 } },
    // Contradictory total without reasoning.
    { prompt_tokens: 10, completion_tokens: 5, total_tokens: 16 },
    // Contradictory total with reasoning that fits neither formula.
    { prompt_tokens: 32, completion_tokens: 9, total_tokens: 42, completion_tokens_details: { reasoning_tokens: 4 } },
    // Negative / fractional / NaN / non-numeric counts.
    { prompt_tokens: -1, completion_tokens: 1 },
    { prompt_tokens: 10.5, completion_tokens: 1 },
    { prompt_tokens: Number.NaN, completion_tokens: 1 },
    { prompt_tokens: 10, completion_tokens: -1 },
    { prompt_tokens: 10, completion_tokens: 1.5 },
    { prompt_tokens: 10, completion_tokens: Number.NaN },
    { prompt_tokens: 10, completion_tokens: 1, total_tokens: -1 },
    { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11.5 },
    { prompt_tokens: 10, completion_tokens: 1, total_tokens: Number.NaN },
    { prompt_tokens: 10, completion_tokens: 1, total_tokens: null },
    // Illegal cache/reasoning counts.
    { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 11 } },
    { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: -1 } },
    { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 1.5 } },
    { prompt_tokens: 10, completion_tokens: 1, prompt_cache_hit_tokens: Number.NaN },
    { prompt_tokens: 10, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: -1 } },
    { prompt_tokens: 10, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: 1.5 } },
    { prompt_tokens: 10, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: Number.NaN } },
  ]
  for (const bad of rejects) {
    assert.throws(() => mapUsage(bad), error => error?.code === 'MALFORMED_RESPONSE', JSON.stringify(bad))
  }
  // Keep the original failure text for the ambiguous no-total case.
  assert.throws(
    () => mapUsage({ prompt_tokens: 32, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 94 } }),
    error => error?.code === 'MALFORMED_RESPONSE'
      && /reasoning tokens above the completion total/u.test(error.message),
  )
  assert.throws(
    () => mapUsage({ prompt_tokens: 10, completion_tokens: 1, total_tokens: 16 }),
    error => error?.code === 'MALFORMED_RESPONSE' && /inconsistent/u.test(error.message),
  )
})

test('B Responses usage mapping stays unchanged and still requires reasoning within output', () => {
  assert.deepEqual(mapResponsesUsage({
    input_tokens: 20, output_tokens: 6, total_tokens: 26,
    input_tokens_details: { cached_tokens: 4 },
    output_tokens_details: { reasoning_tokens: 2 },
  }), { inputTokens: 16, outputTokens: 6, cacheReadTokens: 4, reasoningTokens: 2 })
  assert.deepEqual(mapResponsesUsage({
    input_tokens: 20, output_tokens: 6,
    output_tokens_details: { reasoning_tokens: 2 },
  }), { inputTokens: 20, outputTokens: 6, reasoningTokens: 2 })
  for (const bad of [
    { input_tokens: 10, output_tokens: -1 },
    { input_tokens: 10, output_tokens: 1, input_tokens_details: { cached_tokens: 11 } },
    { input_tokens: undefined, output_tokens: 1 },
    { input_tokens: 10, output_tokens: 1, output_tokens_details: { reasoning_tokens: 2 } },
    { input_tokens: 10.5, output_tokens: 1 },
    { input_tokens: 10, output_tokens: 1, output_tokens_details: { reasoning_tokens: -1 } },
  ]) {
    assert.throws(() => mapResponsesUsage(bad), error => error?.code === 'MALFORMED_RESPONSE', JSON.stringify(bad))
  }
})

test('B translate keeps split usage before finish and tool output, rejects inconsistent mixed SSE', async () => {
  const splitUsage = {
    prompt_tokens: 32, completion_tokens: 9, total_tokens: 135,
    prompt_tokens_details: { cached_tokens: 6 },
    completion_tokens_details: { reasoning_tokens: 94 },
  }
  const chunks = []
  for await (const chunk of translate(payloads([
    chatChunk({ reasoning_content: 'think' }),
    chatChunk({ tool_calls: [{ index: 0, id: 'call_rf_1', type: 'function', function: { name: 'read', arguments: '{"file_path":"a.txt"}' } }] }),
    chatChunk({}, 'tool_calls', splitUsage),
    '[DONE]',
  ]))) chunks.push(chunk)
  assert.equal(chunks.at(-1).type, 'finish')
  assert.deepEqual(chunks.at(-1).reason, { kind: 'tool-calls' })
  assert.equal(chunks.at(-2).type, 'usage')
  assert.deepEqual(chunks.at(-2).usage, { inputTokens: 26, outputTokens: 103, totalTokens: 135, cacheReadTokens: 6, reasoningTokens: 94 })
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  assert.deepEqual(assembler.usage, { inputTokens: 26, outputTokens: 103, totalTokens: 135, cacheReadTokens: 6, reasoningTokens: 94 })
  assert.equal(assembler.blocks().some(block => block.type === 'tool-call' && block.id === 'call_rf_1'), true)

  // Identical repeated usage frames remain valid and idempotent.
  const repeated = []
  for await (const chunk of translate(payloads([
    chatChunk({ content: 'OK' }),
    chatChunk({}, 'stop', splitUsage),
    chatChunk({}, null, splitUsage),
    '[DONE]',
  ]))) repeated.push(chunk)
  assert.equal(repeated.filter(chunk => chunk.type === 'usage').length, 1)
  assert.deepEqual(repeated.at(-2).usage, { inputTokens: 26, outputTokens: 103, totalTokens: 135, cacheReadTokens: 6, reasoningTokens: 94 })

  const inconsistent = mapUsage({ prompt_tokens: 32, completion_tokens: 9, total_tokens: 41 })
  await assert.rejects(async () => {
    for await (const _chunk of translate(payloads([
      chatChunk({ content: 'OK' }),
      chatChunk({}, 'stop', {
        prompt_tokens: 32, completion_tokens: 9, total_tokens: 135,
        completion_tokens_details: { reasoning_tokens: 94 },
      }),
      chatChunk({}, null, { prompt_tokens: 32, completion_tokens: 9, total_tokens: 41 }),
      '[DONE]',
    ]))) { /* drain */ }
  }, error => error?.code === 'MALFORMED_RESPONSE' && /inconsistent usage/u.test(error.message))
  assert.deepEqual(inconsistent, { inputTokens: 32, outputTokens: 9, totalTokens: 41 })
})

test('B adapter.stream through the real plugin maps split usage and finishes on Chat', { timeout: 20_000 }, async () => {
  const usage = {
    prompt_tokens: 32, completion_tokens: 9, total_tokens: 135,
    prompt_tokens_details: { cached_tokens: 6 },
    completion_tokens_details: { reasoning_tokens: 94 },
  }
  await withPlugin({
    models: [{ id: 'grok-4.7', context_window: 256000, max_output_tokens: 64000, api_backend: 'chat_completions' }],
    onChat(_entry, response) {
      sse(response, [
        chatChunk({ role: 'assistant', content: 'SPLIT_OK' }),
        chatChunk({}, 'stop', usage),
        '[DONE]',
      ])
    },
  }, async ({ registered, mock }) => {
    const chunks = await collect(registered.stream(streamOptions({ sessionId: 'rf-split-adapter' })))
    const chat = postsFor(mock, '/v1/chat/completions')
    assert.equal(chat.length, 1)
    assert.equal(Array.isArray(chat[0].body.messages), true)
    assert.equal(Object.hasOwn(chat[0].body, 'input'), false)
    assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'SPLIT_OK')
    assert.deepEqual(chunks.find(c => c.type === 'usage').usage, {
      inputTokens: 26, outputTokens: 103, totalTokens: 135, cacheReadTokens: 6, reasoningTokens: 94,
    })
    assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })
    const assembler = new BlockAssembler()
    for (const chunk of chunks) assembler.push(chunk)
    assert.equal(assembler.usage.totalTokens, 135)
    assert.equal(assembler.usage.outputTokens, 103)
    assert.equal(assembler.usage.reasoningTokens, 94)
  })
})
