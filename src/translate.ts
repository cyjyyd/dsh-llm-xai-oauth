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
    default: {
      const label = reason.trim()
      return {
        kind: 'error',
        failure: {
          message: `model stopped: ${reason}`,
          code: label.length === 0 ? 'MALFORMED_RESPONSE' : label.toUpperCase(),
        },
      }
    }
  }
}

function tokenCount(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new LlmError(`xAI provider returned invalid ${label} token count`, 'MALFORMED_RESPONSE')
  }
  return value
}

function optionalTokenCount(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined
  return tokenCount(value, label)
}

export function mapUsage(usage: WireUsage): TokenUsage {
  if (usage === null || typeof usage !== 'object') {
    throw new LlmError('xAI provider returned an invalid usage payload', 'MALFORMED_RESPONSE')
  }
  const prompt = tokenCount(usage.prompt_tokens, 'prompt')
  const completion = tokenCount(usage.completion_tokens, 'completion')
  const cacheRead = optionalTokenCount(
    usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens,
    'cached prompt',
  )
  if (cacheRead !== undefined && cacheRead > prompt) {
    throw new LlmError('xAI provider reported cached prompt tokens above the prompt total', 'MALFORMED_RESPONSE')
  }
  const reasoning = optionalTokenCount(usage.completion_tokens_details?.reasoning_tokens, 'reasoning')
  const total = optionalTokenCount(usage.total_tokens, 'total')
  const inclusiveTotal = prompt + completion
  let outputTokens = completion
  if (reasoning !== undefined && reasoning > completion) {
    // Only a verifiable split total proves that completion excludes reasoning.
    // Without it the payload stays ambiguous and is rejected as before.
    if (total === undefined || total !== inclusiveTotal + reasoning) {
      throw new LlmError('xAI provider reported reasoning tokens above the completion total', 'MALFORMED_RESPONSE')
    }
    outputTokens = completion + reasoning
  } else if (total !== undefined) {
    if (reasoning !== undefined && reasoning > 0 && total === inclusiveTotal + reasoning) {
      // Split accounting: completion + reasoning are disjoint, while DSH's
      // outputTokens includes reasoning as a subset.
      outputTokens = completion + reasoning
    } else if (total !== inclusiveTotal) {
      throw new LlmError(
        'xAI provider reported a total token count inconsistent with prompt and completion usage',
        'MALFORMED_RESPONSE',
      )
    }
  }
  return {
    inputTokens: prompt - (cacheRead ?? 0),
    outputTokens,
    ...total === undefined ? {} : { totalTokens: total },
    ...cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {},
    ...reasoning !== undefined ? { reasoningTokens: reasoning } : {},
  }
}

function sameUsage(left: TokenUsage, right: TokenUsage): boolean {
  return left.inputTokens === right.inputTokens
    && left.outputTokens === right.outputTokens
    && left.totalTokens === right.totalTokens
    && left.cacheReadTokens === right.cacheReadTokens
    && left.cacheWriteTokens === right.cacheWriteTokens
    && left.reasoningTokens === right.reasoningTokens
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
      const reason = pendingFinish ?? { kind: 'stop' as const }
      if (reason.kind === 'error') {
        throw LlmError.fromFailure(reason.failure)
      }
      for (const block of order) {
        yield { type: 'block-end', index: block.index, block: closeBlock(block) }
      }
      if (pendingUsage) yield { type: 'usage', usage: pendingUsage }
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
    if (chunk.usage) {
      const mappedUsage = mapUsage(chunk.usage)
      if (pendingUsage !== undefined && !sameUsage(pendingUsage, mappedUsage)) {
        throw new LlmError('xAI provider returned inconsistent usage payloads within one stream', 'MALFORMED_RESPONSE')
      }
      pendingUsage = mappedUsage
    }
  }
  throw new LlmError('SSE payload stream ended without [DONE]', 'STREAM_CLOSED')
}


