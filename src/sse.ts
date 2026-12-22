import { EventSourceParserStream } from 'eventsource-parser/stream'
import { LlmError } from '@deepseek-ai/dsh-llm'

export const DONE = '[DONE]'

export interface ParseSseOptions {
  /** Chat Completions requires `[DONE]`; Responses ends on its terminal event. */
  requireDone?: boolean
}

export async function* parseSse(
  stream: ReadableStream<Uint8Array>,
  onComment?: (comment: string) => void,
  options: ParseSseOptions = {},
): AsyncGenerator<string> {
  const events = stream
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream({ onComment }))
  for await (const { data } of events) {
    yield data
    if (data === DONE) return
  }
  if (options.requireDone ?? true) {
    throw new LlmError('SSE stream ended without [DONE]', 'STREAM_CLOSED')
  }
}
