import { EMPTY_RESPONSE_CODE, LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, FinishReason, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import { DONE } from './sse.js'
import type {
  ResponsesReplayBlock,
  ResponsesReplayState,
  WireChunk,
  WireResponsesEvent,
  WireResponsesOutputItem,
  WireResponsesResponse,
  WireResponsesUsage,
  WireUsage,
} from './types.js'

function brandToolCallId(id: string): ReturnType<typeof ToolCallId> {
  return ToolCallId(id)
}

interface OpenBlock {
  index: number
  kind: 'text' | 'reasoning' | 'tool-call'
  text: string
  callId?: string
  name?: string
}

export function mapFinishReason(reason: string): FinishReason {
  switch (reason) {
    case 'stop': return { kind: 'stop' }
    case 'tool_calls': return { kind: 'tool-calls' }
    case 'length': return { kind: 'max-tokens' }
    default:
      return {
        kind: 'error',
        failure: { message: `model stopped: ${reason}`, code: reason.toUpperCase() },
      }
  }
}

export function mapUsage(usage: WireUsage): TokenUsage {
  const cacheRead = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens
  const reasoning = usage.completion_tokens_details?.reasoning_tokens
  return {
    inputTokens: usage.prompt_tokens - (cacheRead ?? 0),
    outputTokens: usage.completion_tokens,
    ...cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {},
    ...reasoning !== undefined ? { reasoningTokens: reasoning } : {},
  }
}

function closeBlock(block: OpenBlock): ContentBlock {
  switch (block.kind) {
    case 'text': return { type: 'text', text: block.text }
    case 'reasoning': return { type: 'reasoning', text: block.text }
    case 'tool-call': return {
      type: 'tool-call',
      id: brandToolCallId(block.callId ?? ''),
      name: block.name ?? '',
      arguments: block.text,
    }
  }
}

export async function* translate(payloads: AsyncIterable<string>): AsyncGenerator<StreamChunk> {
  let nextIndex = 0
  let textBlock: OpenBlock | undefined
  let reasoningBlock: OpenBlock | undefined
  const toolBlocks = new Map<number, OpenBlock>()
  const order: OpenBlock[] = []
  let pendingFinish: FinishReason | undefined
  let pendingUsage: TokenUsage | undefined

  function open(kind: OpenBlock['kind']): OpenBlock {
    const block: OpenBlock = { index: nextIndex++, kind, text: '' }
    order.push(block)
    return block
  }

  for await (const payload of payloads) {
    if (payload === DONE) {
      for (const block of order) {
        yield { type: 'block-end', index: block.index, block: closeBlock(block) }
      }
      if (pendingUsage) yield { type: 'usage', usage: pendingUsage }
      const reason = pendingFinish ?? { kind: 'stop' as const }
      yield {
        type: 'finish',
        reason: reason.kind === 'stop' && order.length === 0
          ? {
            kind: 'error',
            failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE },
          }
          : reason,
      }
      return
    }

    let chunk: WireChunk
    try {
      chunk = JSON.parse(payload) as WireChunk
    } catch {
      throw new LlmError(`malformed SSE payload: ${payload.slice(0, 120)}`, 'MALFORMED_RESPONSE')
    }

    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta
      const reasoning = delta?.reasoning_content
      if (typeof reasoning === 'string' && reasoning.length > 0) {
        if (!reasoningBlock) {
          reasoningBlock = open('reasoning')
          yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
        }
        reasoningBlock.text += reasoning
        yield { type: 'reasoning-delta', index: reasoningBlock.index, text: reasoning }
      }
      const content = delta?.content
      if (typeof content === 'string' && content.length > 0) {
        if (!textBlock) {
          textBlock = open('text')
          yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
        }
        textBlock.text += content
        yield { type: 'text-delta', index: textBlock.index, text: content }
      }
      for (const call of delta?.tool_calls ?? []) {
        let block = toolBlocks.get(call.index)
        if (!block) {
          block = open('tool-call')
          toolBlocks.set(call.index, block)
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        }
        if (call.id !== undefined) block.callId = call.id
        if (call.function?.name !== undefined) block.name = call.function.name
        const fragment = call.function?.arguments ?? ''
        block.text += fragment
        yield {
          type: 'tool-call-delta',
          index: block.index,
          id: brandToolCallId(block.callId ?? ''),
          ...block.name !== undefined ? { name: block.name } : {},
          argumentsDelta: fragment,
        }
      }
      if (typeof choice.finish_reason === 'string') pendingFinish = mapFinishReason(choice.finish_reason)
    }
    if (chunk.usage) pendingUsage = mapUsage(chunk.usage)
  }
  throw new LlmError('SSE payload stream ended without [DONE]', 'STREAM_CLOSED')
}