export function mapResponsesUsage(usage: WireResponsesUsage): TokenUsage {
  if (usage === null || typeof usage !== 'object') {
    throw new LlmError('xAI provider returned an invalid usage payload', 'MALFORMED_RESPONSE')
  }
  const input = tokenCount(usage.input_tokens, 'input')
  const output = tokenCount(usage.output_tokens, 'output')
  const cacheRead = optionalTokenCount(usage.input_tokens_details?.cached_tokens, 'cached input')
  if (cacheRead !== undefined && cacheRead > input) {
    throw new LlmError('xAI provider reported cached input tokens above the input total', 'MALFORMED_RESPONSE')
  }
  const reasoning = optionalTokenCount(usage.output_tokens_details?.reasoning_tokens, 'reasoning')
  if (reasoning !== undefined && reasoning > output) {
    throw new LlmError('xAI provider reported reasoning tokens above the output total', 'MALFORMED_RESPONSE')
  }
  return {
    inputTokens: input - (cacheRead ?? 0),
    outputTokens: output,
    ...cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {},
    ...reasoning !== undefined ? { reasoningTokens: reasoning } : {},
  }
}

interface ResponsesBlock extends OpenBlock {
  outputIndex?: number
  itemId?: string
  before?: unknown[]
  after?: unknown[]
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

function recordItemId(item: Record<string, unknown> | undefined): string | undefined {
  return typeof item?.id === 'string' && item.id.length > 0 ? item.id : undefined
}

function eventItemId(event: WireResponsesEvent): string | undefined {
  return typeof event.item_id === 'string' && event.item_id.length > 0 ? event.item_id : undefined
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
    if (parts === undefined || parts === null) continue
    if (!Array.isArray(parts)) {
      throw new LlmError(`xAI Responses reasoning ${key} is not an array`, 'MALFORMED_RESPONSE')
    }
    for (const part of parts) {
      const record = recordItem(part)
      if (record === undefined || typeof record.text !== 'string') {
        const type = typeof record?.type === 'string' ? record.type : 'unknown'
        throw new LlmError(`unsupported xAI Responses reasoning content part "${type}"`, 'UNSUPPORTED_CONTENT')
      }
      text.push(record.text)
    }
  }
  return text.join('')
}

function responsesMessageText(item: Record<string, unknown>): string {
  if (typeof item.content === 'string') return item.content
  if (item.content === undefined || item.content === null) return ''
  if (!Array.isArray(item.content)) {
    throw new LlmError('xAI Responses message content is not a string or array', 'MALFORMED_RESPONSE')
  }
  const text: string[] = []
  for (const part of item.content) {
    const record = recordItem(part)
    if (record === undefined) {
      throw new LlmError('xAI Responses message content part is not an object', 'MALFORMED_RESPONSE')
    }
    const type = typeof record.type === 'string' ? record.type : 'unknown'
    if (type === 'output_text' || type === 'text') {
      if (typeof record.text !== 'string') {
        throw new LlmError('xAI Responses message text part is missing text', 'MALFORMED_RESPONSE')
      }
      text.push(record.text)
      continue
    }
    throw new LlmError(`unsupported xAI Responses message content part "${type}"`, 'UNSUPPORTED_CONTENT')
  }
  return text.join('')
}

function validFunctionCall(item: Record<string, unknown>): { callId: string; name: string; arguments: string } {
  if (typeof item.call_id !== 'string' || item.call_id.trim().length === 0) {
    throw new LlmError('xAI Responses function_call item is missing a valid call_id', 'MALFORMED_RESPONSE')
  }
  if (typeof item.name !== 'string' || item.name.length === 0) {
    throw new LlmError('xAI Responses function_call item is missing a valid name', 'MALFORMED_RESPONSE')
  }
  if (item.arguments !== undefined && typeof item.arguments !== 'string') {
    throw new LlmError('xAI Responses function_call arguments must be a string', 'MALFORMED_RESPONSE')
  }
  return {
    callId: item.call_id,
    name: item.name,
    arguments: typeof item.arguments === 'string' ? item.arguments : '',
  }
}

function validateOutputItemType(item: Record<string, unknown>): 'reasoning' | 'message' | 'function_call' {
  const type = item.type
  if (type === 'reasoning' || type === 'message' || type === 'function_call') return type
  const label = typeof type === 'string' && type.length > 0 ? type : 'unknown'
  throw new LlmError(`unsupported xAI Responses output item type "${label}"`, 'UNSUPPORTED_CONTENT')
}

function appendCanonicalText(
  block: ResponsesBlock,
  canonical: string,
): string {
  if (canonical.length === 0) return ''
  if (block.text.length === 0) {
    block.text = canonical
    return canonical
  }
  if (canonical === block.text) return ''
  if (canonical.startsWith(block.text)) {
    const suffix = canonical.slice(block.text.length)
    block.text = canonical
    return suffix
  }
  // The terminal item is canonical. Replace the accumulated text in the
  // closing block without synthesizing a second delta that would duplicate
  // already-streamed fragments.
  block.text = canonical
  return ''
}

