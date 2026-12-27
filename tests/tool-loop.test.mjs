import './isolate.mjs'
/**
 * 0.6.0 local synthetic tool-loop benchmark.
 *
 * Drives the provider adapter registered by `apply()` against a local mock
 * xAI endpoint, executes one read-only repository tool over the non-private
 * toy fixture, and sends the tool result back in the next turn. No real Grok
 * request, login, or cost is involved; this is a local replay, not a live run.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { apply } from '../lib/index.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const REPLAY = JSON.parse(await readFile(join(ROOT, 'tests/fixtures/tool-loop-replay.json'), 'utf8'))
const FIXTURE_DIR = join(ROOT, REPLAY.fixtureRepo)

function listen(handler) {
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      Promise.resolve(handler(request, Buffer.concat(chunks).toString(), response)).catch(error => {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'mock_failure', message: String(error) }))
      })
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }))
  })
}

function closeServer(server) {
  return new Promise(resolve => server.close(resolve))
}

function json(response, body) {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

function sse(response, frames) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const frame of frames) {
    response.write(`data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`)
  }
  response.end()
}

function chunk(delta, finishReason, usage) {
  return {
    choices: [{ delta, ...finishReason === undefined ? {} : { finish_reason: finishReason } }],
    ...usage === undefined ? {} : { usage },
  }
}

async function collect(stream) {
  const chunks = []
  for await (const value of stream) chunks.push(value)
  return chunks
}

const ENV_KEYS = ['HOME', 'USERPROFILE', 'DSH_HOME', 'DSH_XAI_OAUTH_NO_LOGIN', 'GROK_OAUTH_BASE']
  .concat(['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'])

async function withRegisteredAdapter({ listing, handler }, run) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-tool-loop-'))
  const authFile = join(home, '.grok-bridge', 'auth.json')
  await mkdir(dirname(authFile), { recursive: true })
  await writeFile(authFile, JSON.stringify({
    access_token: 'synthetic-tool-loop-access',
    refresh_token: null,
    expires_at: Date.now() + 3_600_000,
  }))

  const requests = []
  const { server, base } = await listen((request, raw, response) => {
    const url = new URL(request.url, base)
    let body
    try {
      body = raw === '' ? undefined : JSON.parse(raw)
    } catch {
      body = raw
    }
    const entry = { path: `${url.pathname}${url.search}`, method: request.method, headers: request.headers, body }
    requests.push(entry)
    if (url.pathname.endsWith('/billing')) {
      json(response, { config: { creditUsagePercent: 10 }, currentPeriod: { type: 'weekly', end: '2026-12-21T00:00:00Z' } })
      return
    }
    if (url.pathname.endsWith('/user')) {
      json(response, { subscriptionTier: 'SuperGrok' })
      return
    }
    if (url.pathname.endsWith('/models')) {
      json(response, { data: listing })
      return
    }
    return handler(entry, response)
  })

  const saved = new Map(ENV_KEYS.map(key => [key, process.env[key]]))
  let registered
  let catalogReady
  const catalogUpdated = new Promise(resolve => { catalogReady = resolve })
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    llm: {
      registerAdapter(providers, adapter) {
        assert.deepEqual(providers, ['xai'])
        registered = adapter
        return { replace() {} }
      },
    },
    get: () => undefined,
    emit(event) { if (event === 'llm/models-updated') catalogReady() },
    on: () => {},
    effect: run => { run(); return () => {} },
    inject: () => {},
  }
  try {
    for (const key of ENV_KEYS) delete process.env[key]
    process.env.HOME = home
    process.env.USERPROFILE = home
    process.env.DSH_HOME = join(home, '.dsh')
    process.env.DSH_XAI_OAUTH_NO_LOGIN = '1'
    await apply(ctx, { baseURL: `${base}/v1`, clientVersion: '1.0.98', clientMode: 'cli' })
    await Promise.race([
      catalogUpdated,
      new Promise((_, reject) => setTimeout(() => reject(new Error('live catalog update did not arrive')), 3_000)),
    ])
    assert.notEqual(registered, undefined, 'apply() did not register the xai adapter')
    assert.equal(typeof registered.stream, 'function')
    await run({ registered, requests })
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await closeServer(server)
  }
}

test('the pinned replay is local/synthetic and names the measured route and client headers', () => {
  assert.equal(REPLAY.kind, 'local-synthetic-replay')
  assert.equal(REPLAY.realGrokRun, false)
  assert.equal(Object.hasOwn(REPLAY, 'grokBuildReference'), false)
  assert.equal(REPLAY.dsh.hostContract, '@deepseek-ai/dsh-llm@0.3.0-rc.1')
  assert.equal(REPLAY.dsh.model, 'grok-4.7')
  assert.equal(REPLAY.dsh.reasoningEffort, 'high')
  assert.equal(REPLAY.dsh.apiBackend, 'responses')
  assert.equal(REPLAY.dsh.expectedRoute, '/v1/responses')
  assert.equal(REPLAY.chatBaseline.expectedRoute, '/v1/chat/completions')
  assert.equal(REPLAY.chatBaseline.reasoningField, 'reasoning_content')
  assert.deepEqual(REPLAY.dsh.expectedRequest.include, ['reasoning.encrypted_content'])
  assert.equal(REPLAY.dsh.expectedRequest.store, false)
  assert.deepEqual(REPLAY.officialDocs.urls, [
    'https://docs.grok.com/developers/grok-4-7',
    'https://docs.grok.com/developers/rest-api-reference/inference/responses',
    'https://docs.grok.com/build/features/sessions',
  ])
  assert.match(REPLAY.officialDocs.usage, /reference URLs only/u)
  assert.equal(REPLAY.officialDocs.contentCopied, false)
  const readme = readFile(join(FIXTURE_DIR, 'README.md'), 'utf8')
  return readme.then(text => assert.match(text, new RegExp(REPLAY.dsh.turn1.expectedMarker)))
})

test('first read-only repo tool -> follow-up replays encrypted reasoning and the fixture result on the Responses route', { timeout: 20_000 }, async () => {
  const turn1 = REPLAY.dsh.turn1
  const modelsListing = [{
    id: 'grok-4.7',
    name: 'Grok 4.7',
    context_window: 500_000,
    max_output_tokens: 64_000,
    api_backend: 'responses',
    reasoning_effort: 'high',
    supports_reasoning_effort: true,
  }]
  await withRegisteredAdapter({
    listing: modelsListing,
    handler(entry, response) {
      if (!entry.path.startsWith('/v1/responses')) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'not_found', path: entry.path }))
        return
      }
      const hasToolOutput = Array.isArray(entry.body.input)
        && entry.body.input.some(item => item?.type === 'function_call_output')
      if (!hasToolOutput) {
        sse(response, [
          { type: 'response.created', response: { id: 'resp_fixture_1', status: 'in_progress' } },
          {
            type: 'response.reasoning_summary_text.delta',
            output_index: 0,
            delta: turn1.reasoning,
          },
          {
            type: 'response.output_item.added',
            output_index: 1,
            item: {
              type: 'function_call',
              id: turn1.toolCall.itemId,
              call_id: turn1.toolCall.id,
              name: turn1.toolCall.name,
              arguments: '',
            },
          },
          {
            type: 'response.function_call_arguments.delta',
            output_index: 1,
            delta: turn1.toolCall.arguments.slice(0, 12),
          },
          {
            type: 'response.function_call_arguments.delta',
            output_index: 1,
            delta: turn1.toolCall.arguments.slice(12),
          },
          {
            type: 'response.output_item.done',
            output_index: 1,
            item: {
              type: 'function_call',
              id: turn1.toolCall.itemId,
              call_id: turn1.toolCall.id,
              name: turn1.toolCall.name,
              arguments: turn1.toolCall.arguments,
              status: 'completed',
            },
          },
          {
            type: 'response.completed',
            response: {
              id: 'resp_fixture_1',
              model: REPLAY.dsh.model,
              status: 'completed',
              output: [
                {
                  type: 'reasoning',
                  id: turn1.reasoningItemId,
                  summary: [{ type: 'summary_text', text: turn1.reasoning }],
                  encrypted_content: turn1.encryptedReasoning,
                  status: 'completed',
                },
                {
                  type: 'function_call',
                  id: turn1.toolCall.itemId,
                  call_id: turn1.toolCall.id,
                  name: turn1.toolCall.name,
                  arguments: turn1.toolCall.arguments,
                  status: 'completed',
                },
              ],
              usage: {
                input_tokens: 100,
                output_tokens: 10,
                total_tokens: 110,
                input_tokens_details: { cached_tokens: 0 },
                output_tokens_details: { reasoning_tokens: 5 },
              },
            },
          },
        ])
        return
      }
      const output = entry.body.input.find(item => item?.type === 'function_call_output')
      const outputText = typeof output?.output === 'string' ? output.output : ''
      const answer = outputText.includes(REPLAY.dsh.turn2.expectedMarker)
        ? REPLAY.dsh.turn2.answer
        : `TOOL_RESULT_MISSING: ${JSON.stringify(outputText)}`
      sse(response, [
        { type: 'response.output_text.delta', output_index: 0, delta: answer },
        {
          type: 'response.completed',
          response: {
            id: 'resp_fixture_2',
            model: REPLAY.dsh.model,
            status: 'completed',
            output: [{
              type: 'message',
              id: 'msg_fixture_2',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: answer }],
            }],
            usage: {
              input_tokens: 140,
              output_tokens: 12,
              total_tokens: 152,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            },
          },
        },
      ])
    },
  }, async ({ registered, requests }) => {
    const tools = [{
      name: 'read',
      description: 'Read a UTF-8 file',
      parameters: {
        type: 'object',
        properties: { file_path: { type: 'string' } },
        required: ['file_path'],
      },
    }]
    const baseOptions = {
      provider: 'xai',
      model: REPLAY.dsh.model,
      reasoningEffort: REPLAY.dsh.reasoningEffort,
      sessionId: 'tool-loop-fixture-session',
      tools,
    }
    const userMessage = { role: 'user', content: [{ type: 'text', text: REPLAY.dsh.turn1.prompt }] }
    const first = await collect(registered.stream({ ...baseOptions, messages: [userMessage] }))
    assert.equal(first.at(-1)?.type, 'finish')
    assert.equal(first.at(-1)?.reason.kind, 'tool-calls')
    assert.equal(first.at(-1)?.replayState?.protocol, 'responses')
    assert.equal(first.at(-1)?.replayState?.blocks?.length, 2)
    const assistantContent = first.filter(value => value.type === 'block-end').map(value => value.block)
    assert.deepEqual(assistantContent, [
      { type: 'reasoning', text: REPLAY.dsh.turn1.reasoning },
      {
        type: 'tool-call',
        id: REPLAY.dsh.turn1.toolCall.id,
        name: REPLAY.dsh.turn1.toolCall.name,
        arguments: REPLAY.dsh.turn1.toolCall.arguments,
      },
    ])

    // Drive the same Host assembler the agent loop uses, including the
    // ReplayEnvelope attached to the assistant message's model source.
    const assembler = new BlockAssembler()
    for (const value of first) assembler.push(value)
    assert.deepEqual(assembler.blocks(), assistantContent)
    const hostAssistantMessage = assembler.message({
      provider: 'xai',
      model: REPLAY.dsh.model,
      replayState: assembler.replayState,
    })

    const parsedArguments = JSON.parse(assistantContent[1].arguments)
    const fixtureText = await readFile(join(FIXTURE_DIR, parsedArguments.file_path), 'utf8')
    assert.match(fixtureText, new RegExp(REPLAY.dsh.turn1.expectedMarker))
    const followUpMessages = [
      userMessage,
      hostAssistantMessage,
      { role: 'tool', toolCallId: assistantContent[1].id, content: [{ type: 'text', text: fixtureText }] },
    ]
    const second = await collect(registered.stream({ ...baseOptions, messages: followUpMessages }))
    assert.equal(second.at(-1)?.type, 'finish')
    assert.equal(second.at(-1)?.reason.kind, 'stop')
    const finalText = second
      .filter(value => value.type === 'text-delta')
      .map(value => value.text)
      .join('')
    assert.match(finalText, new RegExp(REPLAY.dsh.turn2.expectedMarker))
    assert.equal(finalText, REPLAY.dsh.turn2.answer)

    const responseRequests = requests.filter(entry => entry.path.startsWith('/v1/responses'))
    assert.equal(responseRequests.length, 2, 'the local replay must issue two measured inference requests')
    assert.equal(requests.some(entry => entry.path.startsWith('/v1/chat/completions')), false)
    for (const request of responseRequests) {
      assert.equal(request.method, 'POST')
      assert.equal(request.headers['x-grok-client-version'], '1.0.98')
      assert.equal(request.headers['x-grok-client-mode'], 'cli')
      assert.equal(request.headers['user-agent'], REPLAY.dsh.expectedClientHeaders['user-agent'])
      assert.equal(request.headers.authorization, 'Bearer synthetic-tool-loop-access')
      assert.equal(request.body.model, REPLAY.dsh.model)
      assert.deepEqual(request.body.reasoning, { effort: REPLAY.dsh.reasoningEffort, summary: 'concise' })
      assert.equal(request.body.store, REPLAY.dsh.expectedRequest.store)
      assert.deepEqual(request.body.include, REPLAY.dsh.expectedRequest.include)
      assert.equal(request.body.stream, true)
      assert.equal(request.body.tools[0].type, 'function')
      assert.equal(request.body.tools[0].name, 'read')
    }
    assert.deepEqual(responseRequests[0].body.input, [{
      type: 'message',
      role: 'user',
      content: REPLAY.dsh.turn1.prompt,
    }])
    const followUp = responseRequests[1].body
    assert.deepEqual(followUp.input, [
      { type: 'message', role: 'user', content: REPLAY.dsh.turn1.prompt },
      {
        type: 'reasoning',
        id: turn1.reasoningItemId,
        summary: [{ type: 'summary_text', text: turn1.reasoning }],
        encrypted_content: turn1.encryptedReasoning,
      },
      {
        type: 'function_call',
        id: turn1.toolCall.itemId,
        call_id: turn1.toolCall.id,
        name: turn1.toolCall.name,
        arguments: turn1.toolCall.arguments,
      },
      {
        type: 'function_call_output',
        call_id: turn1.toolCall.id,
        output: fixtureText,
      },
    ])
  })
})

test('a chat_completions catalog model keeps the existing two-turn Chat Completions replay', { timeout: 20_000 }, async () => {
  const turn1 = REPLAY.dsh.turn1
  await withRegisteredAdapter({
    listing: [{
      id: 'grok-4.7',
      name: 'Grok 4.7',
      context_window: 500_000,
      max_output_tokens: 64_000,
      api_backend: 'chat_completions',
    }],
    handler(entry, response) {
      if (!entry.path.startsWith('/v1/chat/completions')) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'not_found', path: entry.path }))
        return
      }
      const isFirst = !entry.body.messages.some(message => message.role === 'tool')
      if (isFirst) {
        const args = turn1.toolCall.arguments
        const split = Math.floor(args.length / 2)
        sse(response, [
          chunk({ reasoning_content: turn1.reasoning }),
          chunk({ tool_calls: [{ index: 0, id: turn1.toolCall.id, type: 'function', function: { name: turn1.toolCall.name, arguments: args.slice(0, split) } }] }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: args.slice(split) } }] }),
          chunk({}, 'tool_calls', { prompt_tokens: 100, completion_tokens: 10 }),
          '[DONE]',
        ])
        return
      }
      const toolMessage = entry.body.messages.find(message => message.role === 'tool')
      const toolContent = typeof toolMessage?.content === 'string' ? toolMessage.content : ''
      const answer = toolContent.includes(REPLAY.dsh.turn2.expectedMarker)
        ? REPLAY.dsh.turn2.answer
        : `TOOL_RESULT_MISSING: ${JSON.stringify(toolContent)}`
      sse(response, [
        chunk({ content: answer }),
        chunk({}, 'stop', { prompt_tokens: 140, completion_tokens: 12 }),
        '[DONE]',
      ])
    },
  }, async ({ registered, requests }) => {
    const tools = [{
      name: 'read',
      description: 'Read a UTF-8 file',
      parameters: {
        type: 'object',
        properties: { file_path: { type: 'string' } },
        required: ['file_path'],
      },
    }]
    const baseOptions = {
      provider: 'xai',
      model: REPLAY.dsh.model,
      reasoningEffort: REPLAY.dsh.reasoningEffort,
      sessionId: 'tool-loop-chat-fallback',
      tools,
    }
    const userMessage = { role: 'user', content: [{ type: 'text', text: REPLAY.dsh.turn1.prompt }] }
    const first = await collect(registered.stream({ ...baseOptions, messages: [userMessage] }))
    assert.equal(first.at(-1)?.reason.kind, 'tool-calls')
    const assistantContent = first.filter(value => value.type === 'block-end').map(value => value.block)
    const parsedArguments = JSON.parse(assistantContent[1].arguments)
    const fixtureText = await readFile(join(FIXTURE_DIR, parsedArguments.file_path), 'utf8')
    const second = await collect(registered.stream({
      ...baseOptions,
      messages: [
        userMessage,
        { role: 'assistant', content: assistantContent },
        { role: 'tool', toolCallId: assistantContent[1].id, content: [{ type: 'text', text: fixtureText }] },
      ],
    }))
    assert.equal(second.at(-1)?.reason.kind, 'stop')
    const finalText = second.filter(value => value.type === 'text-delta').map(value => value.text).join('')
    assert.equal(finalText, REPLAY.dsh.turn2.answer)

    const chatRequests = requests.filter(entry => entry.path.startsWith('/v1/chat/completions'))
    assert.equal(chatRequests.length, 2)
    assert.equal(requests.some(entry => entry.path.startsWith('/v1/responses')), false)
    for (const request of chatRequests) {
      assert.equal(request.body.model, REPLAY.dsh.model)
      assert.equal(request.body.reasoning_effort, REPLAY.dsh.reasoningEffort)
      assert.equal(request.headers['user-agent'], REPLAY.dsh.expectedClientHeaders['user-agent'])
    }
    assert.equal(chatRequests[1].body.messages[1].role, 'assistant')
    assert.equal(chatRequests[1].body.messages[1].reasoning_content, REPLAY.dsh.turn1.reasoning)
    assert.equal(chatRequests[1].body.messages[2].role, 'tool')
    assert.match(chatRequests[1].body.messages[2].content, new RegExp(REPLAY.dsh.turn1.expectedMarker))
  })
})
