import { contentHasImage, LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm'
import type {
  ResponsesReplayBlock,
  ResponsesReplayState,
  WireContentPart,
  WireMessage,
  WireRequest,
  WireResponsesContentPart,
  WireResponsesInputItem,
  WireResponsesRequest,
  WireResponsesTool,
  WireTool,
} from './types.js'

/**
 * One model-visible message, read structurally so the same build serves both
 * hosts this plugin declares:
 *
 * - dsh 0.1.5-rc carries a tool result as a `tool-result` block inside a
 *   user-role message (`toolCallId` lives on the block).
 * - dsh 0.1.7-rc.1 carries it as its own `tool`-role message (`toolCallId`
 *   lives on the message) and may also hand adapters a `developer` message.
 *
 * `GenerateOptions.messages` is also wider than durable `Message` on 0.1.7
 * (request-only user inputs have no id), so this does not import `Message`.
 */
interface RequestMessage {
  role: string
  content: readonly ContentBlock[]
  toolCallId?: string
  isError?: boolean
  source?: unknown
}

export type ImageDataByAttachmentId = ReadonlyMap<string, string>
export type XaiReasoningEffort = 'off' | 'low' | 'medium' | 'high' | 'xhigh'

export interface RequestDefaults {
  reasoningEffort?: XaiReasoningEffort
}

interface ToolPairing {
  noteCall(id: string): void
  noteResult(id: string): void
  noteLegacyResult(id: string): void
  finish(): void
}

function createToolPairing(allowLegacyStandalone: boolean): ToolPairing {
  const declared = new Set<string>()
  const matched = new Set<string>()
  const noteCall = (id: string): void => {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new LlmError('xAI assistant tool call is missing its tool call id', 'INVALID_REQUEST')
    }
    if (declared.has(id)) {
      throw new LlmError(`xAI assistant declared duplicate tool call id "${id}"`, 'INVALID_REQUEST')
    }
    declared.add(id)
  }
  const noteResult = (id: string): void => {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new LlmError('xAI tool result is missing its tool call id', 'INVALID_REQUEST')
    }
    if (!declared.has(id)) {
      throw new LlmError(`xAI tool result "${id}" has no matching tool call`, 'INVALID_REQUEST')
    }
    if (matched.has(id)) {
      throw new LlmError(`xAI tool result "${id}" is a duplicate for one tool call`, 'INVALID_REQUEST')
    }
    matched.add(id)
  }
  return {
    noteCall,
    noteResult,
    noteLegacyResult(id: string) {
      if (declared.has(id) || declared.size > 0 || !allowLegacyStandalone) {
        noteResult(id)
        return
      }
      // 0.1.5 standalone tool-result compatibility: a legacy nested result
      // without any assistant call in the same request stays pass-through.
    },
    finish() {
      for (const id of declared) {
        if (!matched.has(id)) {
          throw new LlmError(`xAI tool call "${id}" has no matching result`, 'INVALID_REQUEST')
        }
      }
    },
  }
}

function imageDataUrl(mediaType: string, base64: string): string {
  return `data:${mediaType};base64,${base64}`
}

/**
 * A 0.1.5 tool result nested inside a user message. 0.1.7 has no such block,
 * so this reads the fields structurally and never narrows `ContentBlock`:
 * a type predicate would have to be assignable to every block in the union,
 * which a shape the current host does not declare can never be.
 */
function legacyToolResult(block: ContentBlock): { toolCallId: string; content: readonly ContentBlock[] } | undefined {
  const record = block as { type?: unknown; toolCallId?: unknown; content?: unknown }
  if (record.type !== 'tool-result') return undefined
  if (typeof record.toolCallId !== 'string' || !Array.isArray(record.content)) return undefined
  return { toolCallId: record.toolCallId, content: record.content as readonly ContentBlock[] }
}

function visibleText(blocks: readonly ContentBlock[]): string {
  return flattenText(blocks.filter(block => {
    if (block.type !== 'image') return true
    return (block as { offloaded?: unknown }).offloaded !== true
  }))
}

function contentParts(blocks: readonly ContentBlock[], images: ImageDataByAttachmentId): WireContentPart[] {
  const parts: WireContentPart[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.length > 0) parts.push({ type: 'text', text: block.text })
    } else if (block.type === 'image') {
      // 0.1.7 marks an occurrence the harness already replaced with
      // placeholder text. The flag is absent on 0.1.5, where every image is
      // still bytes. Sending bytes for a marked one would undo that decision.
      if ((block as { offloaded?: unknown }).offloaded === true) continue
      const base64 = images.get(block.attachment.attachmentId)
      if (base64 === undefined) {
        throw new LlmError(
          `xAI image serialization has no bytes for attachment "${block.attachment.attachmentId}"`,
          'UNSUPPORTED_CONTENT',
        )
      }
      parts.push({
        type: 'image_url',
        image_url: { url: imageDataUrl(block.attachment.mediaType, base64) },
      })
    } else {
      const legacy = legacyToolResult(block)
      if (legacy !== undefined) parts.push(...contentParts(legacy.content, images))
    }
  }
  return parts
}