export function mapResponsesUsage(usage: WireResponsesUsage): TokenUsage {
  const cacheRead = usage.input_tokens_details?.cached_tokens
  const reasoning = usage.output_tokens_details?.reasoning_tokens
  return {
    inputTokens: usage.input_tokens - (cacheRead ?? 0),
    outputTokens: usage.output_tokens,
    ...cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {},
    ...reasoning !== undefined ? { reasoningTokens: reasoning } : {},
  }
}

interface ResponsesBlock extends OpenBlock {
  outputIndex?: number
  before?: unknown[]
  rawItems?: unknown[]
  rawItem?: unknown
}

function recordItem(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function eventOutputIndex(event: WireResponsesEvent): number | undefined {
  return typeof event.output_index === 'number' && Number.isInteger(event.output_index) && event.output_index >= 0
    ? event.output_index
    : undefined
}

function responseError(event: WireResponsesEvent): LlmError {
  const error = recordItem(event.error) ?? recordItem(event.response?.error)
  const message = typeof error?.message === 'string' && error.message.length > 0
    ? error.message
    : 'xAI Responses API failed'
  const providerCode = typeof error?.code === 'string' ? error.code : ''
  const code = /invalid|bad|unsupported/iu.test(providerCode) ? 'INVALID_REQUEST' : 'SERVER'
  return new LlmError(message, code)
}

function responsesReasoningText(item: Record<string, unknown>): string {
  const text: string[] = []
  for (const key of ['summary', 'content'] as const) {
    const parts = item[key]
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      const record = recordItem(part)
      if (record !== undefined && typeof record.text === 'string') text.push(record.text)
    }
  }
  return text.join('')
}

function responsesMessageText(item: Record<string, unknown>): string {
  if (typeof item.content === 'string') return item.content
  if (!Array.isArray(item.content)) return ''
  const text: string[] = []
  for (const part of item.content) {
    const record = recordItem(part)
    if (record === undefined || typeof record.text !== 'string') continue
    if (record.type === 'output_text' || record.type === 'text') text.push(record.text)
  }
  return text.join('')
}

/**
 * Translate OpenAI Responses-compatible SSE events into harness chunks.
 *
 * Delta events feed live text/reasoning/tool-call blocks; the terminal
 * `response.completed`/`response.incomplete` payload is authoritative for raw
 * output items. Those raw items (including encrypted reasoning) are attached to
 * the finish chunk's replayState, aligned one entry per emitted block, so the
 * Host can hand them back on the next tool-loop turn unchanged.
 */
