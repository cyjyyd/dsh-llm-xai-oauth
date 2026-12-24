import './isolate.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { catalogModelFromListing, mergeXaiCatalog } from '../lib/adapter.js'
import { resolveAdapterOptions } from '../lib/index.js'
import { serializeResponsesRequest } from '../lib/serialize.js'
import { mapResponsesUsage, translateResponses } from '../lib/translate.js'

async function* payloads(events) {
  for (const event of events) yield typeof event === 'string' ? event : JSON.stringify(event)
}

function completed(output, overrides = {}) {
  return {
    type: 'response.completed',
    response: {
      id: 'resp_test',
      model: 'grok-4.7',
      status: 'completed',
      output,
      usage: {
        input_tokens: 20,
        output_tokens: 6,
        total_tokens: 26,
        input_tokens_details: { cached_tokens: 4 },
        output_tokens_details: { reasoning_tokens: 2 },
      },
      ...overrides,
    },
  }
}

test('catalog api_backend selects the Responses route and ignores unknown backends', () => {
  assert.equal(catalogModelFromListing({ id: 'grok-4.7', api_backend: 'responses' })?.apiBackend, 'responses')
  assert.equal(catalogModelFromListing({ id: 'grok-4.7', api_backend: 'chat_completions' })?.apiBackend, 'chat_completions')
  assert.equal(catalogModelFromListing({ id: 'grok-4.7', api_backend: 'messages' })?.apiBackend, undefined)
  assert.equal(catalogModelFromListing({ id: 'grok-4.7', apiBackend: 'responses' })?.apiBackend, 'responses')
  const merged = mergeXaiCatalog(
    [{ id: 'grok-4.7', apiBackend: 'chat_completions', contextWindow: 500_000 }],
    [{ id: 'grok-4.7', apiBackend: 'responses' }],
  )
  assert.equal(merged[0]?.apiBackend, 'responses')
  assert.equal(resolveAdapterOptions({
    models: [{ id: 'custom', apiBackend: 'responses' }],
  }).models[0]?.apiBackend, 'responses')
})

test('serializeResponsesRequest replays reasoning and function calls with tool outputs', () => {
  const assistant = {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'visible reasoning' },
      { type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"file_path":"README.md"}' },
    ],
    source: {
      kind: 'model',
      provider: 'xai',
      model: 'grok-4.7',
      replayState: {
        protocol: 'responses',
        response: { id: 'resp_1', model: 'grok-4.7', status: 'completed' },
        blocks: [
          {
            kind: 'reasoning',
            items: [{
              type: 'reasoning',
              id: 'rs_1',
              summary: [{ type: 'summary_text', text: 'visible reasoning' }],
              encrypted_content: 'encrypted-1',
              status: 'completed',
            }],
          },
          {
            kind: 'tool-call',
            before: [{
              type: 'reasoning',
              id: 'rs_hidden',
              summary: [],
              encrypted_content: 'encrypted-hidden',
              status: 'completed',
            }],
            item: {
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_1',
              name: 'read',
              arguments: '{"file_path":"README.md"}',
              status: 'completed',
            },
          },
        ],
      },
    },
  }
  const body = serializeResponsesRequest({
    provider: 'xai',
    model: 'grok-4.7',
    system: 'system prompt',
    reasoningEffort: 'high',
    maxTokens: 1234,
    temperature: 0.7,
    stop: ['STOP'],
    tools: [{
      name: 'read',
      description: 'Read a UTF-8 file',
      parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
    }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Read README.md' }] },
      assistant,
      { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'FIXTURE_MARKER = blue-lantern-42' }] },
    ],
  })
  assert.equal(body.stream, true)
  assert.equal(body.store, false)
  assert.deepEqual(body.include, ['reasoning.encrypted_content'])
  assert.deepEqual(body.reasoning, { effort: 'high', summary: 'concise' })
  assert.equal(body.max_output_tokens, 1234)
  assert.equal(body.temperature, 0.7)
  assert.deepEqual(body.stop, ['STOP'])
  assert.equal(Object.hasOwn(body, 'messages'), false)
  assert.equal(Object.hasOwn(body, 'stream_options'), false)
  assert.deepEqual(body.tools, [{
    type: 'function',
    name: 'read',
    description: 'Read a UTF-8 file',
    parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
  }])
  assert.deepEqual(body.input, [
    { type: 'message', role: 'system', content: 'system prompt' },
    { type: 'message', role: 'user', content: 'Read README.md' },
    {
      type: 'reasoning',
      id: 'rs_1',
      summary: [{ type: 'summary_text', text: 'visible reasoning' }],
      encrypted_content: 'encrypted-1',
    },
    {
      type: 'reasoning',
      id: 'rs_hidden',
      summary: [],
      encrypted_content: 'encrypted-hidden',
    },
    {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'read',
      arguments: '{"file_path":"README.md"}',
    },
    {
      type: 'function_call_output',
      call_id: 'call_1',
      output: 'FIXTURE_MARKER = blue-lantern-42',
    },
  ])
  assert.equal(serializeResponsesRequest({
    provider: 'xai',
    model: 'grok-4.7',
    reasoningEffort: 'off',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  }).reasoning, undefined)
})