function assertRoleTextOnly(
  role: 'system' | 'assistant',
  blocks: readonly ContentBlock[],
  adapter = 'chat-completions',
): void {
  if (contentHasImage(blocks)) {
    throw new LlmError(
      `The xAI ${adapter} adapter cannot represent an image in a ${role} message.`,
      'UNSUPPORTED_CONTENT',
    )
  }
}

function flattenText(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}

export function reasoningEffort(effort: string): Exclude<XaiReasoningEffort, 'off'> | 'off' {
  if (effort === 'off' || effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh') {
    return effort
  }
  if (effort === 'max') return 'xhigh'
  throw new LlmError(`xAI does not support reasoning effort "${effort}"`, 'UNSUPPORTED_REASONING_EFFORT')
}

function serializeAssistant(message: RequestMessage): WireMessage {
  const text = flattenText(message.content)
  const reasoning = message.content
    .filter(block => block.type === 'reasoning')
    .map(block => block.text)
    .join('')
  const toolCalls = message.content
    .filter(block => block.type === 'tool-call')
    .map(block => ({
      id: block.id,
      type: 'function' as const,
      function: { name: block.name, arguments: block.arguments },
    }))
  return {
    role: 'assistant',
    content: text,
    ...toolCalls.length > 0 && reasoning.length > 0 ? { reasoning_content: reasoning } : {},
    ...toolCalls.length > 0 ? { tool_calls: toolCalls } : {},
  }
}

function toolWireMessage(
  toolCallId: string,
  content: readonly ContentBlock[],
  images: ImageDataByAttachmentId,
): WireMessage {
  return {
    role: 'tool',
    tool_call_id: toolCallId,
    content: contentHasImage(content)
      ? contentParts(content, images)
      : flattenText(content) || '(no output)',
  }
}

/**
 * Translate harness messages onto the OpenAI-compatible wire shape.
 *
 * Both hosts this plugin runs on leave `GenerateOptions.system` undefined for
 * a loop-built request and carry the rendered prompt as a leading
 * `system`-role message. `serializeRequest` still prepends `options.system`
 * when a hand-built one-shot sets it.
 *
 * Tool results differ by host and both shapes are read here: 0.1.5 nests a
 * `tool-result` block in a user message, 0.1.7 sends a `tool`-role message.
 * Either way the wire is an OpenAI `tool` message keyed by the call id.
 *
 * `file` blocks and offloaded images are projected to text by the harness
 * before dispatch. A newer agent loop can produce `developer` tool-change
 * messages, but the Host's `projectToolUpdates()` removes them for this route
 * because it does not declare `toolUpdate`; the serializer drops them as well
 * instead of inventing a role. Unknown roles and block types fall through as a
 * no-op.
 */
export function serializeMessages(
  messages: readonly RequestMessage[],
  images: ImageDataByAttachmentId = new Map(),
): WireMessage[] {
  const wire: WireMessage[] = []
  const pairing = createToolPairing(true)
  for (const message of messages) {
    if (message.role === 'developer') continue
    if (message.role === 'system') {
      assertRoleTextOnly('system', message.content)
      wire.push({ role: 'system', content: flattenText(message.content) })
      continue
    }
    if (message.role === 'assistant') {
      assertRoleTextOnly('assistant', message.content)
      for (const block of message.content) {
        if (block.type === 'tool-call') pairing.noteCall(block.id)
      }
      wire.push(serializeAssistant(message))
      continue
    }
    if (message.role === 'tool') {
      const toolCallId = message.toolCallId
      if (toolCallId === undefined || toolCallId.length === 0) {
        throw new LlmError('xAI tool result is missing its tool call id', 'INVALID_REQUEST')
      }
      pairing.noteResult(toolCallId)
      wire.push(toolWireMessage(toolCallId, message.content, images))
      continue
    }
    const legacyResults = message.content.flatMap(block => {
      const legacy = legacyToolResult(block)
      return legacy === undefined ? [] : [legacy]
    })
    const regular = message.content.filter(block => legacyToolResult(block) === undefined)
    const regularHasImage = contentHasImage(regular)
    if (regular.length > 0 || legacyResults.length === 0) {
      wire.push({
        role: 'user',
        content: regularHasImage ? contentParts(regular, images) : visibleText(regular),
      })
    }
    for (const result of legacyResults) {
      pairing.noteLegacyResult(result.toolCallId)
      wire.push(toolWireMessage(result.toolCallId, result.content, images))
    }
  }
  pairing.finish()
  return wire
}


