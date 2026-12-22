import './isolate.mjs'
/**
 * O4 offline counterexamples: session-budget sample scoping/TTL, explicit
 * standard/long context tiers, early compaction budgeting and cache/history
 * boundaries. Local synthetic loopback only; not a live xAI/Grok probe.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { XaiAdapter, catalogModelFromListing, mergeXaiCatalog } from '../lib/adapter.js'
import { Config, plainConfig, resolveAdapterOptions } from '../lib/index.js'
import { serializeRequest, serializeResponsesRequest } from '../lib/serialize.js'
import { estimateRequestTokens, planRequestBudget } from '../lib/context-budget.js'

function listen(handler) {
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      Promise.resolve(handler(request, Buffer.concat(chunks).toString(), response)).catch((error) => {
        response.writeHead(500, { 'content-type': 'application/json' })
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

function sse(response, frames) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const frame of frames) {
    response.write(`data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`)
  }
  response.end()
}

function chatChunk(delta, finishReason, usage) {
  return {
    choices: [{ delta, ...finishReason === undefined ? {} : { finish_reason: finishReason } }],
    ...usage === undefined ? {} : { usage },
  }
}

function chatOk(response, promptTokens = 10, completionTokens = 1) {
  sse(response, [
    chatChunk({ content: 'OK' }, 'stop', { prompt_tokens: promptTokens, completion_tokens: completionTokens }),
    '[DONE]',
  ])
}

function responsesOk(response, inputTokens = 10, outputTokens = 1) {
  sse(response, [
    { type: 'response.output_text.delta', output_index: 0, delta: 'OK' },
    {
      type: 'response.completed',
      response: {
        id: 'resp_o4',
        status: 'completed',
        output: [{
          type: 'message',
          id: 'msg_o4',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'OK' }],
        }],
        usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      },
    },
  ])
}

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const SMALL_MESSAGES = [{ role: 'user', content: [{ type: 'text', text: 'same prompt for projection' }] }]

// ---------------------------------------------------------------------------
// O4.1 anonymous sessions must never share a prompt sample
// ---------------------------------------------------------------------------

test('O4 anonymous successful requests do not share lastPrompt across calls', { timeout: 20_000 }, async () => {
  let requests = 0
  const { server, base } = await listen((_request, _raw, response) => {
    requests += 1
    if (requests === 1) chatOk(response, 499_000, 1)
    else chatOk(response, 10, 1)
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({ baseURL: `${base}/v1`, streamIdleTimeoutMs: 2_000 }),
      resolveAccessToken: async () => 'synthetic-token',
    })
    await collect(adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      maxTokens: 64_000,
      messages: SMALL_MESSAGES,
    }))
    const second = await collect(adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      maxTokens: 64_000,
      messages: SMALL_MESSAGES,
    }))
    assert.equal(requests, 2, 'an anonymous second request must not inherit the first prompt sample')
    assert.deepEqual(second.at(-1)?.reason, { kind: 'stop' })
  } finally {
    await closeServer(server)
  }
})

test('O4 rememberPrompt ignores an empty session id and treats it as non-shareable', { timeout: 20_000 }, async () => {
  let requests = 0
  const { server, base } = await listen((_request, _raw, response) => {
    requests += 1
    chatOk(response, 10, 1)
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({ baseURL: `${base}/v1`, streamIdleTimeoutMs: 2_000 }),
      resolveAccessToken: async () => 'synthetic-token',
    })
    const estimate = estimateRequestTokens({ messages: SMALL_MESSAGES })
    adapter.rememberPrompt('', { promptTokens: 499_000, estimate })
    const chunks = await collect(adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      maxTokens: 64_000,
      messages: SMALL_MESSAGES,
    }))
    assert.equal(requests, 1)
    assert.deepEqual(chunks.at(-1)?.reason, { kind: 'stop' })
  } finally {
    await closeServer(server)
  }
})

// ---------------------------------------------------------------------------
// O4.2 sample scope: session / account / model / backend / context tier
// ---------------------------------------------------------------------------

test('O4 a stored prompt sample is scoped by session, account, model, backend and context tier', { timeout: 20_000 }, async () => {
  let requests = 0
  let token = 'account-A'
  let model = 'grok-4.7'
  let backend = 'chat_completions'
  let contextWindow = 1_000_000
  const { server, base } = await listen((request, _raw, response) => {
    requests += 1
    if (request.url === '/v1/responses') responsesOk(response, request.headers.authorization === 'Bearer account-A' ? 950_000 : 10, 1)
    else chatOk(response, request.headers.authorization === 'Bearer account-A' ? 950_000 : 10, 1)
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${base}/v1`,
        streamIdleTimeoutMs: 2_000,
        models: [{
          id: model,
          contextWindow,
          maxTokens: 64_000,
          apiBackend: backend,
        }],
      }),
      resolveAccessToken: async () => token,
      refreshAccessToken: async () => token,
    })
    const baseOptions = {
      provider: 'xai',
      model: 'grok-4.7',
      sessionId: 'scope-session',
      maxTokens: 64_000,
      messages: SMALL_MESSAGES,
    }
    // Store a large successful sample in the original scope.
    await collect(adapter.stream(baseOptions))
    assert.equal(requests, 1)
    assert.equal(
      JSON.stringify([...adapter.promptSamples.entries()]).includes('account-A'),
      false,
      'the sample store must not hold the plaintext access token',
    )

    // Same scope still projects the sample and fails before fetch.
    await assert.rejects(
      () => collect(adapter.stream(baseOptions)),
      error => error?.code === 'CONTEXT_WINDOW_EXCEEDED',
    )
    assert.equal(requests, 1)

    // Switching any part of the scope must not reuse that sample.
    const changedScopes = [
      () => { token = 'account-B' },
      () => { token = 'account-A'; model = 'grok-4.6' },
      () => { model = 'grok-4.7'; backend = 'responses' },
      () => { backend = 'chat_completions'; contextWindow = 500_000 },
    ]
    // Update the model entry id lookup for the model switch case.
    for (const mutate of changedScopes) {
      mutate()
      const before = requests
      await collect(adapter.stream({ ...baseOptions, model }))
      assert.equal(requests, before + 1, 'changed scope must fetch instead of reusing the old sample')
    }
    // New session in an already changed scope also does not reuse.
    const beforeSession = requests
    await collect(adapter.stream({ ...baseOptions, model, sessionId: 'new-session' }))
    assert.equal(requests, beforeSession + 1)
  } finally {
    await closeServer(server)
  }
})

test('O4 a mid-stream catalog switch cannot record the old request sample under the new scope', { timeout: 20_000 }, async () => {
  const oldCatalog = [{
    id: 'grok-4.7',
    contextWindow: 1_000_000,
    standardContextWindow: 1_000_000,
    longContextWindow: 1_000_000,
    contextTier: 'standard',
    maxTokens: 64_000,
    apiBackend: 'chat_completions',
  }]
  const newCatalog = [{
    id: 'grok-4.7',
    contextWindow: 500_000,
    standardContextWindow: 500_000,
    longContextWindow: 500_000,
    contextTier: 'long',
    maxTokens: 64_000,
    apiBackend: 'responses',
  }]
  let live = oldCatalog
  let requests = 0
  const paths = []
  let sawFirstFrameResolve
  const sawFirstFrame = new Promise(resolve => { sawFirstFrameResolve = resolve })
  let releaseResponseResolve
  const releaseResponse = new Promise(resolve => { releaseResponseResolve = resolve })
  const { server, base } = await listen(async (request, _raw, response) => {
    requests += 1
    paths.push(request.url)
    if (request.url === '/v1/chat/completions' && requests === 1) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify(chatChunk({ content: 'first' }))}\n\n`)
      sawFirstFrameResolve()
      await releaseResponse
      response.write(`data: ${JSON.stringify(chatChunk({}, 'stop', { prompt_tokens: 950_000, completion_tokens: 1 }))}\n\n`)
      response.end('data: [DONE]\n\n')
      return
    }
    if (request.url === '/v1/responses') {
      responsesOk(response, 10, 1)
      return
    }
    chatOk(response, 10, 1)
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${base}/v1`,
        streamIdleTimeoutMs: 2_000,
        models: oldCatalog,
      }),
      resolveAccessToken: async () => 'synthetic-token',
      liveCatalog: () => live,
    })
    const options = {
      provider: 'xai',
      model: 'grok-4.7',
      sessionId: 'stream-switch-scope',
      maxTokens: 64_000,
      messages: SMALL_MESSAGES,
    }
    const consumer = collect(adapter.stream(options))
    await sawFirstFrame
    // Switch backend/window/tier while the response body is still streaming.
    live = newCatalog
    releaseResponseResolve()
    const chunks = await consumer
    assert.deepEqual(chunks.at(-1)?.reason, { kind: 'stop' })

    const entries = [...adapter.promptSamples.entries()]
    assert.equal(entries.length, 1)
    const recorded = JSON.parse(entries[0][0])
    assert.equal(recorded.includes('chat_completions'), true, 'sample belongs to the backend actually used')
    assert.equal(recorded.includes(1_000_000), true, 'sample belongs to the window actually used')
    assert.equal(recorded.includes('standard'), true, 'sample belongs to the tier actually used')
    assert.equal(recorded.includes('responses'), false, 'old request must not pollute the new backend scope')
    assert.equal(recorded.includes('long'), false, 'old request must not pollute the new tier scope')

    // Restoring the actual route finds the sample and prevents the next fetch.
    live = oldCatalog
    const beforeOld = requests
    await assert.rejects(
      () => collect(adapter.stream(options)),
      error => error?.code === 'CONTEXT_WINDOW_EXCEEDED',
    )
    assert.equal(requests, beforeOld)

    // The new scope must not have inherited that old sample.
    live = newCatalog
    const beforeNew = requests
    const afterSwitch = await collect(adapter.stream(options))
    assert.equal(requests, beforeNew + 1)
    assert.equal(paths.at(-1), '/v1/responses')
    assert.deepEqual(afterSwitch.at(-1)?.reason, { kind: 'stop' })
  } finally {
    releaseResponseResolve()
    await closeServer(server)
  }
})

test('O4 the same contextWindow with a different contextTier keeps a separate sample scope', { timeout: 20_000 }, async () => {
  const standardCatalog = [{
    id: 'grok-4.7',
    contextWindow: 500_000,
    standardContextWindow: 500_000,
    longContextWindow: 500_000,
    contextTier: 'standard',
    maxTokens: 64_000,
    apiBackend: 'chat_completions',
  }]
  const longCatalog = [{
    ...standardCatalog[0],
    contextTier: 'long',
  }]
  let live = standardCatalog
  let requests = 0
  let sawFirstFrameResolve
  const sawFirstFrame = new Promise(resolve => { sawFirstFrameResolve = resolve })
  let releaseResponseResolve
  const releaseResponse = new Promise(resolve => { releaseResponseResolve = resolve })
  const { server, base } = await listen(async (_request, _raw, response) => {
    requests += 1
    if (requests === 1) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify(chatChunk({ content: 'first' }))}\n\n`)
      sawFirstFrameResolve()
      await releaseResponse
      response.write(`data: ${JSON.stringify(chatChunk({}, 'stop', { prompt_tokens: 499_000, completion_tokens: 1 }))}\n\n`)
      response.end('data: [DONE]\n\n')
      return
    }
    chatOk(response, 10, 1)
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${base}/v1`,
        streamIdleTimeoutMs: 2_000,
        models: standardCatalog,
      }),
      resolveAccessToken: async () => 'synthetic-token',
      liveCatalog: () => live,
    })
    const options = {
      provider: 'xai',
      model: 'grok-4.7',
      sessionId: 'same-window-tier-scope',
      maxTokens: 64_000,
      messages: SMALL_MESSAGES,
    }
    const consumer = collect(adapter.stream(options))
    await sawFirstFrame
    // Same backend and same 500K window, only the explicit tier changes.
    live = longCatalog
    releaseResponseResolve()
    const first = await consumer
    assert.deepEqual(first.at(-1)?.reason, { kind: 'stop' })

    const entries = [...adapter.promptSamples.entries()]
    assert.equal(entries.length, 1)
    const recorded = JSON.parse(entries[0][0])
    assert.equal(recorded.includes('standard'), true)
    assert.equal(recorded.includes('long'), false)

    // A long-tier request must not reuse the standard-tier sample despite the same window.
    const beforeLong = requests
    const longChunks = await collect(adapter.stream(options))
    assert.equal(requests, beforeLong + 1)
    assert.deepEqual(longChunks.at(-1)?.reason, { kind: 'stop' })

    // Switching back to standard must still find the original large sample.
    live = standardCatalog
    const beforeStandard = requests
    await assert.rejects(
      () => collect(adapter.stream(options)),
      error => error?.code === 'CONTEXT_WINDOW_EXCEEDED',
    )
    assert.equal(requests, beforeStandard)
  } finally {
    releaseResponseResolve()
    await closeServer(server)
  }
})

test('O4 a pre-output 403 refresh re-reads the real token and scope for the new attempt', { timeout: 20_000 }, async () => {
  const oldCatalog = [{
    id: 'grok-4.7',
    contextWindow: 1_000_000,
    standardContextWindow: 1_000_000,
    contextTier: 'standard',
    maxTokens: 64_000,
    apiBackend: 'chat_completions',
  }]
  const newCatalog = [{
    id: 'grok-4.7',
    contextWindow: 500_000,
    standardContextWindow: 500_000,
    longContextWindow: 500_000,
    contextTier: 'long',
    maxTokens: 64_000,
    apiBackend: 'responses',
  }]
  let live = oldCatalog
  let token = 'synthetic-token-A'
  let requests = 0
  let refreshes = 0
  const paths = []
  const auths = []
  const { server, base } = await listen((request, _raw, response) => {
    requests += 1
    paths.push(request.url)
    auths.push(request.headers.authorization)
    if (requests === 1) {
      response.writeHead(403, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'synthetic forbidden token' } }))
      return
    }
    if (request.url === '/v1/responses') {
      responsesOk(response, 499_000, 1)
      return
    }
    chatOk(response, 10, 1)
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${base}/v1`,
        streamIdleTimeoutMs: 2_000,
        models: oldCatalog,
      }),
      resolveAccessToken: async () => token,
      refreshAccessToken: async (_connection, rejected) => {
        assert.equal(rejected, 'synthetic-token-A')
        refreshes += 1
        token = 'synthetic-token-B'
        live = newCatalog
        return token
      },
      liveCatalog: () => live,
    })
    const options = {
      provider: 'xai',
      model: 'grok-4.7',
      sessionId: 'refresh-rescope',
      maxTokens: 64_000,
      messages: SMALL_MESSAGES,
    }
    const chunks = await collect(adapter.stream(options))
    assert.deepEqual(chunks.at(-1)?.reason, { kind: 'stop' })
    assert.equal(requests, 2)
    assert.equal(refreshes, 1, 'a pre-output 403 gets exactly one refresh')
    assert.deepEqual(paths, ['/v1/chat/completions', '/v1/responses'])
    assert.deepEqual(auths, ['Bearer synthetic-token-A', 'Bearer synthetic-token-B'])

    const entries = [...adapter.promptSamples.entries()]
    assert.equal(entries.length, 1)
    assert.equal(entries[0][0].includes('synthetic-token'), false)
    const recorded = JSON.parse(entries[0][0])
    const digestB = createHash('sha256').update('synthetic-token-B').digest('hex').slice(0, 32)
    const digestA = createHash('sha256').update('synthetic-token-A').digest('hex').slice(0, 32)
    assert.equal(recorded.includes(digestB), true, 'sample uses the new attempt token fingerprint')
    assert.equal(recorded.includes(digestA), false)
    assert.equal(recorded.includes('responses'), true)
    assert.equal(recorded.includes(500_000), true)
    assert.equal(recorded.includes('long'), true)

    // The new scope's sample is real: the next identical attempt fails before fetch.
    const before = requests
    await assert.rejects(
      () => collect(adapter.stream(options)),
      error => error?.code === 'CONTEXT_WINDOW_EXCEEDED',
    )
    assert.equal(requests, before)
  } finally {
    await closeServer(server)
  }
})

test('O4 prompt samples expire with bounded TTL, clear, and bounded size', { timeout: 20_000 }, async () => {
  let requests = 0
  const { server, base } = await listen((_request, _raw, response) => {
    requests += 1
    chatOk(response, requests === 1 ? 499_000 : 10, 1)
  })
  try {
    let clock = 1_000_000_000_000
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${base}/v1`,
        streamIdleTimeoutMs: 2_000,
        models: [{ id: 'grok-4.7', contextWindow: 500_000, maxTokens: 64_000 }],
      }),
      resolveAccessToken: async () => 'synthetic-token',
      now: () => clock,
    })
    const options = {
      provider: 'xai',
      model: 'grok-4.7',
      sessionId: 'ttl-session',
      maxTokens: 64_000,
      messages: SMALL_MESSAGES,
    }
    await collect(adapter.stream(options))
    assert.equal(requests, 1)
    await assert.rejects(() => collect(adapter.stream(options)), error => error?.code === 'CONTEXT_WINDOW_EXCEEDED')
    assert.equal(requests, 1)

    clock += 24 * 60 * 60_000
    await collect(adapter.stream(options))
    assert.equal(requests, 2, 'an expired sample must not be reused')

    await collect(adapter.stream({ ...options, sessionId: 'clear-session' }))
    assert.equal(requests, 3)
    assert.equal(typeof adapter.clearPromptSamples, 'function')
    adapter.clearPromptSamples()
    await collect(adapter.stream({ ...options, sessionId: 'clear-session' }))
    assert.equal(requests, 4, 'clearPromptSamples must drop stored samples')

    const estimate = estimateRequestTokens({ messages: SMALL_MESSAGES })
    adapter.rememberPrompt('evicted-old', { promptTokens: 499_000, estimate })
    for (let index = 0; index < 300; index += 1) {
      adapter.rememberPrompt(`evicted-${index}`, { promptTokens: 1, estimate })
    }
    const beforeEvicted = requests
    await collect(adapter.stream({ ...options, sessionId: 'evicted-old' }))
    assert.equal(requests, beforeEvicted + 1, 'the oldest sample must be evicted once the bounded store is full')
  } finally {
    await closeServer(server)
  }
})

test('O4 a late concurrent turn sample cannot overwrite a newer turn sample', { timeout: 20_000 }, async () => {
  let requests = 0
  let seenFirstResolve
  const seenFirst = new Promise(resolve => { seenFirstResolve = resolve })
  let releaseFirstResolve
  const firstGate = new Promise(resolve => { releaseFirstResolve = resolve })
  const { server, base } = await listen(async (request, raw, response) => {
    void raw
    requests += 1
    const current = requests
    if (current === 1) {
      seenFirstResolve()
      await firstGate
      chatOk(response, 499_000, 1)
      return
    }
    if (current === 2) {
      chatOk(response, 1_000, 1)
      return
    }
    chatOk(response, 10, 1)
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${base}/v1`,
        streamIdleTimeoutMs: 2_000,
        models: [{ id: 'grok-4.7', contextWindow: 500_000, maxTokens: 64_000 }],
      }),
      resolveAccessToken: async () => 'synthetic-token',
    })
    const options = {
      provider: 'xai',
      model: 'grok-4.7',
      sessionId: 'late-sample-session',
      maxTokens: 64_000,
      messages: SMALL_MESSAGES,
    }
    const first = collect(adapter.stream(options))
    await seenFirst
    const second = collect(adapter.stream(options))
    await second
    assert.equal(requests, 2)
    releaseFirstResolve()
    await first

    const third = await collect(adapter.stream(options))
    assert.equal(requests, 3, 'the newer request sample must survive the older late completion')
    assert.deepEqual(third.at(-1)?.reason, { kind: 'stop' })
  } finally {
    await closeServer(server)
  }
})

test('O4 compaction/session-title and missing usage do not create or pollute formal samples', { timeout: 20_000 }, async () => {
  let requests = 0
  const { server, base } = await listen((request, raw, response) => {
    requests += 1
    const parsed = JSON.parse(raw)
    const text = JSON.stringify(parsed.messages ?? [])
    if (text.includes('no-usage')) {
      sse(response, [chatChunk({ content: 'OK' }, 'stop'), '[DONE]'])
      return
    }
    if (text.includes('compact-me') || text.includes('session title')) {
      chatOk(response, 499_000, 1)
      return
    }
    chatOk(response, requests === 1 ? 1_000 : 10, 1)
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${base}/v1`,
        streamIdleTimeoutMs: 2_000,
        models: [{ id: 'grok-4.7', contextWindow: 500_000, maxTokens: 64_000 }],
      }),
      resolveAccessToken: async () => 'synthetic-token',
    })
    const baseOptions = {
      provider: 'xai',
      model: 'grok-4.7',
      sessionId: 'purpose-session',
      maxTokens: 64_000,
      messages: SMALL_MESSAGES,
    }
    await collect(adapter.stream(baseOptions))
    assert.equal(requests, 1)
    await collect(adapter.stream({
      ...baseOptions,
      purpose: 'compaction',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'compact-me' }] }],
    }))
    assert.equal(requests, 2)
    await collect(adapter.stream({
      ...baseOptions,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'session title' }] }],
      purpose: 'session-title',
    }))
    assert.equal(requests, 3)
    const after = await collect(adapter.stream({
      ...baseOptions,
      messages: [{ role: 'system', content: [{ type: 'text', text: 'no-usage' }] }, ...SMALL_MESSAGES],
    }))
    assert.equal(requests, 4)
    assert.deepEqual(after.at(-1)?.reason, { kind: 'stop' })
    const formal = await collect(adapter.stream(baseOptions))
    assert.equal(requests, 5, 'formal sample should still be usable after compaction/title/missing usage')
    assert.deepEqual(formal.at(-1)?.reason, { kind: 'stop' })
  } finally {
    await closeServer(server)
  }
})

// ---------------------------------------------------------------------------
// O4.3 standard vs long context tiers
// ---------------------------------------------------------------------------

test('O4 listing 256K standard window is not silently upgraded to a 500K fallback', () => {
  const merged = mergeXaiCatalog(
    [{ id: 'grok-4.7', contextWindow: 500_000, maxTokens: 64_000 }],
    [{ id: 'grok-4.7', contextWindow: 256_000, maxTokens: 500_000 }],
  )
  assert.equal(merged[0]?.contextWindow, 256_000)
  assert.equal(merged[0]?.standardContextWindow, 256_000)
  assert.equal(merged[0]?.maxTokens, 64_000)
  assert.equal(Object.hasOwn(merged[0] ?? {}, 'cacheReadTokens'), false)
})

test('O4 explicit long tier config is preserved and separated from the listing standard tier', () => {
  const options = resolveAdapterOptions(plainConfig(new Config({
    models: [{
      id: 'grok-4.7',
      contextWindow: 500_000,
      maxTokens: 64_000,
      standardContextWindow: 256_000,
      longContextWindow: 500_000,
      contextTier: 'long',
    }],
  })))
  const configured = options.models[0]
  assert.equal(configured?.contextWindow, 500_000)
  assert.equal(configured?.standardContextWindow, 256_000)
  assert.equal(configured?.longContextWindow, 500_000)
  assert.equal(configured?.contextTier, 'long')

  const merged = mergeXaiCatalog(options.models, [{ id: 'grok-4.7', contextWindow: 256_000 }])
  assert.equal(merged[0]?.contextWindow, 500_000, 'explicit long opt-in may use the configured long tier')
  assert.equal(merged[0]?.standardContextWindow, 256_000)
  assert.equal(merged[0]?.contextTier, 'long')
  assert.equal(merged[0]?.longContextWindow, 500_000)

  const standard = mergeXaiCatalog(
    [{ id: 'grok-4.7', contextWindow: 500_000, longContextWindow: 500_000 }],
    [{ id: 'grok-4.7', contextWindow: 256_000 }],
  )
  assert.equal(standard[0]?.contextWindow, 256_000, 'merely knowing a long window is not an opt-in')
})

test('O4 listing without context_window does not turn the unverified 500K long estimate into a verified standard', () => {
  const defaults = resolveAdapterOptions(plainConfig(new Config({})))
  const grok47 = defaults.models.find(model => model.id === 'grok-4.7')
  assert.equal(grok47?.contextWindow, 256_000)
  assert.equal(grok47?.standardContextWindow, 256_000)
  assert.equal(grok47?.longContextWindow, 500_000)
  assert.equal(grok47?.contextTier, undefined)
  assert.equal(defaults.defaultContextWindow, 256_000)

  const missing = mergeXaiCatalog(defaults.models, [{ id: 'grok-4.7', name: 'grok-4.7' }])
  const merged = missing.find(model => model.id === 'grok-4.7')
  assert.equal(merged?.contextWindow, 256_000)
  assert.equal(merged?.standardContextWindow, 256_000)
  assert.equal(merged?.longContextWindow, 500_000)
  assert.equal(merged?.contextTier, undefined)
  assert.equal(merged?.maxTokens, 64_000)

  const raised = mergeXaiCatalog(
    defaults.models,
    [{ id: 'grok-4.7', contextWindow: 1_000_000 }],
  )
  const raised47 = raised.find(model => model.id === 'grok-4.7')
  assert.equal(raised47?.contextWindow, 1_000_000, 'a declared listing window stays authoritative')
  assert.equal(raised47?.standardContextWindow, 1_000_000)
  const parsed = catalogModelFromListing({ id: 'grok-4.7', context_window: 256_000 })
  assert.equal(parsed?.contextWindow, 256_000)
})

test('O4 explicit configured windows and long opt-in are preserved while unknown models use a conservative fallback', async () => {
  const configured = mergeXaiCatalog(
    [{ id: 'grok-4.7', contextWindow: 640_000, maxTokens: 64_000 }],
    [{ id: 'grok-4.7', name: 'grok-4.7' }],
  )
  assert.equal(configured[0]?.contextWindow, 640_000, 'explicitly configured window survives a silent listing')

  const options = resolveAdapterOptions(plainConfig(new Config({
    defaultContextWindow: 640_000,
    models: [
      {
        id: 'grok-4.7',
        contextWindow: 600_000,
        standardContextWindow: 256_000,
        longContextWindow: 600_000,
        contextTier: 'long',
        maxTokens: 64_000,
      },
      { id: 'grok-custom', contextWindow: 320_000, maxTokens: 32_000 },
    ],
  })))
  assert.equal(options.defaultContextWindow, 640_000)
  const adapter = new XaiAdapter({
    options: () => options,
    resolveAccessToken: async () => 'unused',
  })
  const resolvedLong = await adapter.resolveModel('xai', 'grok-4.7')
  assert.equal(resolvedLong.context?.contextWindow, 600_000)
  const resolvedCustom = await adapter.resolveModel('xai', 'grok-custom')
  assert.equal(resolvedCustom.context?.contextWindow, 320_000)
  const resolvedUnknown = await adapter.resolveModel('xai', 'grok-9.9-unlisted')
  assert.equal(resolvedUnknown.context?.contextWindow, 640_000)

  const mergedLong = mergeXaiCatalog(options.models, [{ id: 'grok-4.7', contextWindow: 256_000 }])
  const long47 = mergedLong.find(model => model.id === 'grok-4.7')
  assert.equal(long47?.contextWindow, 600_000)
  assert.equal(long47?.standardContextWindow, 256_000)
  assert.equal(long47?.contextTier, 'long')
  const mergedCustom = mergeXaiCatalog(options.models, [{ id: 'grok-custom', name: 'custom' }])
  assert.equal(mergedCustom.find(model => model.id === 'grok-custom')?.contextWindow, 320_000)

  const defaults = resolveAdapterOptions(plainConfig(new Config({})))
  const defaultAdapter = new XaiAdapter({
    options: () => defaults,
    resolveAccessToken: async () => 'unused',
  })
  const resolvedDefault = await defaultAdapter.resolveModel('xai', 'grok-4.7')
  assert.equal(resolvedDefault.context?.contextWindow, 256_000)
  const resolvedDefaultUnknown = await defaultAdapter.resolveModel('xai', 'grok-9.9-unlisted')
  assert.equal(resolvedDefaultUnknown.context?.contextWindow, 256_000)
})

// ---------------------------------------------------------------------------
// O4.5 early budget, image estimate, compression clamp, pairing/history/cache
// ---------------------------------------------------------------------------

test('O4 first request and giant tool output trigger CONTEXT_WINDOW_EXCEEDED before token or fetch', async () => {
  const adapter = new XaiAdapter({
    options: () => resolveAdapterOptions({
      models: [{ id: 'small', contextWindow: 1_000, maxTokens: 500 }],
    }),
    resolveAccessToken: async () => {
      throw new Error('token resolver must not run after deterministic overflow')
    },
  })
  const cases = [
    [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(5_000) }] }],
    [
      { role: 'user', content: [{ type: 'text', text: 'read' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call_huge', name: 'read', arguments: '{}' }],
      },
      { role: 'tool', toolCallId: 'call_huge', content: [{ type: 'text', text: 'y'.repeat(5_000) }] },
    ],
  ]
  for (const messages of cases) {
    await assert.rejects(
      () => collect(adapter.stream({
        provider: 'xai',
        model: 'small',
        sessionId: 'first-request-overflow',
        maxTokens: 500,
        messages,
      })),
      error => error?.code === 'CONTEXT_WINDOW_EXCEEDED',
    )
  }
})

test('O4 image blocks contribute a conservative token estimate instead of metadata-only counts', () => {
  const image = {
    type: 'image',
    attachment: {
      attachmentId: 'a'.repeat(64),
      mediaType: 'image/png',
      bytes: 4_096,
      width: 4_096,
      height: 4_096,
    },
  }
  const estimate = estimateRequestTokens({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }, image] }],
  })
  assert.ok(estimate > 5_000, `expected conservative visual estimate, got ${estimate}`)
})

test('O4 first-request compaction clamps max_tokens to the heuristic remaining window', { timeout: 20_000 }, async () => {
  const requests = []
  const { server, base } = await listen((request, raw, response) => {
    requests.push(JSON.parse(raw))
    chatOk(response, 10, 1)
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${base}/v1`,
        streamIdleTimeoutMs: 2_000,
        models: [{ id: 'small', contextWindow: 1_000, maxTokens: 500 }],
      }),
      resolveAccessToken: async () => 'synthetic-token',
    })
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(3_200) }] }]
    const estimate = estimateRequestTokens({ messages })
    assert.ok(estimate > 500 && estimate < 1_000)
    await collect(adapter.stream({
      provider: 'xai',
      model: 'small',
      sessionId: 'compaction-first',
      purpose: 'compaction',
      maxTokens: 500,
      messages,
    }))
    assert.equal(requests.length, 1)
    assert.equal(requests[0].max_tokens, Math.min(500, Math.max(16, 1_000 - estimate)))
  } finally {
    await closeServer(server)
  }
})

test('O4 planRequestBudget pinpoints the critical window boundary', () => {
  assert.deepEqual(planRequestBudget({
    promptTokens: 436_000,
    contextWindow: 500_000,
    requestedMax: 64_000,
    minRemaining: 16,
  }), { overflow: false })
  assert.deepEqual(planRequestBudget({
    promptTokens: 436_001,
    contextWindow: 500_000,
    requestedMax: 64_000,
    minRemaining: 16,
  }), { overflow: true })
})

test('O4 post-compaction tool pairing rejects orphan legacy results on Responses while Chat keeps 0.1.5 standalone compatibility', () => {
  const responsesSummary = [{ role: 'user', content: [{ type: 'text', text: 'compaction summary' }] }]
  assert.throws(
    () => serializeResponsesRequest({
      provider: 'xai',
      model: 'grok-4.7',
      messages: [
        ...responsesSummary,
        {
          role: 'user',
          content: [{ type: 'tool-result', toolCallId: 'call_orphan', content: [{ type: 'text', text: 'old' }] }],
        },
      ],
    }),
    error => error?.code === 'INVALID_REQUEST',
  )
  const chatLegacy = serializeRequest({
    provider: 'xai',
    model: 'grok-4.7',
    messages: [{
      role: 'user',
      content: [{ type: 'tool-result', toolCallId: 'call_legacy', content: [{ type: 'text', text: 'old' }] }],
    }],
  })
  assert.deepEqual(chatLegacy.messages, [{ role: 'tool', tool_call_id: 'call_legacy', content: 'old' }])
})

test('O4 compacted history preserves message/reasoning/tool order and pairing', () => {
  const assistant = {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'visible' },
      { type: 'tool-call', id: 'call_keep', name: 'read', arguments: '{"file_path":"README.md"}' },
    ],
    source: {
      kind: 'model',
      provider: 'xai',
      model: 'grok-4.7',
      replayState: {
        protocol: 'responses',
        response: { id: 'resp_keep', model: 'grok-4.7', status: 'completed' },
        blocks: [
          {
            kind: 'reasoning',
            before: [{
              type: 'reasoning',
              id: 'rs_before',
              summary: [],
              encrypted_content: 'enc-before',
            }],
            items: [{
              type: 'reasoning',
              id: 'rs_reason',
              summary: [{ type: 'summary_text', text: 'visible' }],
              encrypted_content: 'enc-reason',
            }],
            after: [{
              type: 'reasoning',
              id: 'rs_after',
              summary: [],
              encrypted_content: 'enc-after',
            }],
          },
          {
            kind: 'tool-call',
            item: {
              type: 'function_call',
              id: 'fc_keep',
              call_id: 'call_keep',
              name: 'read',
              arguments: '{"file_path":"README.md"}',
            },
          },
        ],
      },
    },
  }
  const body = serializeResponsesRequest({
    provider: 'xai',
    model: 'grok-4.7',
    system: 'compaction summary',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'latest request' }] },
      assistant,
      { role: 'tool', toolCallId: 'call_keep', content: [{ type: 'text', text: 'marker' }] },
    ],
  })
  assert.deepEqual(body.input.map(item => item.type), [
    'message',
    'message',
    'reasoning',
    'reasoning',
    'reasoning',
    'function_call',
    'function_call_output',
  ])
  assert.deepEqual(body.input.slice(2, 5).map(item => item.encrypted_content), [
    'enc-before',
    'enc-reason',
    'enc-after',
  ])
  assert.equal(body.input.at(-1)?.call_id, 'call_keep')
})

test('O4 wire requests invent no cache fields, native compact endpoint or fabricated usage', { timeout: 20_000 }, async () => {
  const requests = []
  const { server, base } = await listen((request, raw, response) => {
    requests.push({ path: request.url, headers: request.headers, body: JSON.parse(raw) })
    if (request.url === '/v1/responses') responsesOk(response, 10, 2)
    else chatOk(response, 10, 2)
  })
  try {
    const chatBody = serializeRequest({
      provider: 'xai',
      model: 'grok-4.7',
      reasoningEffort: 'max',
      maxTokens: 1234,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    assert.equal(chatBody.reasoning_effort, 'xhigh')
    assert.equal(chatBody.max_tokens, 1234)
    assert.equal(Object.hasOwn(chatBody, 'max_output_tokens'), false)
    assert.equal(Object.hasOwn(chatBody, 'prompt_cache_key'), false)
    const responsesBody = serializeResponsesRequest({
      provider: 'xai',
      model: 'grok-4.7',
      reasoningEffort: 'max',
      maxTokens: 1234,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
    assert.deepEqual(responsesBody.reasoning, { effort: 'xhigh', summary: 'concise' })
    assert.equal(responsesBody.max_output_tokens, 1234)
    assert.equal(Object.hasOwn(responsesBody, 'max_tokens'), false)
    assert.equal(Object.hasOwn(responsesBody, 'prompt_cache_key'), false)
    assert.equal(JSON.stringify(responsesBody).includes('cache_control'), false)

    for (const backend of ['chat_completions', 'responses']) {
      const adapter = new XaiAdapter({
        options: () => resolveAdapterOptions({
          baseURL: `${base}/v1`,
          streamIdleTimeoutMs: 2_000,
          models: [{ id: 'grok-4.7', contextWindow: 500_000, maxTokens: 64_000, apiBackend: backend }],
        }),
        resolveAccessToken: async () => 'synthetic-token',
      })
      const chunks = await collect(adapter.stream({
        provider: 'xai',
        model: 'grok-4.7',
        sessionId: `cache-wire-${backend}`,
        messages: SMALL_MESSAGES,
      }))
      assert.deepEqual(chunks.at(-1)?.reason, { kind: 'stop' })
    }
    assert.deepEqual(requests.map(request => request.path), ['/v1/chat/completions', '/v1/responses'])
    for (const request of requests) {
      assert.equal(Object.hasOwn(request.body, 'prompt_cache_key'), false)
      assert.equal(Object.hasOwn(request.body, 'cache_control'), false)
      assert.equal(Object.hasOwn(request.body, 'compact'), false)
      assert.equal(Object.keys(request.headers).some(key => /^(x-)?cache/u.test(key)), false)
      assert.equal(request.path.includes('compact'), false)
    }
  } finally {
    await closeServer(server)
  }
})