export async function* translateResponses(payloads: AsyncIterable<string>): AsyncGenerator<StreamChunk> {
  let nextIndex = 0
  const blocks: ResponsesBlock[] = []
  const reasoningBlocks = new Map<number | string, ResponsesBlock>()
  const textBlocks = new Map<number | string, ResponsesBlock>()
  const toolBlocks = new Map<number | string, ResponsesBlock>()
  const doneItems = new Map<number, WireResponsesOutputItem>()

  function open(kind: ResponsesBlock['kind'], outputIndex?: number): ResponsesBlock {
    const block: ResponsesBlock = {
      index: nextIndex++,
      kind,
      text: '',
      ...outputIndex === undefined ? {} : { outputIndex },
    }
    blocks.push(block)
    return block
  }

  function toolDelta(block: ResponsesBlock, argumentsDelta: string): StreamChunk {
    return {
      type: 'tool-call-delta',
      index: block.index,
      id: brandToolCallId(block.callId ?? ''),
      ...block.name !== undefined ? { name: block.name } : {},
      argumentsDelta,
    }
  }

  function findToolBlock(event: WireResponsesEvent, item?: Record<string, unknown>): ResponsesBlock | undefined {
    const outputIndex = eventOutputIndex(event)
    if (outputIndex !== undefined) {
      const byIndex = toolBlocks.get(outputIndex)
      if (byIndex !== undefined) return byIndex
      const fromBlocks = blocks.find(block => block.kind === 'tool-call' && block.outputIndex === outputIndex)
      if (fromBlocks !== undefined) return fromBlocks
    }
    const callId = typeof item?.call_id === 'string' ? item.call_id : undefined
    if (callId !== undefined && callId.length > 0) {
      const byCall = blocks.find(block => block.kind === 'tool-call' && block.callId === callId)
      if (byCall !== undefined) return byCall
    }
    return undefined
  }

  for await (const payload of payloads) {
    if (payload === DONE) {
      throw new LlmError('Responses SSE payload stream ended without response.completed', 'STREAM_CLOSED')
    }
    let event: WireResponsesEvent
    try {
      const parsed = JSON.parse(payload) as unknown
      const record = recordItem(parsed)
      if (record === undefined) throw new Error('event is not an object')
      event = record as WireResponsesEvent
    } catch {
      throw new LlmError(`malformed SSE payload: ${payload.slice(0, 120)}`, 'MALFORMED_RESPONSE')
    }
    const type = typeof event.type === 'string' ? event.type : ''

    if (type === 'response.failed' || type === 'response.error') {
      throw responseError(event)
    }
    if (type === 'response.completed' || type === 'response.incomplete') {
      const response: WireResponsesResponse = recordItem(event.response) ?? {}
      const rawOutput = Array.isArray(response.output)
        ? response.output
        : [...doneItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item)

      // Reconcile the authoritative output items with the streamed blocks.
      let synthesized = false
      if (blocks.length === 0 && rawOutput.length > 0) {
        // A terminal-only payload is still a complete response; materialize
        // its output items in order so the harness sees the same blocks.
        synthesized = true
        let pending: unknown[] = []
        for (let outputIndex = 0; outputIndex < rawOutput.length; outputIndex += 1) {
          const item = recordItem(rawOutput[outputIndex])
          if (item === undefined) continue
          if (item.type === 'reasoning') {
            const reasoningText = responsesReasoningText(item)
            if (reasoningText.length === 0) {
              pending.push(item)
              continue
            }
            const block = open('reasoning', outputIndex)
            block.rawItems = [item]
            if (pending.length > 0) {
              block.before = pending
              pending = []
            }
            yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
            block.text = reasoningText
            yield { type: 'reasoning-delta', index: block.index, text: reasoningText }
            continue
          }
          if (item.type === 'message') {
            const messageText = responsesMessageText(item)
            if (messageText.length === 0) continue
            const block = open('text', outputIndex)
            if (pending.length > 0) {
              block.before = pending
              pending = []
            }
            yield { type: 'block-start', index: block.index, blockType: 'text' }
            block.text = messageText
            yield { type: 'text-delta', index: block.index, text: messageText }
            continue
          }
          if (item.type === 'function_call') {
            const block = open('tool-call', outputIndex)
            block.callId = typeof item.call_id === 'string' ? item.call_id : ''
            block.name = typeof item.name === 'string' ? item.name : ''
            block.text = typeof item.arguments === 'string' ? item.arguments : ''
            block.rawItem = item
            if (pending.length > 0) {
              block.before = pending
              pending = []
            }
            yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
            yield toolDelta(block, block.text)
          }
        }
        if (pending.length > 0 && blocks.length > 0) {
          const last = blocks.at(-1)
          if (last !== undefined) last.before = [...(last.before ?? []), ...pending]
        }
      }
      if (!synthesized) for (let outputIndex = 0; outputIndex < rawOutput.length; outputIndex += 1) {
        const item = recordItem(rawOutput[outputIndex])
        if (item === undefined) continue
        if (item.type === 'reasoning') {
          const matching = blocks.find(block => block.kind === 'reasoning' && block.outputIndex === outputIndex)
          if (matching !== undefined) {
            matching.rawItems ??= []
            matching.rawItems.push(item)
          } else {
            const next = blocks.find(block => block.outputIndex !== undefined && block.outputIndex > outputIndex)
            const target = next ?? blocks.at(-1)
            if (target !== undefined) {
              target.before ??= []
              target.before.push(item)
            }
          }
          continue
        }
        if (item.type === 'function_call') {
          let block = blocks.find(block => block.kind === 'tool-call' && block.outputIndex === outputIndex)
          if (block === undefined && typeof item.call_id === 'string') {
            block = blocks.find(candidate => candidate.kind === 'tool-call' && candidate.callId === item.call_id)
          }
          if (block === undefined) {
            block = blocks.find(candidate => candidate.kind === 'tool-call' && candidate.rawItem === undefined)
          }
          if (block !== undefined) {
            block.rawItem = item
            if (typeof item.call_id === 'string' && item.call_id.length > 0) block.callId = item.call_id
            if (typeof item.name === 'string' && item.name.length > 0) block.name = item.name
            if (typeof item.arguments === 'string' && (item.arguments.length > 0 || block.text.length === 0)) {
              block.text = item.arguments
            }
          }
        }
      }

      const finishStatus = type === 'response.incomplete'
        ? 'incomplete'
        : typeof response.status === 'string' ? response.status : 'completed'
      const blockMetas: ResponsesReplayBlock[] = []
      for (const block of blocks) {
        yield { type: 'block-end', index: block.index, block: closeBlock(block) }
        blockMetas.push({
          kind: block.kind,
          ...block.before !== undefined && block.before.length > 0 ? { before: block.before } : {},
          ...block.kind === 'reasoning' && block.rawItems !== undefined && block.rawItems.length > 0
            ? { items: block.rawItems }
            : {},
          ...block.kind === 'tool-call' && block.rawItem !== undefined ? { item: block.rawItem } : {},
        })
      }
      if (recordItem(response.usage) !== undefined) {
        yield { type: 'usage', usage: mapResponsesUsage(response.usage as WireResponsesUsage) }
      }
      let reason: FinishReason
      if (finishStatus === 'failed') {
        throw responseError(event)
      }
      if (finishStatus === 'incomplete') {
        const detail = response.incomplete_details?.reason
        reason = detail === 'content_filter'
          ? { kind: 'error', failure: { message: `model stopped: ${detail}`, code: 'CONTENT_REFUSED' } }
          : { kind: 'max-tokens' }
      } else if (blocks.length === 0) {
        reason = {
          kind: 'error',
          failure: {
            message: 'model returned a completed response with no content',
            code: EMPTY_RESPONSE_CODE,
          },
        }
      } else if (blocks.some(block => block.kind === 'tool-call')) {
        reason = { kind: 'tool-calls' }
      } else {
        reason = { kind: 'stop' }
      }
      const replayState: ResponsesReplayState = {
        protocol: 'responses',
        response: {
          ...typeof response.id === 'string' ? { id: response.id } : {},
          ...typeof response.model === 'string' ? { model: response.model } : {},
          status: finishStatus,
        },
        blocks: blockMetas,
      }
      yield {
        type: 'finish',
        reason,
        ...blockMetas.length > 0 ? { replayState } : {},
      }
      return
    }

    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const item = recordItem(event.item)
      if (item === undefined) continue
      if (item.type === 'function_call') {
        const key: number | string = eventOutputIndex(event)
          ?? (typeof item.call_id === 'string' && item.call_id.length > 0 ? item.call_id : 'function_call')
        let block = findToolBlock(event, item)
        const opened = block === undefined
        if (block === undefined) {
          block = open('tool-call', eventOutputIndex(event))
          toolBlocks.set(key, block)
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        } else {
          toolBlocks.set(key, block)
        }
        const previousId = block.callId
        const previousName = block.name
        if (typeof item.call_id === 'string' && item.call_id.length > 0) block.callId = item.call_id
        if (typeof item.name === 'string' && item.name.length > 0) block.name = item.name
        const identityChanged = block.callId !== previousId || block.name !== previousName
        const finalArguments = typeof item.arguments === 'string' ? item.arguments : undefined
        let argumentsDelta = ''
        let changed = false
        if (finalArguments !== undefined) {
          if (finalArguments.length > 0 && block.text.length === 0) {
            block.text = finalArguments
            argumentsDelta = finalArguments
            changed = true
          } else if (
            type === 'response.output_item.done'
            && finalArguments !== block.text
            && finalArguments.startsWith(block.text)
          ) {
            argumentsDelta = finalArguments.slice(block.text.length)
            block.text = finalArguments
            changed = true
          } else if (
            type === 'response.output_item.done'
            && finalArguments.length > 0
            && finalArguments !== block.text
          ) {
            block.text = finalArguments
          }
        }
        if (type === 'response.output_item.done') block.rawItem = item
        if (opened || changed || identityChanged) {
          yield toolDelta(block, argumentsDelta)
        }
        continue
      }
      if (type === 'response.output_item.done') {
        const outputIndex = eventOutputIndex(event)
        if (outputIndex !== undefined) doneItems.set(outputIndex, item as WireResponsesOutputItem)
      }
      continue
    }

    if (type === 'response.function_call_arguments.delta') {
      if (typeof event.delta !== 'string' || event.delta.length === 0) continue
      const outputIndex = eventOutputIndex(event)
      const key: number | string = outputIndex ?? 'function_call'
      let block = findToolBlock(event)
      if (block === undefined) {
        block = open('tool-call', outputIndex)
        toolBlocks.set(key, block)
        yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
      }
      block.text += event.delta
      yield toolDelta(block, event.delta)
      continue
    }

    if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
      if (typeof event.delta !== 'string' || event.delta.length === 0) continue
      const outputIndex = eventOutputIndex(event)
      const key: number | string = outputIndex ?? 'reasoning'
      let block = reasoningBlocks.get(key)
      if (block === undefined) {
        block = open('reasoning', outputIndex)
        reasoningBlocks.set(key, block)
        yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
      }
      block.text += event.delta
      yield { type: 'reasoning-delta', index: block.index, text: event.delta }
      continue
    }

    if (type === 'response.output_text.delta') {
      if (typeof event.delta !== 'string' || event.delta.length === 0) continue
      const outputIndex = eventOutputIndex(event)
      const key: number | string = outputIndex ?? 'text'
      let block = textBlocks.get(key)
      if (block === undefined) {
        block = open('text', outputIndex)
        textBlocks.set(key, block)
        yield { type: 'block-start', index: block.index, blockType: 'text' }
      }
      block.text += event.delta
      yield { type: 'text-delta', index: block.index, text: event.delta }
      continue
    }
  }
  throw new LlmError('Responses SSE payload stream ended without response.completed', 'STREAM_CLOSED')
}
