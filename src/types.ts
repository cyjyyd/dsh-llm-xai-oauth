export type XaiApiBackend = 'responses' | 'chat_completions'

/** Request body for `POST {baseURL}/chat/completions`. */
export interface WireRequest {
  model: string
  messages: WireMessage[]
  stream: true
  stream_options: { include_usage: true }
  reasoning_effort?: 'low' | 'medium' | 'high' | 'xhigh'
  tools?: WireTool[]
  temperature?: number
  max_tokens?: number
  stop?: string[]
}

export type WireContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

export interface WireSystemMessage {
  role: 'system'
  content: string
}

export interface WireUserMessage {
  role: 'user'
  content: string | WireContentPart[]
}

export interface WireToolMessage {
  role: 'tool'
  tool_call_id: string
  content: string | WireContentPart[]
}

export interface WireAssistantMessage {
  role: 'assistant'
  content: string | null
  reasoning_content?: string
  tool_calls?: WireToolCall[]
}

export type WireMessage =
  | WireSystemMessage
  | WireUserMessage
  | WireAssistantMessage
  | WireToolMessage

export interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface WireTool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface WireChunk {
  choices?: WireChoice[]
  usage?: WireUsage | null
}

export interface WireChoice {
  delta?: WireDelta
  finish_reason?: string | null
}

export interface WireDelta {
  role?: string
  content?: string | null
  reasoning_content?: string | null
  tool_calls?: WireToolCallDelta[]
}

export interface WireToolCallDelta {
  index: number
  id?: string
  type?: 'function'
  function?: {
    name?: string
    arguments?: string
  }
}

export interface WireUsage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens?: number
  prompt_cache_hit_tokens?: number
  prompt_cache_miss_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
  completion_tokens_details?: { reasoning_tokens?: number }
}

export interface WireError {
  error?: { message?: string; type?: string; code?: string }
}

/** Request body for `POST {baseURL}/responses` (OpenAI Responses-compatible). */
export interface WireResponsesRequest {
  model: string
  input: WireResponsesInputItem[]
  stream: true
  store: false
  include: ['reasoning.encrypted_content']
  reasoning?: { effort: 'low' | 'medium' | 'high' | 'xhigh'; summary?: 'concise' }
  tools?: WireResponsesTool[]
  temperature?: number
  max_output_tokens?: number
  stop?: string[]
}

export type WireResponsesContentPart =
  | { type: 'input_text'; text: string }
  | { type: 'output_text'; text: string }
  | { type: 'input_image'; image_url: string }

export interface WireResponsesMessage {
  type: 'message'
  role: 'system' | 'user' | 'assistant'
  content: string | WireResponsesContentPart[]
}

export interface WireResponsesReasoningItem {
  type: 'reasoning'
  id?: string
  summary?: unknown[]
  content?: unknown[]
  encrypted_content?: string
  [key: string]: unknown
}

export interface WireResponsesFunctionCallItem {
  type: 'function_call'
  id?: string
  call_id: string
  name: string
  arguments: string
  [key: string]: unknown
}

export interface WireResponsesFunctionCallOutputItem {
  type: 'function_call_output'
  call_id: string
  output: string | WireResponsesContentPart[]
}

/** Opaque replayable provider item retained from a Responses output array. */
export type WireResponsesReplayItem = Record<string, unknown>

export type WireResponsesInputItem =
  | WireResponsesMessage
  | WireResponsesReasoningItem
  | WireResponsesFunctionCallItem
  | WireResponsesFunctionCallOutputItem
  | WireResponsesReplayItem

export interface WireResponsesTool {
  type: 'function'
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface WireResponsesUsage {
  input_tokens: number
  output_tokens: number
  total_tokens?: number
  input_tokens_details?: { cached_tokens?: number }
  output_tokens_details?: { reasoning_tokens?: number }
}

export interface WireResponsesOutputItem {
  type?: string
  id?: string
  call_id?: string
  name?: string
  arguments?: string
  summary?: unknown[]
  content?: unknown[]
  encrypted_content?: string
  status?: string
  [key: string]: unknown
}

export interface WireResponsesResponse {
  id?: string
  model?: string
  status?: string
  output?: WireResponsesOutputItem[]
  usage?: WireResponsesUsage | null
  error?: { code?: string; message?: string } | null
  incomplete_details?: { reason?: string } | null
  [key: string]: unknown
}

export interface WireResponsesEvent {
  type?: string
  delta?: string
  arguments?: string
  output_index?: number
  content_index?: number
  summary_index?: number
  item_id?: string
  item?: WireResponsesOutputItem
  response?: WireResponsesResponse
  error?: { code?: string; message?: string }
  [key: string]: unknown
}

/**
 * Adapter-private replay metadata carried in the Host's ReplayEnvelope.
 * `blocks` aligns one entry per emitted content block in stream order, as the
 * Host assembler requires; `response` carries the stable response-level facts.
 */
export interface ResponsesReplayBlock {
  kind: 'text' | 'reasoning' | 'tool-call'
  /** Raw output items that must be replayed immediately before this block. */
  before?: unknown[]
  /** Raw output items that must be replayed immediately after this block. */
  after?: unknown[]
  /** Raw reasoning output items represented by this reasoning block. */
  items?: unknown[]
  /** Raw function_call output item represented by this tool-call block. */
  item?: unknown
}

export interface ResponsesReplayState {
  protocol: 'responses'
  response: {
    id?: string
    model?: string
    status?: string
  }
  blocks?: ResponsesReplayBlock[]
}
