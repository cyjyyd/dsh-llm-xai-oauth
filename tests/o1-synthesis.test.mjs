import './isolate.mjs'
/**
 * O1 offline synthesis: pin the observed Chat Completions baseline and the
 * 0.6.0 experimental Responses route against a local HTTP mock.
 *
 * These tests prove only this plugin's request/stream behavior. They do not
 * contact xAI, do not exercise a subscription proxy, and are not a live Grok
 * or Grok Build comparison.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { projectToolUpdates } from '@deepseek-ai/dsh-llm'
import { XaiAdapter } from '../lib/adapter.js'
import { resolveAdapterOptions } from '../lib/index.js'
import { serializeResponsesRequest } from '../lib/serialize.js'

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

function adapterFor(base, apiBackend) {
  return new XaiAdapter({
    options: () => resolveAdapterOptions({
      baseURL: `${base}/v1`,
      streamIdleTimeoutMs: 2_000,
      ...apiBackend === undefined
        ? {}
        : { models: [{ id: 'grok-4.7', apiBackend }] },
    }),
    resolveAccessToken: async () => 'synthetic-o1-token',
  })
}

const tools = [{
  name: 'read',
  description: 'Read a UTF-8 file',
  parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
}]
const userMessage = { role: 'user', content: [{ type: 'text', text: 'Read README.md' }] }

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

test('O1 Chat Completions baseline pins route, wire shape, stream events, tool id, finish and usage', { timeout: 20_000 }, async () => {
  const requests = []
  const { server, base } = await listen((request, raw, response) => {
    requests.push({ path: request.url, headers: request.headers, body: JSON.parse(raw) })
    const args = '{"file_path":"README.md"}'
    sse(response, [
      chatChunk({ reasoning_content: 'read the fixture' }),
      chatChunk({ content: 'partial text' }),
      chatChunk({
        tool_calls: [{
          index: 0,
          id: 'call_o1_chat',
          type: 'function',
          function: { name: 'read', arguments: args.slice(0, 9) },
        }],
      }),
      chatChunk({
        tool_calls: [{ index: 0, function: { arguments: args.slice(9) } }],
      }, 'tool_calls', {
        prompt_tokens: 10,
        completion_tokens: 4,
        prompt_cache_hit_tokens: 2,
        completion_tokens_details: { reasoning_tokens: 1 },
      }),
      '[DONE]',
    ])
  })
  try {
    const chunks = await collect(adapterFor(base).stream({
      provider: 'xai',
      model: 'grok-4.7',
      reasoningEffort: 'high',
      sessionId: 'o1-chat-baseline',
      tools,
      messages: [userMessage],
    }))
    assert.equal(requests.length, 1)
    assert.equal(requests[0].path, '/v1/chat/completions')
    assert.equal(requests[0].body.stream, true)
    assert.deepEqual(requests[0].body.stream_options, { include_usage: true })
    assert.equal(requests[0].body.reasoning_effort, 'high')
    assert.equal(requests[0].body.tools[0].function.name, 'read')
    assert.deepEqual(requests[0].body.messages, [{ role: 'user', content: 'Read README.md' }])
    assert.equal(requests[0].headers['user-agent'], 'xai-grok-workspace/1.0.98')

    const toolBlock = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')?.block
    assert.deepEqual(toolBlock, {
      type: 'tool-call',
      id: 'call_o1_chat',
      name: 'read',
      arguments: '{"file_path":"README.md"}',
    })
    assert.deepEqual(chunks.find(chunk => chunk.type === 'usage')?.usage, {
      inputTokens: 8,
      outputTokens: 4,
      cacheReadTokens: 2,
      reasoningTokens: 1,
    })
    assert.deepEqual(chunks.at(-1)?.reason, { kind: 'tool-calls' })
  } finally {
    await closeServer(server)
  }
})

test('O1 Chat Completions errors after partial output do not retry or replay', { timeout: 20_000 }, async () => {
  let requests = 0
  const { server, base } = await listen((_request, _raw, response) => {
    requests += 1
    sse(response, [
      chatChunk({ content: 'partial before error' }),
      'not-json-at-all',
    ])
  })
  try {
    const chunks = []
    let failure
    try {
      for await (const chunk of adapterFor(base).stream({
        provider: 'xai',
        model: 'grok-4.7',
        sessionId: 'o1-chat-error',
        tools,
        messages: [userMessage],
      })) chunks.push(chunk)
    } catch (error) {
      failure = error
    }
    assert.equal(requests, 1)
    assert.equal(failure?.code, 'MALFORMED_RESPONSE')
    assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta'])
  } finally {
    await closeServer(server)
  }
})

test('O1 Responses partial output followed by response.failed throws without refresh or replay', { timeout: 20_000 }, async () => {
  let requests = 0
  let refreshes = 0
  const { server, base } = await listen((request, _raw, response) => {
    requests += 1
    assert.equal(request.url, '/v1/responses')
    sse(response, [
      { type: 'response.output_text.delta', output_index: 0, delta: 'partial before failure' },
      {
        type: 'response.failed',
        response: { status: 'failed', error: { code: 'server_error', message: 'synthetic backend failure' } },
      },
    ])
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${base}/v1`,
        streamIdleTimeoutMs: 2_000,
        models: [{ id: 'grok-4.7', apiBackend: 'responses' }],
      }),
      resolveAccessToken: async () => 'synthetic-o1-token',
      refreshAccessToken: async () => {
        refreshes += 1
        return 'unexpected-refresh'
      },
    })
    const chunks = []
    let failure
    try {
      for await (const chunk of adapter.stream({
        provider: 'xai',
        model: 'grok-4.7',
        sessionId: 'o1-responses-error',
        tools,
        messages: [userMessage],
      })) chunks.push(chunk)
    } catch (error) {
      failure = error
    }
    assert.equal(requests, 1)
    assert.equal(refreshes, 0)
    assert.equal(failure?.code, 'SERVER')
    assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta'])
  } finally {
    await closeServer(server)
  }
})

test('O1 Chat Completions and Responses surface ABORTED once without retry', { timeout: 20_000 }, async () => {
  for (const apiBackend of [undefined, 'responses']) {
    let requests = 0
    const { server, base } = await listen((_request, _raw, response) => {
      requests += 1
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const frame = apiBackend === 'responses'
        ? { type: 'response.output_text.delta', output_index: 0, delta: 'partial' }
        : chatChunk({ content: 'partial' })
      response.write(`data: ${JSON.stringify(frame)}\n\n`)
    })
    try {
      const adapter = adapterFor(base, apiBackend)
      const controller = new AbortController()
      const iterator = adapter.stream({
        provider: 'xai',
        model: 'grok-4.7',
        sessionId: `o1-abort-${apiBackend ?? 'chat'}`,
        tools,
        messages: [userMessage],
        signal: controller.signal,
      })[Symbol.asyncIterator]()
      const first = await iterator.next()
      assert.equal(first.value?.type, 'block-start')
      controller.abort('o1-test-abort')
      let failure
      const seen = [first.value.type]
      while (true) {
        try {
          const result = await iterator.next()
          if (result.done) break
          seen.push(result.value.type)
        } catch (error) {
          failure = error
          break
        }
      }
      assert.equal(requests, 1)
      assert.equal(failure?.code, 'ABORTED')
      assert.deepEqual(seen, ['block-start', 'text-delta'])
    } finally {
      await closeServer(server)
    }
  }
})

test('O1 Responses refreshes once on a pre-output 401 and does not duplicate output', { timeout: 20_000 }, async () => {
  let requests = 0
  let refreshes = 0
  const auth = []
  const { server, base } = await listen((request, _raw, response) => {
    requests += 1
    auth.push(request.headers.authorization)
    if (requests === 1) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'synthetic expired token' } }))
      return
    }
    sse(response, [
      { type: 'response.output_text.delta', output_index: 0, delta: 'OK' },
      {
        type: 'response.completed',
        response: {
          id: 'resp_o1_auth',
          status: 'completed',
          output: [{
            type: 'message',
            id: 'msg_o1_auth',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'OK' }],
          }],
          usage: { input_tokens: 5, output_tokens: 1 },
        },
      },
    ])
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${base}/v1`,
        streamIdleTimeoutMs: 2_000,
        models: [{ id: 'grok-4.7', apiBackend: 'responses' }],
      }),
      resolveAccessToken: async () => 'stale-token',
      refreshAccessToken: async (connection, rejected) => {
        void connection
        refreshes += 1
        assert.equal(rejected, 'stale-token')
        return 'fresh-token'
      },
    })
    const chunks = await collect(adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      sessionId: 'o1-responses-auth',
      tools,
      messages: [userMessage],
    }))
    assert.equal(requests, 2)
    assert.equal(refreshes, 1)
    assert.deepEqual(auth, ['Bearer stale-token', 'Bearer fresh-token'])
    assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'OK')
    assert.deepEqual(chunks.at(-1)?.reason, { kind: 'stop' })
  } finally {
    await closeServer(server)
  }
})

test('O1 rc.4 host strips developer tool-change messages for routes without toolUpdate', () => {
  // rc.4's agent-loop appends developer tool-addition/tool-removal messages
  // when the session tool set changes, but dsh-llm's projectToolUpdates()
  // removes them (and flattens deferLoading) for a route that does not
  // declare toolUpdate. This adapter does not declare toolUpdate.
  const toolsWithDeferred = [
    { name: 'read', description: 'Read', parameters: { type: 'object' } },
    { name: 'later', description: 'Loaded later', parameters: { type: 'object' }, deferLoading: true },
  ]
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    {
      id: 'dev_tool_update_1',
      role: 'developer',
      content: [{ type: 'tool-addition', toolName: 'later' }],
    },
  ]
  const projected = projectToolUpdates(messages, toolsWithDeferred, undefined, {
    tools: [],
    updates: [],
  })
  assert.equal(projected.messages.some(message => message.role === 'developer'), false)
  assert.equal(projected.tools.length, 2)
  assert.equal(projected.tools.some(tool => Object.hasOwn(tool, 'deferLoading')), false)

  const adapter = adapterFor('http://127.0.0.1:1')
  return adapter.resolveModel('xai', 'grok-4.7').then((resolved) => {
    assert.equal(resolved.toolUpdate, undefined)
    const body = serializeResponsesRequest({
      provider: 'xai',
      model: 'grok-4.7',
      messages,
    })
    assert.deepEqual(body.input, [{ type: 'message', role: 'user', content: 'hi' }])
  })
})
