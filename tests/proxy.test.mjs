import './isolate.mjs'
/**
 * Per-plugin outbound proxy (`Config.proxyUrl`).
 *
 * The proxy must apply only to xAI traffic: inference, OAuth refresh/device
 * login, the live model catalog, startup authorization checks, and quota
 * reads. Every network test clears the ambient proxy environment and routes
 * through a local forwarding proxy (HTTP CONNECT tunnels), so a pass proves
 * the configured URL rather than the operator's shell.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect as netConnect } from 'node:net'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config, XaiAdapter, plainConfig, resolveAdapterOptions } from '../lib/index.js'
import { proxyDispatcher, refreshStoredTokens } from '../lib/oauth.js'
import { AccountSession, readCreditsDetailed } from '../lib/account.js'
import { startAccountHost } from './support/account-route.mjs'

const PROXY_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']

function withoutAmbientProxy(fn) {
  return async () => {
    const saved = new Map(PROXY_KEYS.map(key => [key, process.env[key]]))
    for (const key of PROXY_KEYS) delete process.env[key]
    try {
      await fn()
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }
}

async function startServer(handler) {
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      Promise.resolve(handler(request, Buffer.concat(chunks).toString(), response)).catch(error => {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: String(error) }))
      })
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

/** Minimal forwarding HTTP proxy: records CONNECT tunnels and pipes bytes. */
async function startForwardProxy() {
  const tunnels = []
  const sockets = new Set()
  const track = socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  }
  const server = createServer((_request, response) => {
    response.writeHead(502)
    response.end()
  })
  server.on('connect', (request, clientSocket, head) => {
    tunnels.push(request.url)
    track(clientSocket)
    const [host, portText] = request.url.split(':')
    const upstream = netConnect(Number(portText), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    track(upstream)
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    tunnels,
    async close() {
      for (const socket of sockets) socket.destroy()
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

test('proxyUrl is a live config field resolved to a trimmed per-route proxy', () => {
  const configured = plainConfig(new Config({ proxyUrl: '  http://127.0.0.1:7897  ' }))
  assert.equal(configured.proxyUrl, '  http://127.0.0.1:7897  ')
  assert.equal(resolveAdapterOptions(configured).proxy, 'http://127.0.0.1:7897')
  assert.equal(resolveAdapterOptions({ proxyUrl: '   ' }).proxy, undefined)
  assert.equal(resolveAdapterOptions({}).proxy, undefined)
  assert.equal(plainConfig(new Config({})).proxyUrl, undefined)
})

test('proxyDispatcher prefers the configured proxy and honors explicit direct opt-outs', withoutAmbientProxy(async () => {
  process.env.HTTPS_PROXY = 'http://127.0.0.1:9999'
  assert.equal(typeof proxyDispatcher('http://127.0.0.1:7897')?.dispatch, 'function')
  for (const value of ['direct', 'none', 'off', ' DIRECT ', 'Off']) {
    assert.equal(proxyDispatcher(value), undefined)
  }
  assert.equal(typeof proxyDispatcher()?.dispatch, 'function')
  assert.equal(typeof proxyDispatcher('   ')?.dispatch, 'function')
  delete process.env.HTTPS_PROXY
  assert.equal(proxyDispatcher('   '), undefined)
}))

test('xAI inference routes through proxyUrl', withoutAmbientProxy(async () => {
  const proxy = await startForwardProxy()
  const received = []
  const upstream = await startServer((request, _body, response) => {
    received.push({ path: request.url, authorization: request.headers.authorization })
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'proxied' } }] })}\n\n`)
    response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
    response.write('data: [DONE]\n\n')
    response.end()
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${upstream.url}/v1`,
        proxyUrl: proxy.url,
        streamIdleTimeoutMs: 5000,
      }),
      resolveAccessToken: async () => 'proxied-token',
    })
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) chunks.push(chunk)
    assert.equal(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'proxied'), true)
    assert.deepEqual(received, [{ path: '/v1/chat/completions', authorization: 'Bearer proxied-token' }])
    assert.equal(proxy.tunnels.length > 0, true)
    assert.equal(proxy.tunnels.every(tunnel => tunnel === `127.0.0.1:${upstream.port}`), true)
  } finally {
    await upstream.close()
    await proxy.close()
  }
}))