/**
 * Translate OpenAI Responses-compatible SSE events into harness chunks.
 *
 * Delta events feed live text/reasoning/tool-call blocks. Identity follows
 * output_index first, then item id, then (only when unambiguous) call id.
 * The terminal `response.completed`/`response.incomplete` payload is
 * authoritative for raw output items; every streamed and terminal-only block
 * is reconciled one-to-one and raw reasoning/encrypted items stay ordered and
 * opaque on the finish chunk's replayState.
 */
export async function* translateResponses(payloads: AsyncIterable<string>): AsyncGenerator<StreamChunk> {
  let nextIndex = 0
  const blocks: ResponsesBlock[] = []
  const doneItems = new Map<number, WireResponsesOutputItem>()

  function open(
    kind: ResponsesBlock['kind'],
    outputIndex?: number,
    itemId?: string,
    callId?: string,
  ): ResponsesBlock {
    const block: ResponsesBlock = {
      index: nextIndex++,
      kind,
      text: '',
      ...outputIndex === undefined ? {} : { outputIndex },
      ...itemId === undefined ? {} : { itemId },
      ...callId === undefined ? {} : { callId },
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

  function conflict(message: string): never {
    throw new LlmError(message, 'MALFORMED_RESPONSE')
  }

  function resolveBlock(
    kind: ResponsesBlock['kind'],
    outputIndex: number | undefined,
    itemId: string | undefined,
    callId: string | undefined,
  ): ResponsesBlock | undefined {
    if (outputIndex !== undefined) {
      const existing = blocks.find(block => block.outputIndex === outputIndex)
      if (existing !== undefined) {
        if (existing.kind !== kind) {
          conflict(`xAI Responses output_index ${outputIndex} changed block kind`)
        }
        if (itemId !== undefined && existing.itemId !== undefined && existing.itemId !== itemId) {
          conflict(`xAI Responses output_index ${outputIndex} changed item id`)
        }
        if (
          callId !== undefined
          && existing.kind === 'tool-call'
          && existing.callId !== undefined
          && existing.callId !== callId
        ) {
          conflict(`xAI Responses output_index ${outputIndex} changed call_id`)
        }
        return existing
      }
      if (itemId !== undefined) {
        const adopted = blocks.filter(block =>
          block.kind === kind && block.outputIndex === undefined && block.itemId === itemId)
        if (adopted.length === 1) {
          adopted[0].outputIndex = outputIndex
          return adopted[0]
        }
      }
      if (callId !== undefined) {
        const adopted = blocks.filter(block =>
          block.kind === 'tool-call' && block.outputIndex === undefined && block.callId === callId)
        if (adopted.length === 1) {
          adopted[0].outputIndex = outputIndex
          return adopted[0]
        }
      }
      return undefined
    }
    if (itemId !== undefined) {
      const candidates = blocks.filter(block => block.kind === kind && block.itemId === itemId)
      if (candidates.length === 1) return candidates[0]
      if (candidates.length > 1) conflict(`xAI Responses item_id "${itemId}" is ambiguous`)
    }
    if (callId !== undefined) {
      const candidates = blocks.filter(block => block.kind === 'tool-call' && block.callId === callId)
      if (candidates.length === 1) return candidates[0]
      if (candidates.length > 1) conflict(`xAI Responses call_id "${callId}" is ambiguous`)
    }
    if (kind === 'tool-call' || kind === 'reasoning' || kind === 'text') {
      const anonymous = blocks.filter(block =>
        block.kind === kind
        && block.outputIndex === undefined
        && block.itemId === undefined
        && block.callId === undefined)
      if (anonymous.length === 1) return anonymous[0]
      if (anonymous.length > 1) conflict('xAI Responses stream has ambiguous anonymous blocks')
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
      const rawOutput: unknown[] = Array.isArray(response.output)
        ? response.output
        : [...doneItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item)

      if (response.status !== undefined && typeof response.status !== 'string') {
        throw new LlmError('xAI Responses terminal status is not a string', 'MALFORMED_RESPONSE')
      }
      const responseStatus = typeof response.status === 'string' ? response.status : undefined
      let finishStatus: 'completed' | 'incomplete'
      if (type === 'response.incomplete') {
        if (
          responseStatus !== undefined
          && responseStatus !== 'incomplete'
          && responseStatus !== 'completed'
        ) {
          throw new LlmError(`unknown xAI Responses terminal status "${responseStatus}"`, 'MALFORMED_RESPONSE')
        }
        finishStatus = 'incomplete'
      } else if (responseStatus === undefined || responseStatus === 'completed') {
        finishStatus = 'completed'
      } else if (responseStatus === 'failed') {
        throw responseError(event)
      } else if (responseStatus === 'incomplete') {
        finishStatus = 'incomplete'
      } else {
        throw new LlmError(`unknown xAI Responses terminal status "${responseStatus}"`, 'MALFORMED_RESPONSE')
      }

      const usageRecord = recordItem(response.usage)
      const mappedUsage = usageRecord === undefined
        ? undefined
        : mapResponsesUsage(response.usage as WireResponsesUsage)

      interface CanonicalItem {
        item: Record<string, unknown>
        outputIndex: number
        type: 'reasoning' | 'message' | 'function_call'
        text: string
        itemId?: string
        callId?: string
      }
      const canonical: CanonicalItem[] = []
      const canonicalCallIds = new Set<string>()
      for (let outputIndex = 0; outputIndex < rawOutput.length; outputIndex += 1) {
        const item = recordItem(rawOutput[outputIndex])
        if (item === undefined) {
          throw new LlmError(`xAI Responses output item ${outputIndex} is not an object`, 'MALFORMED_RESPONSE')
        }
        const itemType = validateOutputItemType(item)
        const itemId = recordItemId(item)
        if (itemType === 'reasoning') {
          canonical.push({
            item,
            outputIndex,
            type: itemType,
            text: responsesReasoningText(item),
            ...itemId === undefined ? {} : { itemId },
          })
          continue
        }
        if (itemType === 'message') {
          canonical.push({
            item,
            outputIndex,
            type: itemType,
            text: responsesMessageText(item),
            ...itemId === undefined ? {} : { itemId },
          })
          continue
        }
        const call = validFunctionCall(item)
        if (canonicalCallIds.has(call.callId)) {
          conflict(
            `xAI Responses returned multiple function_call items with duplicate call_id "${call.callId}"`,
          )
        }
        canonicalCallIds.add(call.callId)
        canonical.push({
          item,
          outputIndex,
          type: itemType,
          text: call.arguments,
          ...itemId === undefined ? {} : { itemId },
          callId: call.callId,
        })
      }

      const matched = new Set<ResponsesBlock>()
      let pendingHidden: unknown[] = []
      const attachBefore = (block: ResponsesBlock): void => {
        if (pendingHidden.length === 0) return
        block.before = [...(block.before ?? []), ...pendingHidden]
        pendingHidden = []
      }

      for (const entry of canonical) {
        if (entry.type === 'reasoning') {
          let block = resolveBlock('reasoning', entry.outputIndex, entry.itemId, undefined)
          if (entry.text.length === 0) {
            if (block === undefined) {
              pendingHidden.push(entry.item)
              continue
            }
            attachBefore(block)
            block.rawItems ??= []
            block.rawItems.push(entry.item)
            if (entry.itemId !== undefined && block.itemId === undefined) block.itemId = entry.itemId
            matched.add(block)
            continue
          }
          if (block === undefined) {
            block = open('reasoning', entry.outputIndex, entry.itemId)
            block.rawItems = [entry.item]
            attachBefore(block)
            matched.add(block)
            yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
            block.text = entry.text
            yield { type: 'reasoning-delta', index: block.index, text: entry.text }
            continue
          }
          attachBefore(block)
          block.rawItems ??= []
          block.rawItems.push(entry.item)
          if (entry.itemId !== undefined && block.itemId === undefined) block.itemId = entry.itemId
          matched.add(block)
          const suffix = appendCanonicalText(block, entry.text)
          if (suffix.length > 0) {
            yield { type: 'reasoning-delta', index: block.index, text: suffix }
          }
          continue
        }
        if (entry.type === 'message') {
          let block = resolveBlock('text', entry.outputIndex, entry.itemId, undefined)
          if (entry.text.length === 0) {
            if (block !== undefined) {
              attachBefore(block)
              block.text = ''
              matched.add(block)
            }
            continue
          }
          if (block === undefined) {
            block = open('text', entry.outputIndex, entry.itemId)
            attachBefore(block)
            matched.add(block)
            yield { type: 'block-start', index: block.index, blockType: 'text' }
            block.text = entry.text
            yield { type: 'text-delta', index: block.index, text: entry.text }
            continue
          }
          attachBefore(block)
          if (entry.itemId !== undefined && block.itemId === undefined) block.itemId = entry.itemId
          matched.add(block)
          const suffix = appendCanonicalText(block, entry.text)
          if (suffix.length > 0) {
            yield { type: 'text-delta', index: block.index, text: suffix }
          }
          continue
        }
        let block = resolveBlock('tool-call', entry.outputIndex, entry.itemId, entry.callId)
        if (block === undefined) {
          block = open('tool-call', entry.outputIndex, entry.itemId, entry.callId)
          block.name = typeof entry.item.name === 'string' ? entry.item.name : ''
          block.text = entry.text
          block.rawItem = entry.item
          attachBefore(block)
          matched.add(block)
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
          yield toolDelta(block, block.text)
          continue
        }
        if (block.callId !== undefined && block.callId !== entry.callId) {
          conflict(`xAI Responses function_call call_id changed from "${block.callId}" to "${entry.callId}"`)
        }
        if (block.callId === undefined) block.callId = entry.callId
        if (entry.itemId !== undefined && block.itemId === undefined) block.itemId = entry.itemId
        if (typeof entry.item.name === 'string' && block.name !== entry.item.name) {
          block.name = entry.item.name
        }
        block.rawItem = entry.item
        attachBefore(block)
        matched.add(block)
        const suffix = appendCanonicalText(block, entry.text)
        if (suffix.length > 0) {
          yield toolDelta(block, suffix)
        }
      }

      for (const block of blocks) {
        if (matched.has(block) || block.kind !== 'tool-call') continue
        if (finishStatus === 'completed') {
          conflict(`xAI Responses streamed function_call block ${block.outputIndex ?? block.index} is missing from terminal output`)
        }
      }

      if (pendingHidden.length > 0) {
        if (blocks.length > 0) {
          const last = blocks.at(-1)
          if (last !== undefined) {
            last.after = [...(last.after ?? []), ...pendingHidden]
          }
        } else {
          const carrier = open('reasoning')
          carrier.rawItems = pendingHidden
          carrier.text = ''
          matched.add(carrier)
          yield { type: 'block-start', index: carrier.index, blockType: 'reasoning' }
        }
        pendingHidden = []
      }

      const blockCallIds = new Set<string>()
      for (const block of blocks) {
        if (block.kind !== 'tool-call') continue
        if (typeof block.callId !== 'string' || block.callId.trim().length === 0) {
          conflict('xAI Responses function_call block has no valid call_id')
        }
        if (blockCallIds.has(block.callId)) {
          conflict(`xAI Responses returned multiple function_call blocks with duplicate call_id "${block.callId}"`)
        }
        blockCallIds.add(block.callId)
      }

      const visible = blocks.some(block =>
        block.kind === 'tool-call'
        || (block.kind === 'text' && block.text.length > 0)
        || (block.kind === 'reasoning' && block.text.length > 0))
      const blockMetas: ResponsesReplayBlock[] = []
      for (const block of blocks) {
        yield { type: 'block-end', index: block.index, block: closeBlock(block) }
        blockMetas.push({
          kind: block.kind,
          ...block.before !== undefined && block.before.length > 0 ? { before: block.before } : {},
          ...block.after !== undefined && block.after.length > 0 ? { after: block.after } : {},
          ...block.kind === 'reasoning' && block.rawItems !== undefined && block.rawItems.length > 0
            ? { items: block.rawItems }
            : {},
          ...block.kind === 'tool-call' && block.rawItem !== undefined ? { item: block.rawItem } : {},
        })
      }
      if (mappedUsage !== undefined) {
        yield { type: 'usage', usage: mappedUsage }
      }
      let reason: FinishReason
      if (finishStatus === 'incomplete') {
        const detail = response.incomplete_details?.reason
        reason = detail === 'content_filter'
          ? { kind: 'error', failure: { message: `model stopped: ${detail}`, code: 'CONTENT_REFUSED' } }
          : { kind: 'max-tokens' }
      } else if (blocks.length === 0 || !visible) {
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
      if (item === undefined) {
        throw new LlmError('xAI Responses output_item event has no item object', 'MALFORMED_RESPONSE')
      }
      const itemType = validateOutputItemType(item)
      if (itemType === 'function_call') {
        const call = validFunctionCall(item)
        const outputIndex = eventOutputIndex(event)
        const itemId = recordItemId(item)
        let block = resolveBlock('tool-call', outputIndex, itemId, call.callId)
        const opened = block === undefined
        if (block === undefined) {
          block = open('tool-call', outputIndex, itemId, call.callId)
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        } else {
          if (block.callId === undefined) block.callId = call.callId
          if (itemId !== undefined && block.itemId === undefined) block.itemId = itemId
        }
        const previousName = block.name
        block.name = call.name
        const identityChanged = block.name !== previousName
        let argumentsDelta = ''
        if (block.text.length === 0) {
          argumentsDelta = call.arguments
          block.text = call.arguments
        } else if (type === 'response.output_item.done') {
          if (call.arguments === block.text) {
            argumentsDelta = ''
          } else if (call.arguments.startsWith(block.text)) {
            argumentsDelta = call.arguments.slice(block.text.length)
            block.text = call.arguments
          } else {
            block.text = call.arguments
          }
        }
        if (type === 'response.output_item.done') block.rawItem = item
        if (opened || identityChanged || argumentsDelta.length > 0) {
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
      const itemId = eventItemId(event)
      let block = resolveBlock('tool-call', outputIndex, itemId, undefined)
      if (block === undefined) {
        block = open('tool-call', outputIndex, itemId)
        yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
      } else if (itemId !== undefined && block.itemId === undefined) {
        block.itemId = itemId
      }
      block.text += event.delta
      yield toolDelta(block, event.delta)
      continue
    }

    if (type === 'response.function_call_arguments.done') {
      if (typeof event.arguments !== 'string') continue
      const outputIndex = eventOutputIndex(event)
      const itemId = eventItemId(event)
      let block = resolveBlock('tool-call', outputIndex, itemId, undefined)
      const opened = block === undefined
      if (block === undefined) {
        block = open('tool-call', outputIndex, itemId)
        yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
      } else if (itemId !== undefined && block.itemId === undefined) {
        block.itemId = itemId
      }
      const suffix = appendCanonicalText(block, event.arguments)
      if (suffix.length > 0 || (opened && event.arguments.length > 0)) {
        yield toolDelta(block, suffix.length > 0 ? suffix : event.arguments)
      }
      continue
    }

    if (
      type === 'response.reasoning_summary_text.delta'
      || type === 'response.reasoning_text.delta'
      || type === 'response.reasoning_summary_text.done'
      || type === 'response.reasoning_text.done'
    ) {
      const isDelta = type.endsWith('.delta')
      const text = isDelta
        ? typeof event.delta === 'string' ? event.delta : ''
        : typeof event.text === 'string' ? event.text : ''
      if (text.length === 0) continue
      const outputIndex = eventOutputIndex(event)
      const itemId = eventItemId(event)
      let block = resolveBlock('reasoning', outputIndex, itemId, undefined)
      if (block === undefined) {
        block = open('reasoning', outputIndex, itemId)
        yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
      } else if (itemId !== undefined && block.itemId === undefined) {
        block.itemId = itemId
      }
      if (isDelta) {
        const suffix = appendCanonicalText(block, block.text + text)
        if (suffix.length > 0) {
          yield { type: 'reasoning-delta', index: block.index, text: suffix }
        }
      } else {
        const suffix = appendCanonicalText(block, text)
        if (suffix.length > 0) {
          yield { type: 'reasoning-delta', index: block.index, text: suffix }
        }
      }
      continue
    }

    if (type === 'response.output_text.delta' || type === 'response.output_text.done') {
      const text = type.endsWith('.delta')
        ? typeof event.delta === 'string' ? event.delta : ''
        : typeof event.text === 'string' ? event.text : ''
      if (text.length === 0) continue
      const outputIndex = eventOutputIndex(event)
      const itemId = eventItemId(event)
      let block = resolveBlock('text', outputIndex, itemId, undefined)
      if (block === undefined) {
        block = open('text', outputIndex, itemId)
        yield { type: 'block-start', index: block.index, blockType: 'text' }
      } else if (itemId !== undefined && block.itemId === undefined) {
        block.itemId = itemId
      }
      if (type.endsWith('.delta')) {
        const suffix = appendCanonicalText(block, block.text + text)
        if (suffix.length > 0) {
          yield { type: 'text-delta', index: block.index, text: suffix }
        }
      } else {
        const suffix = appendCanonicalText(block, text)
        if (suffix.length > 0) {
          yield { type: 'text-delta', index: block.index, text: suffix }
        }
      }
      continue
    }
  }
  throw new LlmError('Responses SSE payload stream ended without response.completed', 'STREAM_CLOSED')
}
