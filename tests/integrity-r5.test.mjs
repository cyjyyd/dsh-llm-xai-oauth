import './isolate.mjs'
/**
 * R5 narrow regressions.
 *
 * R5-01: a live lock is never detached, and a dead owner fails closed with the
 *        documented manual recovery; a barrier-controlled holder plus two
 *        contenders and a third caller prove the lock is never lost.
 * R5-02: the production plugin callback forwards the refused generation, and a
 *        superseded access-only grant is reused instead of refused.
 * R5-03: an explicit refusal invalidates verified state without deleting the
 *        credential, permanent retirement is published even when the store is
 *        gone, and an access-only bootstrap verifies through an authenticated
 *        read instead of a refresh it cannot perform.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { AccountSession, readCreditSnapshot } from '../lib/account.js'
import { bootstrapXaiOAuth } from '../lib/bootstrap.js'
import { apply } from '../lib/index.js'
import {
  getAccessToken,
  loadStoredTokens,
  refreshAccessTokenAfterUnauthorized,
  refreshStoredTokens,
  rememberRejectedTokens,
} from '../lib/oauth.js'

const WORKER = fileURLToPath(new URL('./fixtures/r3-worker.mjs', import.meta.url))

function configFor(home, authBase) {
  return {
    authBase,
    tokenPath: '/oauth2/token',
    deviceCodePath: '/oauth2/device/code',
    clientId: 'default-client',
    scope: 'openid',
    authFile: join(home, 'auth.json'),
    grokCliAuthFile: join(home, 'external-auth.json'),
    configFile: join(home, 'config.json'),
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function readTokens(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}

async function readText(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

function listen(handler) {
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString()
      Promise.resolve(handler(request, body, response)).catch(error => {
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
  await new Promise(resolve => server.close(resolve))
}

function json(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

function liveSession(config, base) {
  return new AccountSession(config, {
    loadTokens: () => loadStoredTokens(config),
    accessToken: () => getAccessToken(config),
    refreshAfterUnauthorized: (oauthConfig, rejected) => refreshAccessTokenAfterUnauthorized(oauthConfig, rejected),
    async startDevice() { throw new Error('unused') },
    async pollDevice() { throw new Error('unused') },
    async open() { return false },
    async applyDefault() { return 'unchanged' },
    readCredits: (url, token, version, mode) => readCreditSnapshot(url, token, version, mode),
  }, () => ({ baseURL: base, clientVersion: '1.0.98', clientMode: 'cli' }), undefined)
}

function runWorker(env) {
  const child = spawn(process.execPath, [WORKER], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  const messages = []
  let buffer = ''
  let stderr = ''
  let waiters = []
  child.stdout.on('data', chunk => {
    buffer += String(chunk)
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim() === '') continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      messages.push(message)
      for (const waiter of waiters.slice()) {
        if (waiter.predicate(message)) {
          waiters = waiters.filter(candidate => candidate !== waiter)
          waiter.resolve(message)
        }
      }
    }
  })
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', code => resolve({ code, messages, stderr }))
  })
  return {
    exited,
    messages,
    waitFor(predicate, timeoutMs = 15_000) {
      const found = messages.find(predicate)
      if (found !== undefined) return Promise.resolve(found)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`worker timeout; got ${JSON.stringify(messages)}; stderr=${stderr}`)), timeoutMs)
        waiters.push({ predicate, resolve: message => { clearTimeout(timer); resolve(message) } })
      })
    },
  }
}

async function withEnv(overrides, run) {
  const saved = new Map()
  for (const [name, value] of Object.entries(overrides)) {
    saved.set(name, process.env[name])
    process.env[name] = value
  }
  try {
    return await run()
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

// ---------------------------------------------------------------------------
// R5-01: no detachment of a live lock; dead owners fail closed.
// ---------------------------------------------------------------------------

test('R5-01 a live holder is never detached while two contenders and a third caller wait', { timeout: 40_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r5-live-holder-'))
  let release
  const gate = new Promise(resolve => { release = resolve })
  let arrived
  const holderSeen = new Promise(resolve => { arrived = resolve })
  let tokenRequests = 0
  const { server, base } = await listen(async (request, body, response) => {
    if (!body.includes('grant_type=refresh_token')) return json(response, 400, { error: 'unexpected' })
    tokenRequests += 1
    const current = tokenRequests
    if (current === 1) {
      arrived()
      await gate
    }
    json(response, 200, { access_token: `rotated-${current}`, refresh_token: `rotated-refresh-${current}`, expires_in: 3600 })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() - 1000,
    }))
    const holder = runWorker({ R3_MODE: 'refresh', R3_FORCE: '1', R3_CONFIG: JSON.stringify(config) })
    await holder.waitFor(message => message.phase === 'started')
    await holderSeen
    // From here until the holder's response is released, the lock must exist
    // and keep the same owner. Sampling catches any detach-and-recover window.
    const firstLine = await readText(join(home, 'refresh.lock'))
    assert.notEqual(firstLine, null, 'the holder has no lock file')
    const opponentA = runWorker({ R3_MODE: 'refresh', R3_FORCE: '1', R3_CONFIG: JSON.stringify(config) })
    const opponentB = runWorker({ R3_MODE: 'refresh', R3_FORCE: '1', R3_CONFIG: JSON.stringify(config) })
    const third = runWorker({ R3_MODE: 'refresh', R3_FORCE: '1', R3_CONFIG: JSON.stringify(config) })
    for (let sample = 0; sample < 25; sample += 1) {
      await delay(20)
      assert.equal(await readText(join(home, 'refresh.lock')), firstLine, `lock changed at sample ${sample}`)
    }
    assert.equal(opponentA.messages.some(message => message.phase === 'done'), false)
    assert.equal(opponentB.messages.some(message => message.phase === 'done'), false)
    assert.equal(third.messages.some(message => message.phase === 'done'), false)
    release()
    const [a, b, c] = await Promise.all([opponentA.exited, opponentB.exited, third.exited])
    assert.equal(a.code, 0, a.stderr)
    assert.equal(b.code, 0, b.stderr)
    assert.equal(c.code, 0, c.stderr)
    assert.equal(tokenRequests, 1, 'a waiting caller must reuse the rotated generation')
    assert.equal(await readText(join(home, 'refresh.lock')), null)
  } finally {
    release()
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R5-01 a dead owner fails closed and never detaches a lock', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r5-dead-closed-'))
  const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await new Promise(resolve => dead.once('exit', resolve))
  const { server, base } = await listen((request, body, response) => {
    json(response, 200, { access_token: 'rotated', refresh_token: 'rotated-refresh', expires_in: 3600 })
  })
  try {
    const config = configFor(home, base)
    const original = JSON.stringify({
      access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() - 1000,
    })
    await writeFile(config.authFile, original)
    const deadLock = JSON.stringify({ pid: dead.pid, token: 'dead-token', created: Date.now() })
    await writeFile(join(home, 'refresh.lock'), deadLock)
    const error = await refreshStoredTokens(config, { force: true }).then(() => null, caught => caught)
    assert.notEqual(error, null)
    assert.match(String(error.message), /no longer running/u)
    assert.match(String(error.message), /Remove that file/u)
    assert.equal(await readText(join(home, 'refresh.lock')), deadLock)
    assert.equal(await readText(config.authFile), original)
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// R5-02: rejected generation reaches the production adapter callback.
// ---------------------------------------------------------------------------

test('R5-02 a superseded access-only grant is reused instead of failing on its missing refresh', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r5-access-only-'))
  let tokenRequests = 0
  const { server, base } = await listen((request, body, response) => {
    tokenRequests += 1
    json(response, 200, { access_token: 'should-not-be-used', refresh_token: 'x', expires_in: 3600 })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'B-access', expires_at: Date.now() + 3_600_000,
    }))
    const tokens = await refreshStoredTokens(config, { force: true, rejectedAccessToken: 'A-access' })
    assert.equal(tokens.accessToken, 'B-access')
    assert.equal(tokenRequests, 0)
    // An expired access-only store is still a real failure, not a superseded success.
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'B-access', expires_at: Date.now() - 1000,
    }))
    await assert.rejects(
      () => refreshStoredTokens(config, { force: true, rejectedAccessToken: 'A-access' }),
      /no refresh_token/u,
    )
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R5-02 the registered adapter reuses a rotated generation after a late 401', { timeout: 30_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r5-adapter-'))
  let tokenRequests = 0
  let providerRequests = 0
  const { server: authServer, base: authBase } = await listen((request, body, response) => {
    if (!body.includes('grant_type=refresh_token')) return json(response, 400, { error: 'unexpected' })
    tokenRequests += 1
    json(response, 200, { access_token: 'A-access', refresh_token: 'A-refresh', expires_in: 3600 })
  })
  const { server: provider, base: providerBase } = await listen((request, _body, response) => {
    if (request.url.includes('/models')) return json(response, 200, { data: [] })
    if (!request.url.includes('/chat/completions')) return json(response, 404, {})
    providerRequests += 1
    const authorization = String(request.headers.authorization ?? '')
    if (authorization === 'Bearer A-access') {
      // Another process rotates the store while this 401 is being delivered.
      return (async () => {
        await writeFile(join(home, '.grok-bridge', 'auth.json'), JSON.stringify({
          access_token: 'B-access', refresh_token: 'B-refresh', expires_at: Date.now() + 3_600_000,
        }))
        json(response, 401, { error: 'invalid_token' })
      })()
    }
    if (authorization === 'Bearer B-access') {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(': keepalive\n\n')
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello' } }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
      response.write('data: [DONE]\n\n')
      response.end()
      return
    }
    json(response, 401, { error: 'invalid_token' })
  })
  const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']
  const savedProxy = new Map(proxyKeys.map(key => [key, process.env[key]]))
  try {
    for (const key of proxyKeys) delete process.env[key]
    const canonical = join(home, '.grok-bridge', 'auth.json')
    await mkdir(join(home, '.grok-bridge'), { recursive: true })
    await writeFile(canonical, JSON.stringify({
      access_token: 'A-access', refresh_token: 'A-refresh', expires_at: Date.now() + 3_600_000,
    }))
    const registered = {}
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      llm: {
        registerAdapter: (_providers, adapter) => {
          registered.adapter = adapter
          return { replace() {} }
        },
      },
      get: () => undefined,
      emit: () => {},
      on: () => {},
      effect: run => { run(); return () => {} },
      inject: () => {},
    }
    await withEnv({
      HOME: home,
      USERPROFILE: home,
      DSH_HOME: join(home, '.dsh'),
      GROK_OAUTH_BASE: authBase,
    }, async () => {
      await apply(ctx, {
        baseURL: `${providerBase}/v1`,
        clientVersion: '1.0.98',
        clientMode: 'cli',
        streamIdleTimeoutMs: 5000,
      })
      const adapter = registered.adapter
      assert.notEqual(adapter, undefined)
      const chunks = []
      for await (const chunk of adapter.stream({
        provider: 'xai',
        model: 'grok-4.7',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) chunks.push(chunk)
      assert.equal(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'hello'), true)
      assert.equal(chunks.at(-1)?.type, 'finish')
    })
    // One refresh for bootstrap verification, and none for the late 401: the
    // registered callback reused the generation already in the store.
    assert.equal(tokenRequests, 1)
    assert.equal(providerRequests, 2)
    assert.equal((await readTokens(join(home, '.grok-bridge', 'auth.json'))).access_token, 'B-access')
  } finally {
    for (const [key, value] of savedProxy) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await closeServer(authServer)
    await closeServer(provider)
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// R5-03: refusal invalidates verified state; retirement is published.
// ---------------------------------------------------------------------------

async function verifiedSession(config, base) {
  const session = liveSession(config, base)
  const first = await session.status(false)
  assert.equal(first.phase, 'signed-in')
  return session
}

test('R5-03 a verified account refused later is not signed in, and is not re-probed every poll', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r5-late-denial-'))
  let mode = 'ok'
  let billingRequests = 0
  let tokenRequests = 0
  const { server, base } = await listen((request, body, response) => {
    if (request.url.startsWith('/billing')) {
      billingRequests += 1
      if (mode === 'ok') return json(response, 200, { config: { creditUsagePercent: 20 } })
      return json(response, 401, { error: 'invalid_token' })
    }
    if (request.url.startsWith('/user')) return json(response, 200, {})
    if (body.includes('grant_type=refresh_token')) {
      tokenRequests += 1
      return json(response, 503, { error: 'server_error' })
    }
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'verified-access', refresh_token: 'verified-refresh',
      expires_at: Date.now() + 3_600_000,
    }))
    const session = await verifiedSession(config, base)
    mode = 'deny'
    const denied = await session.refreshUsage(true)
    assert.notEqual(denied.phase, 'signed-in')
    assert.equal(denied.usageUnavailable, true)
    assert.equal((await readTokens(config.authFile)).refresh_token, 'verified-refresh')
    assert.equal(existsSync(join(home, 'rejected-tokens.json')), false)
    assert.equal(tokenRequests >= 1, true)
    const before = { billing: billingRequests, token: tokenRequests }
    const next = await session.status(false)
    assert.notEqual(next.phase, 'signed-in')
    assert.equal(billingRequests, before.billing, 'a denied generation must not be re-probed on every poll')
    assert.equal(tokenRequests, before.token)
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R5-03/R5.1 a refusal after rotation keeps the new grant and is not re-probed', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r5-rotate-deny-'))
  let phase = 'ok'
  let billingRequests = 0
  let tokenRequests = 0
  const { server, base } = await listen((request, body, response) => {
    if (request.url.startsWith('/billing')) {
      billingRequests += 1
      const authorization = String(request.headers.authorization ?? '')
      if (phase === 'ok') return json(response, 200, { config: { creditUsagePercent: 20 } })
      if (authorization.includes('fresh-access')) {
        return json(response, 200, { config: { creditUsagePercent: 10 } })
      }
      return json(response, 401, { error: 'invalid_token' })
    }
    if (request.url.startsWith('/user')) return json(response, 200, {})
    if (body.includes('grant_type=refresh_token')) {
      tokenRequests += 1
      return json(response, 200, { access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 })
    }
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() + 3_600_000,
    }))
    const session = await verifiedSession(config, base)
    phase = 'deny'
    const status = await session.refreshUsage(true)
    assert.notEqual(status.phase, 'signed-in')
    const stored = await readTokens(config.authFile)
    assert.equal(stored.access_token, 'rotated-access', 'the rotated grant must be preserved')
    assert.equal(existsSync(join(home, 'rejected-tokens.json')), false)
    const afterDenial = { billing: billingRequests, token: tokenRequests }
    // The denied rotated generation must not be probed again by ordinary polls,
    // including a refresh-requesting poll.
    for (let poll = 0; poll < 2; poll += 1) {
      const repeated = await session.status(false)
      assert.notEqual(repeated.phase, 'signed-in')
    }
    const forcedPoll = await session.status(true)
    assert.notEqual(forcedPoll.phase, 'signed-in')
    assert.equal(billingRequests, afterDenial.billing, 'a denied generation was re-probed')
    assert.equal(tokenRequests, afterDenial.token, 'a denied generation triggered another refresh')
    // A genuinely new generation is still eligible for verification.
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'fresh-access', refresh_token: 'fresh-refresh', expires_at: Date.now() + 3_600_000,
    }))
    const fresh = await session.status(false)
    assert.equal(fresh.phase, 'signed-in')
    assert.equal(fresh.remainingPercent, 90)
    assert.equal(billingRequests, afterDenial.billing + 1)
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})
test('R5-03 a permanent retirement is published immediately and after the store is gone', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r5-retire-publish-'))
  let phase = 'ok'
  const { server, base } = await listen((request, body, response) => {
    if (request.url.startsWith('/billing')) {
      if (phase === 'ok') return json(response, 200, { config: { creditUsagePercent: 20 } })
      return json(response, 401, { error: 'invalid_token' })
    }
    if (request.url.startsWith('/user')) return json(response, 200, {})
    if (body.includes('grant_type=refresh_token')) return json(response, 400, { error: 'invalid_grant' })
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'dead-access', refresh_token: 'dead-refresh',
      expires_at: Date.now() + 3_600_000, oidc_client_id: 'kept-client',
    }))
    const session = await verifiedSession(config, base)
    phase = 'deny'
    const retired = await session.refreshUsage(true)
    assert.equal(retired.phase, 'signed-out')
    assert.equal(retired.reauthorizationRequired, true)
    assert.equal(existsSync(config.authFile), false)
    assert.equal(existsSync(join(home, 'rejected-tokens.json')), true)
    const next = await session.status(false)
    assert.equal(next.reauthorizationRequired, true)
    assert.equal(next.phase, 'signed-out')
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R5-03 a transport-only failure keeps a verified account signed in', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r5-transport-'))
  let phase = 'ok'
  const { server, base } = await listen((request, _body, response) => {
    if (request.url.startsWith('/billing')) {
      if (phase === 'ok') return json(response, 200, { config: { creditUsagePercent: 20 } })
      return json(response, 500, { error: 'server_error' })
    }
    if (request.url.startsWith('/user')) return json(response, 200, {})
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'verified-access', refresh_token: 'verified-refresh',
      expires_at: Date.now() + 3_600_000,
    }))
    const session = await verifiedSession(config, base)
    phase = 'fail'
    const status = await session.refreshUsage(true)
    assert.equal(status.phase, 'signed-in')
    assert.equal(status.usageUnavailable, true)
    assert.equal(status.remainingPercent, 80, 'the last good snapshot stays visible')
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R5-03 an access-only bootstrap verifies through an authenticated read', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r5-bootstrap-access-'))
  let billingRequests = 0
  const { server, base } = await listen((request, _body, response) => {
    if (request.url.startsWith('/billing')) {
      billingRequests += 1
      return json(response, 200, { config: { creditUsagePercent: 20 } })
    }
    if (request.url.startsWith('/user')) return json(response, 200, {})
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, 'http://127.0.0.1:9')
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'access-only', expires_at: Date.now() + 3_600_000,
    }))
    let applied = 0
    const result = await bootstrapXaiOAuth(config, undefined, {
      home,
      interactive: false,
      upstreamBase: base,
      applyDefault: async () => { applied += 1; return 'file' },
    })
    assert.equal(result.verified, true)
    assert.equal(result.tokens?.accessToken, 'access-only')
    assert.equal(result.dsh, 'file')
    assert.equal(applied, 1)
    assert.equal(billingRequests, 1)
    assert.equal((await readTokens(config.authFile)).access_token, 'access-only')
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R5-03 an access-only bootstrap refusal keeps the grant and requires authorization', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r5-bootstrap-refused-'))
  const { server, base } = await listen((request, _body, response) => {
    if (request.url.startsWith('/billing')) return json(response, 401, {})
    if (request.url.startsWith('/user')) return json(response, 200, {})
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, 'http://127.0.0.1:9')
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'access-only', expires_at: Date.now() + 3_600_000,
    }))
    let applied = 0
    const result = await bootstrapXaiOAuth(config, undefined, {
      home,
      interactive: false,
      upstreamBase: base,
      applyDefault: async () => { applied += 1; return 'file' },
    })
    assert.equal(result.verified, false)
    assert.equal(result.needsAuthorization, true)
    assert.equal(result.dsh, 'skipped')
    assert.equal(applied, 0)
    assert.equal((await readTokens(config.authFile)).access_token, 'access-only')
    assert.equal(existsSync(join(home, 'rejected-tokens.json')), false)
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R5.1 a refresh that returns the same access token does not clear the refusal', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r51-same-token-deny-'))
  let mode = 'ok'
  let billingRequests = 0
  let tokenRequests = 0
  const { server, base } = await listen((request, body, response) => {
    if (request.url.startsWith('/billing')) {
      billingRequests += 1
      if (mode === 'ok') return json(response, 200, { config: { creditUsagePercent: 20 } })
      return json(response, 401, { error: 'invalid_token' })
    }
    if (request.url.startsWith('/user')) return json(response, 200, {})
    if (body.includes('grant_type=refresh_token')) {
      tokenRequests += 1
      // The authorization server may keep the access string and rotate only the
      // expiry and refresh token; that is not proof the refusal went away.
      return json(response, 200, { access_token: 'same-access', refresh_token: 'same-refresh-2', expires_in: 3600 })
    }
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'same-access', refresh_token: 'same-refresh', expires_at: Date.now() + 3_600_000,
    }))
    const session = await verifiedSession(config, base)
    mode = 'deny'
    const denied = await session.refreshUsage(true)
    assert.notEqual(denied.phase, 'signed-in')
    assert.equal(denied.usageUnavailable, true)
    assert.equal(tokenRequests, 1)
    // verify, the refused read, then the retried-and-refused read\n    assert.equal(billingRequests, 3, 'the resource must be retried once after the refresh')
    const stored = await readTokens(config.authFile)
    assert.equal(stored.access_token, 'same-access')
    assert.equal(existsSync(join(home, 'rejected-tokens.json')), false)
    const repeated = await session.status(false)
    assert.notEqual(repeated.phase, 'signed-in')
    assert.equal(billingRequests, 3, 'a refused generation must not be re-probed on every poll')
    assert.equal(tokenRequests, 1)
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('UX-P1 a usable credential reports checking until the credit read commits', async () => {
  const usable = { accessToken: 'live', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000, clientId: null, source: 'grok-bridge' }
  let release
  const gate = new Promise(resolve => { release = resolve })
  let reads = 0
  const session = new AccountSession(
    configFor('/tmp', 'http://127.0.0.1:9'),
    {
      async loadTokens() { return usable },
      async accessToken() { return usable.accessToken },
      async refreshAfterUnauthorized() { throw new Error('refresh must not run for a usable token') },
      async startDevice() { throw new Error('device grant must not start') },
      async pollDevice() { throw new Error('unused') },
      async open() { return false },
      async applyDefault() { return 'unchanged' },
      async readCredits() {
        reads += 1
        if (reads === 1) await gate
        return { remainingPercent: 99, usedPercent: 1, plan: null, fetchedAt: Date.now() }
      },
    },
    () => ({ baseURL: 'http://127.0.0.1:9', clientVersion: 'test', clientMode: 'cli' }),
    undefined,
  )
  const pending = session.status(true)
  for (let attempt = 0; attempt < 50 && reads === 0; attempt += 1) await delay(10)
  assert.equal(reads, 1, 'the passive status read must start exactly one credit read')
  const early = await session.preview()
  assert.equal(early.phase, 'checking', `a pending read was published as ${early.phase}`)
  assert.equal(early.reauthorizationRequired, undefined)
  release()
  const settled = await pending
  assert.equal(settled.phase, 'signed-in')
  assert.equal(settled.remainingPercent, 99)
  assert.equal(reads, 1, 'settling the first read must not start another')
})

test('R2-03 a delayed success for a retired generation cannot resurrect it', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r2-stale-retired-'))
  let release
  const gate = new Promise(resolve => { release = resolve })
  let billingEntered = false
  const { server, base } = await listen(async (_request, _body, response) => {
    billingEntered = true
    await gate
    json(response, 200, { config: { creditUsagePercent: 20 } })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'stale-access', refresh_token: 'stale-refresh', expires_at: Date.now() + 3_600_000,
    }))
    const session = liveSession(config, base)
    const pending = session.status(true)
    for (let attempt = 0; attempt < 100 && !billingEntered; attempt += 1) await delay(10)
    assert.equal(billingEntered, true)
    // The store is retired while this read is still in flight.
    await rm(config.authFile)
    await rememberRejectedTokens(config, {
      accessToken: 'stale-access', refreshToken: 'stale-refresh',
      expiresAt: Date.now() + 3_600_000, clientId: null, source: 'grok-bridge',
    })
    release()
    const settled = await pending
    assert.notEqual(settled.phase, 'signed-in', JSON.stringify(settled))
    assert.equal(settled.remainingPercent, undefined, 'a retired generation leaked a credit figure')
    assert.notEqual(settled.reauthorizationRequired, true, 'a stale read invented a local retirement')
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R5.1 a same-token refresh retries the resource and stays verified', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r51-same-token-retry-'))
  let billingRequests = 0
  let tokenRequests = 0
  const { server, base } = await listen((request, body, response) => {
    if (request.url.startsWith('/billing')) {
      billingRequests += 1
      // #1 verifies, #2 is the explicit refusal, #3 is the retry after refresh.
      if (billingRequests === 2) return json(response, 401, { error: 'invalid_token' })
      return json(response, 200, { config: { creditUsagePercent: 20 } })
    }
    if (request.url.startsWith('/user')) return json(response, 200, {})
    if (body.includes('grant_type=refresh_token')) {
      tokenRequests += 1
      return json(response, 200, { access_token: 'same-access', refresh_token: 'same-refresh-2', expires_in: 3600 })
    }
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'same-access', refresh_token: 'same-refresh', expires_at: Date.now() + 3_600_000,
    }))
    const session = await verifiedSession(config, base)
    const status = await session.refreshUsage(true)
    assert.equal(status.phase, 'signed-in')
    assert.equal(status.remainingPercent, 80)
    assert.equal(status.usageUnavailable, undefined)
    assert.equal(tokenRequests, 1, 'exactly one refresh, no retry loop')
    assert.equal(billingRequests, 3, 'the retry must actually read the resource again')
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})