test('translateResponses keeps hidden encrypted reasoning ahead of the tool call for replay', async () => {
  const chunks = []
  for await (const chunk of translateResponses(payloads([
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"file_path":"README.md"}' },
    completed([
      {
        type: 'reasoning',
        id: 'rs_empty',
        summary: [],
        encrypted_content: 'encrypted-empty-summary',
        status: 'completed',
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
  ]))) chunks.push(chunk)

  const finish = chunks.at(-1)
  assert.equal(finish?.type, 'finish')
  assert.equal(finish?.reason.kind, 'tool-calls')
  assert.equal(chunks.some(chunk => chunk.type === 'usage' && chunk.usage.cacheReadTokens === 4), true)
  assert.equal(finish?.replayState?.protocol, 'responses')
  assert.equal(finish?.replayState?.blocks?.length, 1)
  assert.equal(finish?.replayState?.blocks?.[0]?.kind, 'tool-call')
  assert.equal(finish?.replayState?.blocks?.[0]?.before?.[0]?.encrypted_content, 'encrypted-empty-summary')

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
      { role: 'user', content: [{ type: 'text', text: 'Read README.md' }] },
      assistant,
      { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'marker' }] },
    ],
  })
  assert.deepEqual(followUp.input, [
    { type: 'message', role: 'user', content: 'Read README.md' },
    { type: 'reasoning', id: 'rs_empty', summary: [], encrypted_content: 'encrypted-empty-summary' },
    {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'read',
      arguments: '{"file_path":"README.md"}',
    },
    { type: 'function_call_output', call_id: 'call_1', output: 'marker' },
  ])
})

test('translateResponses materializes terminal-only output items in order', async () => {
  const chunks = []
  for await (const chunk of translateResponses(payloads([
    completed([
      {
        type: 'reasoning',
        id: 'rs_hidden',
        summary: [],
        encrypted_content: 'encrypted-terminal-only',
        status: 'completed',
      },
      {
        type: 'function_call',
        id: 'fc_terminal',
        call_id: 'call_terminal',
        name: 'read',
        arguments: '{"file_path":"README.md"}',
        status: 'completed',
      },
    ]),
  ]))) chunks.push(chunk)
  assert.equal(chunks.at(-1)?.reason.kind, 'tool-calls')
  const blocks = chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block)
  assert.deepEqual(blocks, [{
    type: 'tool-call',
    id: 'call_terminal',
    name: 'read',
    arguments: '{"file_path":"README.md"}',
  }])
  assert.equal(chunks.at(-1)?.replayState?.blocks?.[0]?.before?.[0]?.encrypted_content, 'encrypted-terminal-only')
})

test('translateResponses maps incomplete output to max-tokens and drops tool calls through assembly', async () => {
  const chunks = []
  for await (const chunk of translateResponses(payloads([
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read', arguments: '{"file_path":"README.md"}' },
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
          arguments: '{"file_path":"README.md"}',
          status: 'incomplete',
        }],
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
  ]))) chunks.push(chunk)
  assert.equal(chunks.at(-1)?.reason.kind, 'max-tokens')
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  assert.deepEqual(assembler.blocks(), [])
  assert.deepEqual(assembler.replayState?.blocks, [])
  assert.deepEqual(mapResponsesUsage({ input_tokens: 10, output_tokens: 3 }), { inputTokens: 10, outputTokens: 3 })
})

test('translateResponses rejects response.failed and streams that never complete', async () => {
  let failed
  try {
    for await (const _chunk of translateResponses(payloads([
      { type: 'response.failed', response: { status: 'failed', error: { code: 'invalid_request_error', message: 'bad request' } } },
    ]))) {
      // The failed terminal event must throw, not yield a stop finish.
    }
  } catch (error) {
    failed = error
  }
  assert.equal(failed?.code, 'INVALID_REQUEST')
  assert.match(String(failed?.message), /bad request/u)

  let closed
  try {
    for await (const _chunk of translateResponses(payloads([
      { type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } },
    ]))) {
      // No terminal event was emitted.
    }
  } catch (error) {
    closed = error
  }
  assert.equal(closed?.code, 'STREAM_CLOSED')
})