function responsesContentParts(
  blocks: readonly ContentBlock[],
  images: ImageDataByAttachmentId,
): WireResponsesContentPart[] {
  const parts: WireResponsesContentPart[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.length > 0) parts.push({ type: 'input_text', text: block.text })
    } else if (block.type === 'image') {
      if ((block as { offloaded?: unknown }).offloaded === true) continue
      const base64 = images.get(block.attachment.attachmentId)
      if (base64 === undefined) {
        throw new LlmError(
          `xAI image serialization has no bytes for attachment "${block.attachment.attachmentId}"`,
          'UNSUPPORTED_CONTENT',
        )
      }
      parts.push({
        type: 'input_image',
        image_url: imageDataUrl(block.attachment.mediaType, base64),
      })
    } else {
      const legacy = legacyToolResult(block)
      if (legacy !== undefined) parts.push(...responsesContentParts(legacy.content, images))
    }
  }
  return parts
}

function responsesMessageContent(
  blocks: readonly ContentBlock[],
  images: ImageDataByAttachmentId,
): string | WireResponsesContentPart[] {
  return contentHasImage(blocks)
    ? responsesContentParts(blocks, images)
    : visibleText(blocks)
}

function responsesToolOutput(
  content: readonly ContentBlock[],
  images: ImageDataByAttachmentId,
): string | WireResponsesContentPart[] {
  if (!contentHasImage(content)) return flattenText(content) || '(no output)'
  const parts = responsesContentParts(content, images)
  return parts.length > 0 ? parts : '(no output)'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readReplayState(message: RequestMessage): ResponsesReplayState | undefined {
  const source = isRecord(message.source) ? message.source : undefined
  const state = source?.replayState
  if (!isRecord(state)) return undefined
  if (state.protocol !== 'responses') return undefined
  const response = state.response
  if (!isRecord(response)) return undefined
  if (!Array.isArray(state.blocks)) return undefined
  const blocks: ResponsesReplayBlock[] = []
  for (const candidate of state.blocks) {
    if (!isRecord(candidate) || typeof candidate.kind !== 'string') return undefined
    if (candidate.kind !== 'text' && candidate.kind !== 'reasoning' && candidate.kind !== 'tool-call') {
      return undefined
    }
    blocks.push(candidate as unknown as ResponsesReplayBlock)
  }
  if (blocks.length !== message.content.length) return undefined
  const expectedKinds = message.content.map(block =>
    block.type === 'reasoning' ? 'reasoning' : block.type === 'text' ? 'text' : block.type === 'tool-call' ? 'tool-call' : undefined)
  if (blocks.some((block, position) => block.kind !== expectedKinds[position])) return undefined
  return {
    protocol: 'responses',
    response: {
      ...typeof response.id === 'string' ? { id: response.id } : {},
      ...typeof response.model === 'string' ? { model: response.model } : {},
      ...typeof response.status === 'string' ? { status: response.status } : {},
    },
    blocks,
  }
}

/** Replay raw Responses output items unchanged except for output-only status. */
function replayItem(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined
  const copy = { ...value }
  delete copy.status
  if (copy.type === 'reasoning' && Array.isArray(copy.content)) {
    copy.content = copy.content.map((part) => {
      if (isRecord(part) && typeof part.type !== 'string') return { type: 'reasoning_text', ...part }
      return part
    })
  }
  return copy
}

function pushReplayReasoningItems(target: WireResponsesInputItem[], items: unknown): void {
  if (!Array.isArray(items)) return
  for (const raw of items) {
    const item = replayItem(raw)
    if (item === undefined || item.type !== 'reasoning') {
      throw new LlmError('xAI Responses replay metadata contains a non-reasoning item', 'INVALID_REPLAY_STATE')
    }
    target.push(item as WireResponsesInputItem)
  }
}

function responsesAssistantItems(
  message: RequestMessage,
  replay: ResponsesReplayState | undefined,
  pairing: ToolPairing,
): WireResponsesInputItem[] {
  assertRoleTextOnly('assistant', message.content, 'responses')
  const items: WireResponsesInputItem[] = []
  const blocks = replay?.blocks
  message.content.forEach((block, position) => {
    const meta = blocks?.[position]
    if (meta !== undefined) pushReplayReasoningItems(items, meta.before)
    if (block.type === 'reasoning') {
      if (meta?.kind === 'reasoning') pushReplayReasoningItems(items, meta.items)
      if (meta !== undefined) pushReplayReasoningItems(items, meta.after)
      return
    }
    if (block.type === 'text') {
      if (block.text.length > 0) {
        items.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: block.text }],
        })
      }
      if (meta !== undefined) pushReplayReasoningItems(items, meta.after)
      return
    }
    if (block.type === 'tool-call') {
      pairing.noteCall(block.id)
      const raw = meta?.kind === 'tool-call' ? replayItem(meta.item) : undefined
      if (
        raw !== undefined
        && raw.type === 'function_call'
        && raw.call_id === block.id
        && raw.name === block.name
        && raw.arguments === block.arguments
      ) {
        items.push(raw as WireResponsesInputItem)
      } else {
        items.push({
          type: 'function_call',
          call_id: block.id,
          name: block.name,
          arguments: block.arguments,
        })
      }
      if (meta !== undefined) pushReplayReasoningItems(items, meta.after)
    }
  })
  return items
}

