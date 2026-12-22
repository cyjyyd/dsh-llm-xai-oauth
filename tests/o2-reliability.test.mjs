import './isolate.mjs'
/**
 * O2 offline reliability counterexamples and checks for the experimental
 * Responses route plus the shared serializer/auth/budget boundaries.
 *
 * Everything here is local synthetic mock traffic. It is not a live xAI/Grok
 * request, not a subscription-proxy probe, and not a native Grok Build run.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BlockAssembler, LlmError, projectToolUpdates } from '@deepseek-ai/dsh-llm'
import { XaiAdapter } from '../lib/adapter.js'
import { apply, resolveAdapterOptions } from '../lib/index.js'
import { serializeRequest, serializeResponsesRequest } from '../lib/serialize.js'
import { mapResponsesUsage, mapUsage, translate, translateResponses } from '../lib/translate.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const REPLAY = JSON.parse(await readFile(join(ROOT, 'tests/fixtures/tool-loop-replay.json'), 'utf8'))
const FIXTURE_DIR = join(ROOT, REPLAY.fixtureRepo)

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

function completed(output, overrides = {}) {
  return {
    type: 'response.completed',
    response: {
      id: 'resp_o2',
      model: 'grok-4.7',
      status: 'completed',
      output,
      usage: { input_tokens: 20, output_tokens: 6 },
      ...overrides,
    },
  }
}

async function* payloads(events) {
  for (const event of events) yield typeof event === 'string' ? event : JSON.stringify(event)
}

async function collect(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function blockEnds(chunks) {
  return chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
}

function requestsAdapter(base, backend = 'responses', token = 'synthetic-o2-token', extra = {}) {
  return new XaiAdapter({
    options: () => resolveAdapterOptions({
      baseURL: `${base}/v1`,
      streamIdleTimeoutMs: extra.streamIdleTimeoutMs ?? 2_000,
      models: [{ id: 'grok-4.7', contextWindow: 500_000, maxTokens: 64_000, apiBackend: backend }],
    }),
    resolveAccessToken: async () => token,
    ...extra.refreshAccessToken === undefined ? {} : { refreshAccessToken: extra.refreshAccessToken },
  })
}

// ---------------------------------------------------------------------------
// O2.2 partial blocks vs terminal-only canonical items
// ---------------------------------------------------------------------------

test('O2 Responses reconciles a streamed call and a terminal-only call without the unbound fallback', async () => {
  const chunks = await collect(translateResponses(payloads([
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'function_call', id: 'fc_b', call_id: 'call_b', name: 'read', arguments: '' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"file_path":"notes.txt"}' },
    completed([
      {
        type: 'function_call',
        id: 'fc_a',
        call_id: 'call_a',
        name: 'read',
        arguments: '{"file_path":"README.md"}',
        status: 'completed',
      },
      {
        type: 'function_call',
        id: 'fc_b',
        call_id: 'call_b',
        name: 'read',
        arguments: '{"file_path":"notes.txt"}',
        status: 'completed',
      },
    ]),
  ])))
  const blocks = blockEnds(chunks)
  assert.equal(blocks.length, 2, 'both the streamed and terminal-only calls must survive')
  const byId = new Map(blocks.map(block => [block.id, block]))
  assert.deepEqual(byId.get('call_a'), {
    type: 'tool-call',
    id: 'call_a',
    name: 'read',
    arguments: '{"file_path":"README.md"}',
  })
  assert.deepEqual(byId.get('call_b'), {
    type: 'tool-call',
    id: 'call_b',
    name: 'read',
    arguments: '{"file_path":"notes.txt"}',
  })
  assert.deepEqual(chunks.at(-1)?.reason, { kind: 'tool-calls' })
  const metas = chunks.at(-1)?.replayState?.blocks ?? []
  assert.equal(metas.length, 2)
  for (const block of blocks) {
    const meta = metas.find(entry => entry.kind === 'tool-call' && entry.item?.call_id === block.id)
    assert.equal(meta?.item?.arguments, block.arguments)
  }
})

test('O2 Responses rejects distinct canonical function_call items that reuse one call_id before completing tools', async () => {
  // One assistant turn's tool calls must have a unique call_id each:
  // serialize.ts assertToolPairing rejects duplicate call ids on replay and
  // the Host could execute both side-effecting tools before a later replay
  // failure. Distinct canonical items (different output_index/item_id) that
  // reuse one call_id are MALFORMED_RESPONSE, never completed tool-calls.
  const chunks = []
  let failure
  try {
    for await (const chunk of translateResponses(payloads([
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: 'fc_same_0', call_id: 'call_same', name: 'read', arguments: '' },
    },
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'function_call', id: 'fc_mid', call_id: 'call_mid', name: 'read', arguments: '' },
    },
    {
      type: 'response.output_item.added',
      output_index: 2,
      item: { type: 'function_call', id: 'fc_same_2', call_id: 'call_same', name: 'write', arguments: '' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"file_path":' },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"file_path":"READ' },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"file_path":"notes.txt"}' },
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: '"package.json"}' },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: 'ME.md"}' },
    completed([
      {
        type: 'function_call',
        id: 'fc_same_0',
        call_id: 'call_same',
        name: 'read',
        arguments: '{"file_path":"README.md"}',
      },
      {
        type: 'function_call',
        id: 'fc_mid',
        call_id: 'call_mid',
        name: 'read',
        arguments: '{"file_path":"notes.txt"}',
      },
      {
        type: 'function_call',
        id: 'fc_same_2',
        call_id: 'call_same',
        name: 'write',
        arguments: '{"file_path":"package.json"}',
      },
    ]),
    ]))) {
      chunks.push(chunk)
    }
  } catch (error) {
    failure = error
  }
  assert.equal(failure?.code, 'MALFORMED_RESPONSE')
  assert.match(String(failure?.message), /call_id|tool call id/iu)
  assert.equal(chunks.some(chunk => chunk.type === 'finish'), false)
  assert.equal(
    chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'),
    false,
    'no complete executable tool call may be emitted before the duplicate call_id rejection',
  )
})

test('O2 Responses accepts normal parallel calls with unique call_id and interleaved arguments', async () => {
  const chunks = await collect(translateResponses(payloads([
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: 'fc_parallel_0', call_id: 'call_parallel_a', name: 'read', arguments: '' },
    },
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'function_call', id: 'fc_parallel_1', call_id: 'call_parallel_b', name: 'search', arguments: '' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"query":"blue-lantern"}' },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"file_path":"README.md"}' },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '' },
    completed([
      {
        type: 'function_call',
        id: 'fc_parallel_0',
        call_id: 'call_parallel_a',
        name: 'read',
        arguments: '{"file_path":"README.md"}',
      },
      {
        type: 'function_call',
        id: 'fc_parallel_1',
        call_id: 'call_parallel_b',
        name: 'search',
        arguments: '{"query":"blue-lantern"}',
      },
    ]),
  ])))
  const blocks = blockEnds(chunks)
  assert.deepEqual(blocks, [
    { type: 'tool-call', id: 'call_parallel_a', name: 'read', arguments: '{"file_path":"README.md"}' },
    { type: 'tool-call', id: 'call_parallel_b', name: 'search', arguments: '{"query":"blue-lantern"}' },
  ])
  assert.deepEqual(chunks.at(-1)?.reason, { kind: 'tool-calls' })
  assert.equal(chunks.at(-1)?.replayState?.blocks?.length, 2)
})

test('O2 Responses treats duplicate events for the same output_index/item as idempotent', async () => {
  const item = {
    type: 'function_call',
    id: 'fc_same_item',
    call_id: 'call_same_item',
    name: 'read',
    arguments: '{"file_path":"README.md"}',
  }
  const added = { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } }
  const done = { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed' } }
  const chunks = await collect(translateResponses(payloads([
    added,
    added,
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_same_item', delta: item.arguments },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_same_item', delta: item.arguments },
    done,
    done,
    completed([{ ...item, status: 'completed' }]),
  ])))
  const blocks = blockEnds(chunks)
  assert.deepEqual(blocks, [{
    type: 'tool-call',
    id: 'call_same_item',
    name: 'read',
    arguments: item.arguments,
  }])
  assert.deepEqual(chunks.at(-1)?.reason, { kind: 'tool-calls' })
  assert.equal(chunks.at(-1)?.replayState?.blocks?.length, 1)
})

test('O2 Responses materializes a terminal-only message in a mixed stream and keeps missing deltas reconcilable', async () => {
  const chunks = await collect(translateResponses(payloads([
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"file_path":"README.md"}' },
    completed([
      {
        type: 'message',
        id: 'msg_terminal',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'I will read it.' }],
      },
      {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_1',
        name: 'read',
        arguments: '{"file_path":"README.md"}',
        status: 'completed',
      },
    ]),
  ])))
  const blocks = blockEnds(chunks)
  assert.equal(blocks.some(block => block.type === 'text' && block.text === 'I will read it.'), true)
  assert.equal(blocks.some(block => block.type === 'tool-call' && block.id === 'call_1'), true)
  assert.equal(chunks.at(-1)?.reason.kind, 'tool-calls')
  assert.equal(chunks.at(-1)?.replayState?.blocks?.length, blocks.length)
})

test('O2 Responses reconciles duplicate and out-of-order events plus missing deltas from canonical items', async () => {
  const item = {
    type: 'function_call',
    id: 'fc_order',
    call_id: 'call_order',
    name: 'read',
    arguments: '{"file_path":"README.md"}',
  }
  const chunks = await collect(translateResponses(payloads([
    // A delta may arrive before output_item.added and be duplicated.
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_order', delta: '{"file_path":' },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_order', delta: '{"file_path":' },
    // A done event carries the canonical arguments when deltas are missing/duplicated.
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_order', arguments: item.arguments },
    { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed' } },
    completed([{ ...item, status: 'completed' }]),
  ])))
  const blocks = blockEnds(chunks)
  assert.equal(blocks.length, 1)
  assert.deepEqual(blocks[0], {
    type: 'tool-call',
    id: 'call_order',
    name: 'read',
    arguments: '{"file_path":"README.md"}',
  })
  assert.equal(chunks.at(-1)?.replayState?.blocks?.length, 1)
  assert.equal(chunks.at(-1)?.replayState?.blocks?.[0]?.item?.arguments, item.arguments)
})

test('O2 Responses rejects a function_call item without a valid call_id instead of completing it', async () => {
  for (const badCallId of [undefined, '', '   ', 42]) {
    const item = {
      type: 'function_call',
      id: 'fc_bad',
      name: 'read',
      arguments: '{}',
      ...badCallId === undefined ? {} : { call_id: badCallId },
    }
    await assert.rejects(
      () => collect(translateResponses(payloads([completed([item])]))),
      (error) => {
        assert.equal(error?.code, 'MALFORMED_RESPONSE')
        assert.match(String(error?.message), /call_id/u)
        return true
      },
    )
  }
})

test('O2 Responses explicitly rejects unsupported output items and image content', async () => {
  await assert.rejects(
    () => collect(translateResponses(payloads([completed([{ type: 'web_search_call', id: 'ws_1' }])]))),
    (error) => {
      assert.equal(error?.code, 'UNSUPPORTED_CONTENT')
      assert.match(String(error?.message), /web_search_call/u)
      return true
    },
  )
  await assert.rejects(
    () => collect(translateResponses(payloads([completed([{
      type: 'message',
      id: 'msg_img',
      role: 'assistant',
      content: [{ type: 'output_image', image_url: 'data:image/png;base64,AAAA' }],
    }])]))),
    (error) => {
      assert.equal(error?.code, 'UNSUPPORTED_CONTENT')
      assert.match(String(error?.message), /output_image/u)
      return true
    },
  )
  await assert.rejects(
    () => collect(translateResponses(payloads([{
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'image_generation_call', id: 'img_1' },
    }]))),
    (error) => {
      assert.equal(error?.code, 'UNSUPPORTED_CONTENT')
      return true
    },
  )
})

test('O2 Responses preserves ordered empty-summary and trailing opaque reasoning without losing it', async () => {
  const hidden = {
    type: 'reasoning',
    id: 'rs_hidden',
    summary: [],
    encrypted_content: 'encrypted-hidden',
    status: 'completed',
  }
  const visible = {
    type: 'reasoning',
    id: 'rs_visible',
    summary: [{ type: 'summary_text', text: 'visible thought' }],
    encrypted_content: 'encrypted-visible',
    status: 'completed',
  }
  const tail = {
    type: 'reasoning',
    id: 'rs_tail',
    summary: [],
    encrypted_content: 'encrypted-tail',
    status: 'completed',
  }
  const chunks = await collect(translateResponses(payloads([
    { type: 'response.output_text.delta', output_index: 0, delta: 'answer' },
    completed([
      {
        type: 'message',
        id: 'msg_0',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'answer' }],
      },
      hidden,
      visible,
      tail,
    ]),
  ])))
  const finish = chunks.at(-1)
  assert.equal(finish?.type, 'finish')
  assert.equal(finish?.reason.kind, 'stop')
  const metas = finish?.replayState?.blocks ?? []
  assert.equal(metas.length, 2)
  const reasoningMeta = metas.find(meta => meta.kind === 'reasoning')
  assert.equal(reasoningMeta?.before?.[0]?.encrypted_content, 'encrypted-hidden')
  assert.equal(reasoningMeta?.items?.[0]?.encrypted_content, 'encrypted-visible')
  const textMeta = metas.find(meta => meta.kind === 'text')
  assert.equal(textMeta?.before, undefined)
  const tailMeta = metas.find(meta => meta.after?.[0]?.encrypted_content === 'encrypted-tail')
  assert.notEqual(tailMeta, undefined)

  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  const assistant = assembler.message({
    provider: 'xai',
    model: 'grok-4.7',
    replayState: assembler.replayState,
  })
  const followUp = serializeResponsesRequest({
    provider: 'xai',
    model: 'grok-4.7',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      assistant,
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
    ],
  })
  assert.deepEqual(followUp.input.map(item => item.type), [
    'message',
    'message',
    'reasoning',
    'reasoning',
    'reasoning',
    'message',
  ])
  assert.deepEqual(followUp.input.slice(2, 5).map(item => item.encrypted_content), [
    'encrypted-hidden',
    'encrypted-visible',
    'encrypted-tail',
  ])

  const hiddenOnly = await collect(translateResponses(payloads([completed([hidden])])))
  const hiddenBlocks = blockEnds(hiddenOnly)
  assert.equal(hiddenBlocks.length, 1)
  assert.deepEqual(hiddenBlocks[0], { type: 'reasoning', text: '' })
  assert.equal(hiddenOnly.at(-1)?.reason.kind, 'error')
  assert.equal(hiddenOnly.at(-1)?.reason.failure.code, 'EMPTY_RESPONSE')
  assert.equal(hiddenOnly.at(-1)?.replayState?.blocks?.[0]?.items?.[0]?.encrypted_content, 'encrypted-hidden')
})

// ---------------------------------------------------------------------------
// O2.4 one-to-one tool pairing and no fabricated replay tool calls
// ---------------------------------------------------------------------------

function assistantWithCall(callId, extra = {}) {
  return {
    role: 'assistant',
    content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{"file_path":"README.md"}' }],
    source: {
      kind: 'model',
      provider: 'xai',
      model: 'grok-4.7',
      replayState: {
        protocol: 'responses',
        response: { id: 'resp_1', model: 'grok-4.7', status: 'completed' },
        blocks: [{
          kind: 'tool-call',
          item: {
            type: 'function_call',
            id: `fc_${callId}`,
            call_id: callId,
            name: 'read',
            arguments: '{"file_path":"README.md"}',
            status: 'completed',
          },
        }],
      },
    },
    ...extra,
  }
}

test('O2 tool results must pair one-to-one with an earlier call_id on both wire routes', () => {
  const responsesBase = {
    provider: 'xai',
    model: 'grok-4.7',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
  }
  assert.throws(
    () => serializeResponsesRequest({
      ...responsesBase,
      messages: [
        ...responsesBase.messages,
        { role: 'tool', toolCallId: 'call_orphan', content: [{ type: 'text', text: 'x' }] },
      ],
    }),
    (error) => error?.code === 'INVALID_REQUEST' && /no matching tool call/u.test(String(error.message)),
  )
  assert.throws(
    () => serializeResponsesRequest({
      ...responsesBase,
      messages: [
        ...responsesBase.messages,
        assistantWithCall('call_a'),
        { role: 'tool', toolCallId: 'call_b', content: [{ type: 'text', text: 'x' }] },
      ],
    }),
    (error) => error?.code === 'INVALID_REQUEST',
  )
  assert.throws(
    () => serializeResponsesRequest({
      ...responsesBase,
      messages: [
        ...responsesBase.messages,
        assistantWithCall('call_a'),
        { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: 'x' }] },
        { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: 'y' }] },
      ],
    }),
    (error) => error?.code === 'INVALID_REQUEST' && /duplicate/u.test(String(error.message)),
  )
  assert.throws(
    () => serializeResponsesRequest({
      ...responsesBase,
      messages: [...responsesBase.messages, assistantWithCall('call_a')],
    }),
    (error) => error?.code === 'INVALID_REQUEST' && /no matching result/u.test(String(error.message)),
  )

  const chatBase = {
    provider: 'xai',
    model: 'grok-4.7',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
  }
  assert.throws(
    () => serializeRequest({
      ...chatBase,
      messages: [
        ...chatBase.messages,
        { role: 'tool', toolCallId: 'call_orphan', content: [{ type: 'text', text: 'x' }] },
      ],
    }),
    (error) => error?.code === 'INVALID_REQUEST',
  )
  assert.throws(
    () => serializeRequest({
      ...chatBase,
      messages: [
        ...chatBase.messages,
        assistantWithCall('call_a'),
        { role: 'tool', toolCallId: 'call_b', content: [{ type: 'text', text: 'x' }] },
      ],
    }),
    (error) => error?.code === 'INVALID_REQUEST',
  )
  assert.throws(
    () => serializeRequest({
      ...chatBase,
      messages: [...chatBase.messages, assistantWithCall('call_a')],
    }),
    (error) => error?.code === 'INVALID_REQUEST',
  )
})

test('O2 replay metadata cannot fabricate an extra tool call or alter a matched call id', () => {
  const fabricated = assistantWithCall('call_a')
  fabricated.source.replayState.blocks[0].before = [{
    type: 'function_call',
    id: 'fc_injected',
    call_id: 'call_injected',
    name: 'read',
    arguments: '{}',
  }]
  assert.throws(
    () => serializeResponsesRequest({
      provider: 'xai',
      model: 'grok-4.7',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'go' }] },
        fabricated,
        { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: 'x' }] },
      ],
    }),
    (error) => error?.code === 'INVALID_REPLAY_STATE',
  )
  const mismatched = assistantWithCall('call_a')
  mismatched.source.replayState.blocks[0].item.call_id = 'call_wrong'
  const body = serializeResponsesRequest({
    provider: 'xai',
    model: 'grok-4.7',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      mismatched,
      { role: 'tool', toolCallId: 'call_a', content: [{ type: 'text', text: 'x' }] },
    ],
  })
  const call = body.input.find(item => item.type === 'function_call')
  assert.equal(call?.call_id, 'call_a')
  assert.equal(body.input.some(item => item.call_id === 'call_wrong'), false)
})

// ---------------------------------------------------------------------------
// O2.5 stream/auth/usage/finish boundaries
// ---------------------------------------------------------------------------

test('O2 a midstream AUTH error after output gates refresh and replay', async () => {
  let refreshes = 0
  let attempts = 0
  const adapter = new XaiAdapter({
    options: () => resolveAdapterOptions({
      baseURL: 'http://127.0.0.1:1/v1',
      models: [{ id: 'grok-4.7', apiBackend: 'responses' }],
    }),
    resolveAccessToken: async () => 'synthetic-token',
    refreshAccessToken: async () => {
      refreshes += 1
      return 'unexpected-refresh'
    },
  })
  adapter.request = async function* () {
    attempts += 1
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'partial output' }
    throw new LlmError('midstream auth rejected', 'AUTH', { status: 401 })
  }
  const chunks = []
  let failure
  try {
    for await (const chunk of adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      sessionId: 'o2-midstream-auth',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) chunks.push(chunk)
  } catch (error) {
    failure = error
  }
  assert.equal(attempts, 1)
  assert.equal(refreshes, 0)
  assert.equal(failure?.code, 'AUTH')
  assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta'])
})

test('O2 pre-output 403 still gets one refresh and retry without duplicating output', { timeout: 20_000 }, async () => {
  let requests = 0
  let refreshes = 0
  const auth = []
  const { server, base } = await listen((request, _raw, response) => {
    requests += 1
    auth.push(request.headers.authorization)
    if (requests === 1) {
      response.writeHead(403, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'synthetic forbidden token' } }))
      return
    }
    sse(response, [
      chatChunk({ content: 'OK' }, 'stop', { prompt_tokens: 5, completion_tokens: 1 }),
      '[DONE]',
    ])
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({ baseURL: `${base}/v1`, streamIdleTimeoutMs: 2_000 }),
      resolveAccessToken: async () => 'stale-token',
      refreshAccessToken: async (_connection, rejected) => {
        assert.equal(rejected, 'stale-token')
        refreshes += 1
        return 'fresh-token'
      },
    })
    const chunks = await collect(adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      sessionId: 'o2-preoutput-403',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.equal(requests, 2)
    assert.equal(refreshes, 1)
    assert.deepEqual(auth, ['Bearer stale-token', 'Bearer fresh-token'])
    assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'OK')
  } finally {
    await closeServer(server)
  }
})

test('O2 duplicate call_id across canonical tools fails closed without refresh, replay or a sample', { timeout: 20_000 }, async () => {
  let requests = 0
  let refreshes = 0
  const { server, base } = await listen((_request, _raw, response) => {
    requests += 1
    sse(response, [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'function_call', id: 'fc_dup_0', call_id: 'call_dup', name: 'read', arguments: '' },
      },
      {
        type: 'response.output_item.added',
        output_index: 1,
        item: { type: 'function_call', id: 'fc_dup_1', call_id: 'call_dup', name: 'write', arguments: '' },
      },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"file_path":"README.md"}' },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"file_path":"notes.txt"}' },
      completed([
        {
          type: 'function_call',
          id: 'fc_dup_0',
          call_id: 'call_dup',
          name: 'read',
          arguments: '{"file_path":"README.md"}',
        },
        {
          type: 'function_call',
          id: 'fc_dup_1',
          call_id: 'call_dup',
          name: 'write',
          arguments: '{"file_path":"notes.txt"}',
        },
      ]),
    ])
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${base}/v1`,
        streamIdleTimeoutMs: 2_000,
        models: [{ id: 'grok-4.7', contextWindow: 500_000, maxTokens: 64_000, apiBackend: 'responses' }],
      }),
      resolveAccessToken: async () => 'synthetic-token',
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
        sessionId: 'o2-duplicate-call-id',
        maxTokens: 64_000,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'read and write' }] }],
      })) chunks.push(chunk)
    } catch (error) {
      failure = error
    }
    assert.equal(failure?.code, 'MALFORMED_RESPONSE')
    assert.equal(requests, 1, 'a malformed duplicate call_id must not be replayed or retried')
    assert.equal(refreshes, 0)
    assert.equal(chunks.some(chunk => chunk.type === 'finish'), false)
    assert.equal(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'), false)
    assert.equal(adapter.promptSamples.size, 0, 'a rejected stream must not create a prompt sample')
  } finally {
    await closeServer(server)
  }
})

test('O2 Responses rejects an unknown terminal status without emitting executable tools', { timeout: 20_000 }, async () => {
  const { server, base } = await listen((_request, _raw, response) => {
    sse(response, [
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '{}' },
      },
      {
        type: 'response.completed',
        response: {
          id: 'resp_unknown',
          status: 'in_progress',
          output: [{
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            name: 'read',
            arguments: '{}',
          }],
        },
      },
    ])
  })
  try {
    const chunks = []
    let failure
    try {
      for await (const chunk of requestsAdapter(base).stream({
        provider: 'xai',
        model: 'grok-4.7',
        sessionId: 'o2-unknown-status',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) chunks.push(chunk)
    } catch (error) {
      failure = error
    }
    assert.equal(failure?.code, 'MALFORMED_RESPONSE')
    assert.equal(chunks.some(chunk => chunk.type === 'finish'), false)
    assert.equal(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'), false)
  } finally {
    await closeServer(server)
  }
})

test('O2 Chat unknown finish_reason fails instead of yielding a completed tool call', { timeout: 20_000 }, async () => {
  const { server, base } = await listen((_request, _raw, response) => {
    sse(response, [
      chatChunk({ tool_calls: [{ index: 0, id: 'call_mystery', type: 'function', function: { name: 'read', arguments: '{}' } }] }),
      chatChunk({}, 'mystery_finish'),
      '[DONE]',
    ])
  })
  try {
    const chunks = []
    let failure
    try {
      for await (const chunk of requestsAdapter(base, 'chat_completions').stream({
        provider: 'xai',
        model: 'grok-4.7',
        sessionId: 'o2-chat-mystery',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) chunks.push(chunk)
    } catch (error) {
      failure = error
    }
    assert.equal(failure?.code, 'MYSTERY_FINISH')
    assert.equal(chunks.some(chunk => chunk.type === 'finish'), false)
    assert.equal(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'), false)
  } finally {
    await closeServer(server)
  }
})

test('O2 incomplete usage does not become a reliable prompt sample or leave an executable tool', { timeout: 20_000 }, async () => {
  let requests = 0
  const { server, base } = await listen((_request, _raw, response) => {
    requests += 1
    if (requests === 1) {
      sse(response, [
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '{}' },
        },
        {
          type: 'response.incomplete',
          response: {
            id: 'resp_incomplete',
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            output: [{
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_1',
              name: 'read',
              arguments: '{}',
              status: 'incomplete',
            }],
            usage: { input_tokens: 499_000, output_tokens: 1 },
          },
        },
      ])
      return
    }
    sse(response, [
      { type: 'response.output_text.delta', output_index: 0, delta: 'OK' },
      completed([{
        type: 'message',
        id: 'msg_ok',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'OK' }],
      }], { usage: { input_tokens: 10, output_tokens: 1 } }),
    ])
  })
  try {
    const adapter = requestsAdapter(base)
    const sessionId = 'o2-incomplete-sample'
    const first = await collect(adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      sessionId,
      maxTokens: 64_000,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read' }] }],
    }))
    assert.deepEqual(first.at(-1)?.reason, { kind: 'max-tokens' })
    const assembler = new BlockAssembler()
    for (const chunk of first) assembler.push(chunk)
    assert.deepEqual(assembler.blocks(), [])

    const second = await collect(adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      sessionId,
      maxTokens: 64_000,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.equal(requests, 2)
    assert.deepEqual(second.at(-1)?.reason, { kind: 'stop' })
  } finally {
    await closeServer(server)
  }
})

test('O2 early stream close, response.failed and idle timeout do not retry, refresh or store samples', { timeout: 20_000 }, async () => {
  let requests = 0
  const { server, base } = await listen((_request, _raw, response) => {
    requests += 1
    if (requests === 1) {
      sse(response, [
        { type: 'response.output_text.delta', output_index: 0, delta: 'partial' },
      ])
      return
    }
    if (requests === 2) {
      sse(response, [
        { type: 'response.output_text.delta', output_index: 0, delta: 'partial' },
        { type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'boom' } } },
      ])
      return
    }
    if (requests === 3) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: 'stall' })}\n\n`)
      return
    }
    sse(response, [
      { type: 'response.output_text.delta', output_index: 0, delta: 'OK' },
      completed([{
        type: 'message',
        id: 'msg_ok',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'OK' }],
      }], { usage: { input_tokens: 10, output_tokens: 1 } }),
    ])
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${base}/v1`,
        streamIdleTimeoutMs: 150,
        models: [{ id: 'grok-4.7', apiBackend: 'responses' }],
      }),
      resolveAccessToken: async () => 'synthetic-token',
      refreshAccessToken: async () => {
        throw new Error('must not refresh after partial output')
      },
    })
    const baseOptions = {
      provider: 'xai',
      model: 'grok-4.7',
      sessionId: 'o2-failure-boundaries',
      maxTokens: 64_000,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }
    await assert.rejects(() => collect(adapter.stream(baseOptions)), error => error?.code === 'STREAM_CLOSED')
    await assert.rejects(() => collect(adapter.stream(baseOptions)), error => error?.code === 'SERVER')
    await assert.rejects(() => collect(adapter.stream(baseOptions)), error => error?.code === 'TIMEOUT')
    const last = await collect(adapter.stream(baseOptions))
    assert.equal(requests, 4)
    assert.deepEqual(last.at(-1)?.reason, { kind: 'stop' })
  } finally {
    await closeServer(server)
  }
})

test('O2 usage mapping rejects missing, negative and inconsistent provider counts', async () => {
  for (const bad of [
    { prompt_tokens: undefined, completion_tokens: 1 },
    { prompt_tokens: 10, completion_tokens: -1 },
    { prompt_tokens: 10, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 11 } },
    { prompt_tokens: Number.NaN, completion_tokens: 1 },
    { prompt_tokens: 10, completion_tokens: 1, completion_tokens_details: { reasoning_tokens: 2 } },
  ]) {
    assert.throws(() => mapUsage(bad), (error) => error?.code === 'MALFORMED_RESPONSE')
  }
  for (const bad of [
    { input_tokens: 10, output_tokens: -1 },
    { input_tokens: 10, output_tokens: 1, input_tokens_details: { cached_tokens: 11 } },
    { input_tokens: undefined, output_tokens: 1 },
    { input_tokens: 10, output_tokens: 1, output_tokens_details: { reasoning_tokens: 2 } },
  ]) {
    assert.throws(() => mapResponsesUsage(bad), (error) => error?.code === 'MALFORMED_RESPONSE')
  }
  assert.deepEqual(mapUsage({
    prompt_tokens: 10,
    completion_tokens: 4,
    prompt_tokens_details: { cached_tokens: 2 },
  }), { inputTokens: 8, outputTokens: 4, cacheReadTokens: 2 })
  assert.deepEqual(mapResponsesUsage({ input_tokens: 10, output_tokens: 3 }), { inputTokens: 10, outputTokens: 3 })
})

test('O2 anomalous stream usage fails closed and never pollutes the sample store', { timeout: 20_000 }, async () => {
  let requests = 0
  const { server, base } = await listen((_request, _raw, response) => {
    requests += 1
    if (requests === 1) {
      sse(response, [
        chatChunk({ content: 'bad usage' }, 'stop', {
          prompt_tokens: 10,
          completion_tokens: 1,
          prompt_tokens_details: { cached_tokens: 11 },
        }),
        '[DONE]',
      ])
      return
    }
    sse(response, [
      chatChunk({ content: 'OK' }, 'stop', { prompt_tokens: 10, completion_tokens: 1 }),
      '[DONE]',
    ])
  })
  try {
    const adapter = requestsAdapter(base, 'chat_completions')
    await assert.rejects(
      () => collect(adapter.stream({
        provider: 'xai',
        model: 'grok-4.7',
        sessionId: 'o2-bad-usage',
        maxTokens: 64_000,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })),
      error => error?.code === 'MALFORMED_RESPONSE',
    )
    const chunks = await collect(adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      sessionId: 'o2-bad-usage',
      maxTokens: 64_000,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    }))
    assert.equal(requests, 2)
    assert.deepEqual(chunks.at(-1)?.reason, { kind: 'stop' })
  } finally {
    await closeServer(server)
  }
})

// ---------------------------------------------------------------------------
// O2.1 three-round synthetic tool loop with concurrent fragmented calls
// ---------------------------------------------------------------------------

const ENV_KEYS = ['HOME', 'USERPROFILE', 'DSH_HOME', 'DSH_XAI_OAUTH_NO_LOGIN', 'GROK_OAUTH_BASE']
  .concat(['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'])

async function withRegisteredAdapter({ listing, handler }, run) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-o2-'))
  const authFile = join(home, '.grok-bridge', 'auth.json')
  await mkdir(dirname(authFile), { recursive: true })
  await writeFile(authFile, JSON.stringify({
    access_token: 'synthetic-o2-access',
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
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ config: { creditUsagePercent: 10 }, currentPeriod: { type: 'weekly', end: '2026-12-21T00:00:00Z' } }))
      return
    }
    if (url.pathname.endsWith('/user')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ subscriptionTier: 'SuperGrok' }))
      return
    }
    if (url.pathname.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: listing }))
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
    await run({ registered, requests })
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await closeServer(server)
  }
}

function toolCallOutputXml(response, output) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const frame of [
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: response.reasoning ?? '' },
    {
      type: 'response.output_item.added',
      output_index: output.outputIndex,
      item: {
        type: 'function_call',
        id: output.itemId,
        call_id: output.id,
        name: output.name,
        arguments: '',
      },
    },
    ...output.fragments.map(delta => ({
      type: 'response.function_call_arguments.delta',
      output_index: output.outputIndex,
      delta,
    })),
    {
      type: 'response.output_item.done',
      output_index: output.outputIndex,
      item: {
        type: 'function_call',
        id: output.itemId,
        call_id: output.id,
        name: output.name,
        arguments: output.arguments,
        status: 'completed',
      },
    },
  ]) {
    response.write(`data: ${JSON.stringify(frame)}\n\n`)
  }
  const outputItems = []
  if (response.reasoning !== undefined) {
    outputItems.push({
      type: 'reasoning',
      id: response.reasoningItemId,
      summary: [{ type: 'summary_text', text: response.reasoning }],
      encrypted_content: response.encryptedReasoning,
      status: 'completed',
    })
  }
  outputItems.push({
    type: 'function_call',
    id: output.itemId,
    call_id: output.id,
    name: output.name,
    arguments: output.arguments,
    status: 'completed',
  })
  response.end(`data: ${JSON.stringify({
    type: 'response.completed',
    response: {
      id: 'resp_o2_loop',
      model: REPLAY.dsh.model,
      status: 'completed',
      output: outputItems,
      usage: { input_tokens: 50, output_tokens: 10 },
    },
  })}\n\n`)
}

test('O2 fixture runs a 3-turn tool loop with concurrent fragmented calls and replay fidelity', { timeout: 20_000 }, async () => {
  const turn1 = REPLAY.dsh.turn1
  const turn2 = REPLAY.dsh.multiTurn.turn2
  const turn3 = REPLAY.dsh.multiTurn.turn3
  const [callA, callB] = turn2.toolCalls
  await withRegisteredAdapter({
    listing: [{
      id: 'grok-4.7',
      name: 'Grok 4.7',
      context_window: 500_000,
      max_output_tokens: 64_000,
      api_backend: 'responses',
    }],
    handler(entry, response) {
      if (!entry.path.startsWith('/v1/responses')) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      const outputs = entry.body.input.filter(item => item?.type === 'function_call_output')
      if (outputs.length === 0) {
        response.reasoning = turn1.reasoning
        response.reasoningItemId = turn1.reasoningItemId
        response.encryptedReasoning = turn1.encryptedReasoning
        toolCallOutputXml(response, {
          outputIndex: 1,
          id: turn1.toolCall.id,
          itemId: turn1.toolCall.itemId,
          name: turn1.toolCall.name,
          arguments: turn1.toolCall.arguments,
          fragments: [turn1.toolCall.arguments.slice(0, 10), turn1.toolCall.arguments.slice(10)],
        })
        return
      }
      if (outputs.length === 1) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(`data: ${JSON.stringify({
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          delta: turn2.reasoning,
        })}\n\n`)
        for (const call of [callA, callB]) {
          response.write(`data: ${JSON.stringify({
            type: 'response.output_item.added',
            output_index: call.outputIndex,
            item: {
              type: 'function_call',
              id: call.itemId,
              call_id: call.id,
              name: call.name,
              arguments: '',
            },
          })}\n\n`)
        }
        const fragmentsA = [callA.arguments.slice(0, 8), callA.arguments.slice(8, 20), callA.arguments.slice(20)]
        const fragmentsB = [callB.arguments.slice(0, 6), callB.arguments.slice(6, 19), callB.arguments.slice(19)]
        for (const [index, delta] of [
          [callB.outputIndex, fragmentsB[0]],
          [callA.outputIndex, fragmentsA[0]],
          [callB.outputIndex, fragmentsB[1]],
          [callA.outputIndex, fragmentsA[1]],
          [callB.outputIndex, fragmentsB[2]],
          [callA.outputIndex, fragmentsA[2]],
        ]) {
          response.write(`data: ${JSON.stringify({
            type: 'response.function_call_arguments.delta',
            output_index: index,
            delta,
          })}\n\n`)
        }
        for (const call of [callA, callB]) {
          response.write(`data: ${JSON.stringify({
            type: 'response.output_item.done',
            output_index: call.outputIndex,
            item: {
              type: 'function_call',
              id: call.itemId,
              call_id: call.id,
              name: call.name,
              arguments: call.arguments,
              status: 'completed',
            },
          })}\n\n`)
        }
        response.end(`data: ${JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_o2_loop_2',
            model: REPLAY.dsh.model,
            status: 'completed',
            output: [
              {
                type: 'reasoning',
                id: turn2.reasoningItemId,
                summary: [{ type: 'summary_text', text: turn2.reasoning }],
                encrypted_content: turn2.encryptedReasoning,
                status: 'completed',
              },
              ...turn2.toolCalls.map(call => ({
                type: 'function_call',
                id: call.itemId,
                call_id: call.id,
                name: call.name,
                arguments: call.arguments,
                status: 'completed',
              })),
            ],
            usage: { input_tokens: 80, output_tokens: 20 },
          },
        })}\n\n`)
        return
      }
      const byCall = new Map(outputs.map(item => [item.call_id, typeof item.output === 'string' ? item.output : '']))
      const markers = turn3.expectedMarkers
      const answer = markers.every(marker => [...byCall.values()].some(text => text.includes(marker)))
        ? turn3.answer
        : `MISSING_MARKERS: ${JSON.stringify([...byCall.keys()])}`
      sse(response, [
        { type: 'response.output_text.delta', output_index: 0, delta: answer },
        completed([{
          type: 'message',
          id: 'msg_o2_turn3',
          role: 'assistant',
          content: [{ type: 'output_text', text: answer }],
        }], { id: 'resp_o2_loop_3', usage: { input_tokens: 100, output_tokens: 12 } }),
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
      sessionId: 'o2-three-turn-fixture',
      tools,
    }
    const userMessage = { role: 'user', content: [{ type: 'text', text: REPLAY.dsh.turn1.prompt }] }
    const history = [userMessage]

    const first = await collect(registered.stream({ ...baseOptions, messages: history }))
    assert.deepEqual(first.at(-1)?.reason, { kind: 'tool-calls' })
    const assembler1 = new BlockAssembler()
    for (const chunk of first) assembler1.push(chunk)
    const assistant1 = assembler1.message({ provider: 'xai', model: REPLAY.dsh.model, replayState: assembler1.replayState })
    history.push(assistant1)
    const call1 = assembler1.blocks().find(block => block.type === 'tool-call')
    assert.equal(call1.id, turn1.toolCall.id)
    const readme = await readFile(join(FIXTURE_DIR, JSON.parse(call1.arguments).file_path), 'utf8')
    assert.match(readme, new RegExp(turn1.expectedMarker))
    history.push({ role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: readme }] })

    const second = await collect(registered.stream({ ...baseOptions, messages: history }))
    assert.deepEqual(second.at(-1)?.reason, { kind: 'tool-calls' })
    const assembler2 = new BlockAssembler()
    for (const chunk of second) assembler2.push(chunk)
    const assistant2 = assembler2.message({ provider: 'xai', model: REPLAY.dsh.model, replayState: assembler2.replayState })
    history.push(assistant2)
    const calls2 = assembler2.blocks().filter(block => block.type === 'tool-call')
    assert.equal(calls2.length, 2)
    assert.deepEqual(new Map(calls2.map(call => [call.id, call.arguments])), new Map([
      [callA.id, callA.arguments],
      [callB.id, callB.arguments],
    ]))
    for (const call of calls2) {
      const fixturePath = JSON.parse(call.arguments).file_path
      const text = await readFile(join(FIXTURE_DIR, fixturePath), 'utf8')
      const expected = call.id === callA.id ? callA.expectedMarker : callB.expectedMarker
      assert.match(text, new RegExp(expected))
      history.push({ role: 'tool', toolCallId: call.id, content: [{ type: 'text', text }] })
    }

    const third = await collect(registered.stream({ ...baseOptions, messages: history }))
    assert.deepEqual(third.at(-1)?.reason, { kind: 'stop' })
    const answer = third.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
    assert.equal(answer, turn3.answer)

    const responses = requests.filter(entry => entry.path.startsWith('/v1/responses'))
    assert.equal(responses.length, 3)
    for (const request of responses.slice(1)) {
      const reasoningItems = request.body.input.filter(item => item?.type === 'reasoning')
      assert.equal(reasoningItems.some(item => typeof item.encrypted_content === 'string'), true)
    }
    const secondInput = responses[1].body.input
    assert.deepEqual(
      secondInput.filter(item => item?.type === 'reasoning').map(item => item.encrypted_content),
      [turn1.encryptedReasoning],
    )
    assert.equal(secondInput.filter(item => item?.type === 'function_call').length, 1)
    assert.equal(secondInput.filter(item => item?.type === 'function_call_output').length, 1)
    const thirdInput = responses[2].body.input
    assert.deepEqual(
      thirdInput.filter(item => item?.type === 'function_call_output').map(item => item.call_id),
      [turn1.toolCall.id, callA.id, callB.id],
    )
    assert.equal(thirdInput.some(item => item?.type === 'function_call' && item.call_id === turn1.toolCall.id), true)
    assert.equal(thirdInput.some(item => item?.type === 'reasoning' && item.encrypted_content === turn2.encryptedReasoning), true)
  })
})

// ---------------------------------------------------------------------------
// O2.6 rc.4 developer / toolUpdate projection fact
// ---------------------------------------------------------------------------

test('O2 developer tool updates stay projected out while the route does not declare toolUpdate', async () => {
  const tools = [
    { name: 'read', description: 'Read', parameters: { type: 'object' } },
    { name: 'later', description: 'Loaded later', parameters: { type: 'object' }, deferLoading: true },
  ]
  const messages = [
    { id: 'msg_user', role: 'user', content: [{ type: 'text', text: 'hi' }] },
    {
      id: 'dev_tool_update_1',
      role: 'developer',
      content: [
        { type: 'tool-addition', toolName: 'later' },
        { type: 'tool-removal', toolName: 'read' },
      ],
    },
  ]
  const projected = projectToolUpdates(messages, tools, undefined, { tools: [], updates: [] })
  assert.equal(projected.messages.some(message => message.role === 'developer'), false)
  assert.equal(projected.tools.some(tool => Object.hasOwn(tool, 'deferLoading')), false)
  assert.equal(projected.tools.length, 2)

  const adapter = requestsAdapter('http://127.0.0.1:1', 'responses')
  const resolvedResponses = await adapter.resolveModel('xai', 'grok-4.7')
  assert.equal(resolvedResponses.toolUpdate, undefined)
  assert.equal(resolvedResponses.systemPromptUpdate, undefined)
  const responsesBody = serializeResponsesRequest({
    provider: 'xai',
    model: 'grok-4.7',
    messages,
    tools,
  })
  assert.deepEqual(responsesBody.input, [{ type: 'message', role: 'user', content: 'hi' }])
  assert.equal(responsesBody.tools.some(tool => Object.hasOwn(tool, 'deferLoading')), false)
  assert.equal(responsesBody.tools.length, 2)

  const chatBody = serializeRequest({
    provider: 'xai',
    model: 'grok-4.7',
    messages,
    tools,
  })
  assert.deepEqual(chatBody.messages, [{ role: 'user', content: 'hi' }])
  assert.equal(chatBody.tools.some(tool => Object.hasOwn(tool.function, 'deferLoading')), false)
  assert.equal(chatBody.tools.length, 2)
})
