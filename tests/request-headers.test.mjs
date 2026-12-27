/**
 * Regression: inference requests must carry the Grok workspace identity.
 *
 * `attributionHeaders()` supplies a generic `user-agent`; the Grok client
 * headers have to win so the subscription proxy sees the pinned CLI identity.
 */
import './isolate.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { XaiAdapter } from '../lib/adapter.js'
import { resolveAdapterOptions } from '../lib/index.js'

test('inference requests keep the Grok workspace client headers', { timeout: 20000 }, async () => {
  const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']
  const savedProxy = new Map(proxyKeys.map(key => [key, process.env[key]]))
  for (const key of proxyKeys) delete process.env[key]

  let captured
  const server = createServer((request, response) => {
    captured = request.headers
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
    response.write('data: [DONE]\n\n')
    response.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `http://127.0.0.1:${port}/v1`,
        streamIdleTimeoutMs: 5000,
      }),
      resolveAccessToken: async () => 'synthetic-token',
    })
    for await (const _chunk of adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      // Drain the stream; the assertion is on the captured request headers.
    }
    assert.match(String(captured?.['user-agent']), /^xai-grok-workspace\//u)
    assert.equal(captured?.['x-grok-client-version'], '1.0.98')
    assert.equal(captured?.['x-grok-client-mode'], 'cli')
    assert.equal(captured?.['user-agent'], 'xai-grok-workspace/1.0.98')
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    for (const [key, value] of savedProxy) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