function serializeResponsesInput(
  messages: readonly RequestMessage[],
  images: ImageDataByAttachmentId = new Map(),
): WireResponsesInputItem[] {
  const input: WireResponsesInputItem[] = []
  const pairing = createToolPairing(false)
  for (const message of messages) {
    if (message.role === 'developer') continue
    if (message.role === 'system') {
      assertRoleTextOnly('system', message.content, 'responses')
      input.push({ type: 'message', role: 'system', content: flattenText(message.content) })
      continue
    }
    if (message.role === 'assistant') {
      input.push(...responsesAssistantItems(message, readReplayState(message), pairing))
      continue
    }
    if (message.role === 'tool') {
      const toolCallId = message.toolCallId
      if (toolCallId === undefined || toolCallId.length === 0) {
        throw new LlmError('xAI tool result is missing its tool call id', 'INVALID_REQUEST')
      }
      pairing.noteResult(toolCallId)
      input.push({
        type: 'function_call_output',
        call_id: toolCallId,
        output: responsesToolOutput(message.content, images),
      })
      continue
    }
    const legacyResults = message.content.flatMap((block) => {
      const legacy = legacyToolResult(block)
      return legacy === undefined ? [] : [legacy]
    })
    const regular = message.content.filter(block => legacyToolResult(block) === undefined)
    if (regular.length > 0 || legacyResults.length === 0) {
      input.push({
        type: 'message',
        role: 'user',
        content: responsesMessageContent(regular, images),
      })
    }
    for (const result of legacyResults) {
      pairing.noteLegacyResult(result.toolCallId)
      input.push({
        type: 'function_call_output',
        call_id: result.toolCallId,
        output: responsesToolOutput(result.content, images),
      })
    }
  }
  pairing.finish()
  return input
}

/**
 * Translate harness messages onto the OpenAI Responses-compatible wire shape.
 * Assistant turns replay the response output items retained by the Host's
 * ReplayEnvelope, including encrypted reasoning, while tool results become
 * `function_call_output` items keyed by the same `call_id`.
 */
export function serializeResponsesRequest(
  options: GenerateOptions,
  defaults: RequestDefaults = {},
  images: ImageDataByAttachmentId = new Map(),
): WireResponsesRequest {
  const input: WireResponsesInputItem[] = []
  if (options.system !== undefined) {
    input.push({ type: 'message', role: 'system', content: options.system })
  }
  input.push(...serializeResponsesInput(options.messages, images))
  const tools: WireResponsesTool[] | undefined = options.tools?.map(tool => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }))
  const effort = options.purpose === 'session-title'
    ? 'off'
    : options.reasoningEffort === undefined
      ? defaults.reasoningEffort
      : reasoningEffort(String(options.reasoningEffort))
  return {
    model: options.model,
    input,
    stream: true,
    store: false,
    include: ['reasoning.encrypted_content'],
    ...effort !== undefined && effort !== 'off'
      ? { reasoning: { effort, summary: 'concise' as const } }
      : {},
    ...tools !== undefined && tools.length > 0 ? { tools } : {},
    ...options.temperature !== undefined ? { temperature: options.temperature } : {},
    ...options.maxTokens === undefined ? {} : { max_output_tokens: options.maxTokens },
    ...options.stop !== undefined ? { stop: options.stop } : {},
  }
}

export function serializeRequest(
  options: GenerateOptions,
  defaults: RequestDefaults = {},
  images: ImageDataByAttachmentId = new Map(),
): WireRequest {
  const messages: WireMessage[] = []
  if (options.system !== undefined) messages.push({ role: 'system', content: options.system })
  messages.push(...serializeMessages(options.messages, images))
  const tools: WireTool[] | undefined = options.tools?.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }))
  const effort = options.purpose === 'session-title'
    ? 'off'
    : options.reasoningEffort === undefined
      ? defaults.reasoningEffort
      : reasoningEffort(String(options.reasoningEffort))
  return {
    model: options.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    ...effort !== undefined && effort !== 'off' ? { reasoning_effort: effort } : {},
    ...tools !== undefined && tools.length > 0 ? { tools } : {},
    ...options.temperature !== undefined ? { temperature: options.temperature } : {},
    ...options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens },
    ...options.stop !== undefined ? { stop: options.stop } : {},
  }
}