test('proxyUrl direct ignores the ambient proxy environment', withoutAmbientProxy(async () => {
  const proxy = await startForwardProxy()
  process.env.HTTPS_PROXY = proxy.url
  process.env.HTTP_PROXY = proxy.url
  let hits = 0
  const upstream = await startServer((request, _body, response) => {
    if (request.url === '/v1/chat/completions') hits += 1
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'direct' } }] })}\n\n`)
    response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
    response.write('data: [DONE]\n\n')
    response.end()
  })
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `${upstream.url}/v1`,
        proxyUrl: 'direct',
        streamIdleTimeoutMs: 5000,
      }),
      resolveAccessToken: async () => 'token',
    })
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) chunks.push(chunk)
    assert.equal(hits, 1)
    assert.equal(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'direct'), true)
    assert.deepEqual(proxy.tunnels, [])
  } finally {
    await upstream.close()
    await proxy.close()
  }
}))

test('credit reads use the configured proxy', withoutAmbientProxy(async () => {
  const proxy = await startForwardProxy()
  const seen = []
  const upstream = await startServer((request, _body, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    seen.push(`${url.pathname}${url.search}`)
    if (url.pathname === '/v1/billing') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ config: { creditUsagePercent: 25 } }))
      return
    }
    if (url.pathname === '/v1/user') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ subscription: { plan: 'SuperGrok' } }))
      return
    }
    response.writeHead(404)
    response.end()
  })
  try {
    const outcome = await readCreditsDetailed(
      `${upstream.url}/v1`,
      'token',
      '1.0.98',
      'cli',
      undefined,
      proxy.url,
    )
    assert.equal(outcome.accepted, true)
    assert.equal(outcome.snapshot?.remainingPercent, 75)
    assert.equal(outcome.snapshot?.plan, 'SuperGrok')
    assert.deepEqual(seen, ['/v1/billing?format=credits', '/v1/user?include=subscription'])
    assert.equal(proxy.tunnels.length > 0, true)
    assert.equal(proxy.tunnels.every(tunnel => tunnel === `127.0.0.1:${upstream.port}`), true)
  } finally {
    await upstream.close()
    await proxy.close()
  }
}))

test('OAuth token refresh uses the configured proxy', withoutAmbientProxy(async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-proxy-'))
  const configDir = join(home, '.grok-bridge')
  await mkdir(configDir, { recursive: true })
  const authFile = join(configDir, 'auth.json')
  await writeFile(authFile, JSON.stringify({
    access_token: 'stale-access',
    refresh_token: 'refresh-1',
    expires_at: Date.now() - 1000,
  }))
  const proxy = await startForwardProxy()
  const seen = []
  const upstream = await startServer((request, _body, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    seen.push({ method: request.method, path: url.pathname })
    if (request.method === 'POST' && url.pathname === '/oauth2/token') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        access_token: 'fresh-access',
        refresh_token: 'refresh-2',
        expires_in: 3600,
      }))
      return
    }
    response.writeHead(404)
    response.end()
  })
  try {
    const config = {
      authBase: upstream.url,
      tokenPath: '/oauth2/token',
      deviceCodePath: '/oauth2/device/code',
      clientId: 'client',
      scope: 'openid',
      authFile,
      grokCliAuthFile: join(home, '.grok', 'auth.json'),
      configFile: join(configDir, 'config.json'),
      proxy: proxy.url,
    }
    const refreshed = await refreshStoredTokens(config, { force: true })
    assert.equal(refreshed.accessToken, 'fresh-access')
    assert.deepEqual(seen, [{ method: 'POST', path: '/oauth2/token' }])
    assert.equal(proxy.tunnels.length > 0, true)
    assert.equal(proxy.tunnels.every(tunnel => tunnel === `127.0.0.1:${upstream.port}`), true)
  } finally {
    await upstream.close()
    await proxy.close()
  }
}))

test('AccountSession threads the live route proxy into OAuth calls and credit reads', async () => {
  const observed = { load: [], access: [], credits: [], start: undefined, poll: undefined }
  const tokens = {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: Date.now() + 3_600_000,
    clientId: null,
    source: 'grok-bridge',
  }
  const reader = {
    async loadTokens(config) { observed.load.push(config.proxy); return tokens },
    async accessToken(config) { observed.access.push(config.proxy); return tokens.accessToken },
    async refreshAfterUnauthorized(config) { observed.access.push(config.proxy); return tokens.accessToken },
    async startDevice(config) {
      observed.start = config.proxy
      return {
        deviceCode: 'device',
        userCode: 'TEST-CODE',
        verificationUri: 'http://127.0.0.1/authorize',
        intervalSeconds: 1,
        expiresInSeconds: 60,
      }
    },
    async pollDevice(config) { observed.poll = config.proxy; return tokens },
    async open() { return false },
    async applyDefault() { return 'unchanged' },
    async readCreditsDetailed(_baseURL, _token, _version, _mode, _signal, proxy) {
      observed.credits.push(proxy)
      return {
        snapshot: { remainingPercent: 75, usedPercent: 25, plan: 'SuperGrok', fetchedAt: Date.now() },
        accepted: true,
      }
    },
  }
  let proxy = 'http://127.0.0.1:7897'
  const session = new AccountSession(
    {
      authBase: 'https://auth.xai',
      tokenPath: '/token',
      deviceCodePath: '/device',
      clientId: 'client',
      scope: 'openid',
      authFile: 'unused',
      grokCliAuthFile: 'unused',
      configFile: 'unused',
    },
    reader,
    () => ({
      baseURL: 'http://upstream.invalid/v1',
      clientVersion: '1.0.98',
      clientMode: 'cli',
      proxy,
    }),
    undefined,
  )
  try {
    const status = await session.refreshUsage(true)
    assert.equal(status.phase, 'signed-in')
    assert.equal(status.remainingPercent, 75)
    assert.deepEqual(observed.credits, ['http://127.0.0.1:7897'])
    assert.equal(observed.load.length > 0, true)
    assert.equal(observed.load.every(value => value === 'http://127.0.0.1:7897'), true)
    assert.equal(observed.access.length > 0, true)
    assert.equal(observed.access.every(value => value === 'http://127.0.0.1:7897'), true)

    proxy = 'http://127.0.0.1:7898'
    const waiting = await session.beginLogin(false)
    assert.equal(waiting.phase, 'waiting')
    assert.equal(observed.start, 'http://127.0.0.1:7898')
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(observed.poll, 'http://127.0.0.1:7898')
  } finally {
    session.dispose()
  }
})

test('plugin config proxyUrl carries startup verification and account reads', withoutAmbientProxy(async () => {
  const proxy = await startForwardProxy()
  const host = await startAccountHost({
    token: {
      access_token: 'access-only',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      oidc_client_id: 'client',
    },
    billing: (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ config: { creditUsagePercent: 10 } }))
    },
    config: { proxyUrl: proxy.url },
  })
  try {
    const providerHost = `127.0.0.1:${new URL(host.providerBase).port}`
    assert.equal(proxy.tunnels.includes(providerHost), true, 'startup verification must use proxyUrl')
    assert.equal(host.startup.billing >= 1, true)
    const before = proxy.tunnels.length
    const status = await host.get('?refresh=1')
    assert.equal(status.status, 200)
    assert.equal(status.body.phase, 'signed-in')
    assert.equal(status.body.remainingPercent, 90)
    assert.equal(proxy.tunnels.length > before, true, 'account credit read must use proxyUrl')
    assert.equal(proxy.tunnels.every(tunnel => tunnel === providerHost), true)
  } finally {
    await host.close()
    await proxy.close()
  }
}))
