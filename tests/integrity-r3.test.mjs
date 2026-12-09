import './isolate.mjs'
/**
 * R3 regressions: real cross-process contention, real mock OAuth responses,
 * and the transaction/verification contracts the R3 review asked for.
 *
 * Every test here drives the shipped code paths (`lib/oauth.js`,
 * `lib/account.js`, `lib/cli.js`, `lib/bootstrap.js`) — no re-implementations of
 * the lock, no fabricated error objects where a real HTTP response is possible.
 * Cross-process tests spawn `tests/fixtures/r3-worker.mjs`, which calls the same
 * public API in a separate OS process.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { AccountSession, CreditUnauthorized, readCreditSnapshot } from '../lib/account.js'
import { bootstrapXaiOAuth } from '../lib/bootstrap.js'
import { main as cliMain } from '../lib/cli.js'
import * as errorsModule from '../lib/errors.js'
import * as indexModule from '../lib/index.js'
import {
  adoptTokens,
  getAccessToken,
  loadStoredTokens,
  pollDeviceAuth,
  refreshAccessTokenAfterUnauthorized,
  refreshStoredTokens,
  rememberRejectedTokens,
  tokenFreshness,
  tokenWasRejected,
} from '../lib/oauth.js'
import { classifyAccountIssue } from '../lib/usage.js'

// The pre-fix candidate does not export these two names. Read them from the
// namespace instead of a named import so a RED run fails on the assertions
// that describe the defect, not on a module link error.
const OAuthOperationError = errorsModule.OAuthOperationError
const isPermanentRefreshRejection = errorsModule.isPermanentRefreshRejection ?? (() => false)
const credentialFailureCode = indexModule.credentialFailureCode ?? (() => 'UNEXPORTED')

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

function lockPathFor(home) {
  return join(home, 'refresh.lock')
}

function rejectedPathFor(home) {
  return join(home, 'rejected-tokens.json')
}

function digest(value) {
  return createHash('sha256').update(`dsh-xai-oauth:${value}`).digest('hex').slice(0, 32)
}

async function readTokens(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitUntil(predicate, timeoutMs = 10_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(20)
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** Mock authorization server. `handler(request, body, response)` gets the raw body. */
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
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` })
    })
  })
}

async function closeServer(server) {
  await new Promise(resolve => server.close(resolve))
}

function json(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers })
  response.end(JSON.stringify(body))
}

/** Run one worker process and collect its JSON lines. */
function runWorker(env) {
  const child = spawn(process.execPath, [WORKER], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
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
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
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
    child,
    exited,
    messages,
    waitFor(predicate, timeoutMs = 15_000) {
      const found = messages.find(predicate)
      if (found !== undefined) return Promise.resolve(found)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`timed out waiting for worker message; got ${JSON.stringify(messages)}; stderr=${stderr}`))
        }, timeoutMs)
        waiters.push({ predicate, resolve: message => { clearTimeout(timer); resolve(message) } })
      })
    },
  }
}

async function leftoverStoreFiles(home) {
  const entries = await readdir(home)
  return entries.filter(name => name.startsWith('refresh.lock'))
}

// ---------------------------------------------------------------------------
// R3-01: one non-reentrant, owner-identified cross-process transaction.
// ---------------------------------------------------------------------------

test('R3-01 a live owner held beyond two seconds is never stolen by a second process', { timeout: 40_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-live-lock-'))
  let refreshRequests = 0
  let releaseHolder
  const holderGate = new Promise(resolve => { releaseHolder = resolve })
  let holderArrived
  const holderSeen = new Promise(resolve => { holderArrived = resolve })
  const { server, base } = await listen(async (request, body, response) => {
    if (!body.includes('grant_type=refresh_token')) return json(response, 400, { error: 'unexpected_grant' })
    refreshRequests += 1
    if (refreshRequests === 1) {
      holderArrived()
      // A live owner that legitimately holds the store for well past the old
      // two-second "orphan" threshold.
      await new Promise(resolve => setTimeout(resolve, 3200))
    }
    json(response, 200, {
      access_token: `rotated-${refreshRequests}`,
      refresh_token: `rotated-refresh-${refreshRequests}`,
      expires_in: 3600,
    })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'old-access', refresh_token: 'old-refresh',
      expires_at: Date.now() - 1000, oidc_client_id: 'kept-client',
    }))
    const first = runWorker({ R3_MODE: 'refresh', R3_FORCE: '1', R3_CONFIG: JSON.stringify(config) })
    await first.waitFor(message => message.phase === 'started')
    await holderSeen
    const startedAt = Date.now()
    const second = runWorker({ R3_MODE: 'refresh', R3_FORCE: '1', R3_CONFIG: JSON.stringify(config) })
    const firstExit = await first.exited
    const secondExit = await second.exited
    const waited = Date.now() - startedAt
    assert.equal(firstExit.code, 0, `first worker failed: ${firstExit.stderr}`)
    assert.equal(secondExit.code, 0, `second worker failed: ${secondExit.stderr}`)
    // The contender never reached the server: after the holder committed, it
    // re-read a newer generation instead of refreshing the old one again.
    assert.equal(refreshRequests, 1)
    assert.equal(firstExit.messages.find(message => message.phase === 'done').accessToken, 'rotated-1')
    assert.equal(secondExit.messages.find(message => message.phase === 'done').accessToken, 'rotated-1')
    // The old implementation unlinked any lock older than two seconds.
    assert.equal(waited >= 2000, true, `contender returned after ${waited} ms; it stole a live lock`)
    assert.equal(existsSync(lockPathFor(home)), false)
    assert.deepEqual(await leftoverStoreFiles(home), [])
  } finally {
    releaseHolder()
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R3-01/R5-01 a dead owner fails closed, manual removal recovers, a live foreign lock is untouched', { timeout: 30_000 }, async () => {
  const dead = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' })
  let requests = 0
  const { server, base } = await listen((request, body, response) => {
    requests += 1
    json(response, 200, { access_token: `rotated-${requests}`, refresh_token: 'rotated-refresh', expires_in: 3600 })
  })
  const home = await mkdtemp(join(tmpdir(), 'r3-dead-lock-'))
  const home2 = await mkdtemp(join(tmpdir(), 'r3-foreign-lock-'))
  try {
    const config = configFor(home, base)
    const original = JSON.stringify({
      access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() - 1000,
    })
    await writeFile(config.authFile, original)
    const deadLock = JSON.stringify({ pid: dead.pid, token: 'dead-token', created: Date.now() })
    await writeFile(lockPathFor(home), deadLock)
    // R5-01: automatic recovery cannot be made atomic on a plain filesystem, so
    // a dead owner fails closed and the file is left exactly as it was.
    await assert.rejects(() => refreshStoredTokens(config, { force: true }), /no longer running/u)
    assert.equal(requests, 0)
    assert.equal(await readFile(config.authFile, 'utf8'), original)
    assert.equal(await readFile(lockPathFor(home), 'utf8'), deadLock)
    // The documented manual recovery is removing that exact file.
    await rm(lockPathFor(home), { force: true })
    const tokens = await refreshStoredTokens(config, { force: true })
    assert.equal(tokens.accessToken, 'rotated-1')
    assert.equal(requests, 1)

    // A parseable lock whose owner is alive is not ours: it must survive even
    // an abandoned wait, and our release must not unlink it.
    const config2 = configFor(home2, base)
    await writeFile(config2.authFile, JSON.stringify({
      access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() - 1000,
    }))
    await writeFile(lockPathFor(home2), JSON.stringify({ pid: process.pid, token: 'foreign-token', created: Date.now() }))
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('stop waiting')), 400)
    try {
      await assert.rejects(
        () => refreshStoredTokens(config2, { force: true, signal: controller.signal }),
        /stop waiting/u,
      )
    } finally {
      clearTimeout(timer)
    }
    assert.equal((await readTokens(lockPathFor(home2))).token, 'foreign-token')
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
    await rm(home2, { recursive: true, force: true })
  }
})
// ---------------------------------------------------------------------------
// R3-02: compare-and-commit / compare-and-retire inside one transaction.
// ---------------------------------------------------------------------------

test('R3-02 a rejected refresh does not retire a newer grant written by another program', { timeout: 30_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-rejected-r1-'))
  let release
  const gate = new Promise(resolve => { release = resolve })
  let arrived
  const refreshSeen = new Promise(resolve => { arrived = resolve })
  const { server, base } = await listen(async (request, body, response) => {
    if (!body.includes('grant_type=refresh_token')) return json(response, 400, { error: 'unexpected_grant' })
    arrived()
    await gate
    json(response, 400, { error: 'invalid_grant' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'r1-access', refresh_token: 'r1-refresh',
      expires_at: Date.now() - 1000, oidc_client_id: 'kept-client',
    }))
    const worker = runWorker({ R3_MODE: 'refresh', R3_FORCE: '1', R3_CONFIG: JSON.stringify(config) })
    await refreshSeen
    // grok-bridge or the Grok CLI may write the store without our lock.
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'r2-access', refresh_token: 'r2-refresh',
      expires_at: Date.now() + 3_600_000, oidc_client_id: 'kept-client',
    }))
    release()
    const exit = await worker.exited
    assert.equal(exit.code, 1, 'the stale refresh must fail, not silently succeed')
    const failure = exit.messages.find(message => message.ok === false)
    assert.equal(failure.stage, 'refresh')
    assert.equal(failure.status, 400)
    assert.equal(failure.permanent, true)
    const stored = await readTokens(config.authFile)
    assert.equal(stored.access_token, 'r2-access')
    assert.equal(existsSync(rejectedPathFor(home)), false)
    assert.equal(existsSync(lockPathFor(home)), false)
  } finally {
    release()
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R3-02 a refresh response cannot resurrect a grant deleted while it was in flight', { timeout: 30_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-resurrect-'))
  let release
  const gate = new Promise(resolve => { release = resolve })
  let arrived
  const refreshSeen = new Promise(resolve => { arrived = resolve })
  const { server, base } = await listen(async (request, body, response) => {
    if (!body.includes('grant_type=refresh_token')) return json(response, 400, { error: 'unexpected_grant' })
    arrived()
    await gate
    json(response, 200, { access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() - 1000,
    }))
    const worker = runWorker({ R3_MODE: 'refresh', R3_FORCE: '1', R3_CONFIG: JSON.stringify(config) })
    await refreshSeen
    await rm(config.authFile, { force: true })
    release()
    const exit = await worker.exited
    assert.equal(exit.code, 1)
    const failure = exit.messages.find(message => message.ok === false)
    assert.match(String(failure.message), /not configured/u)
    assert.equal(existsSync(config.authFile), false)
    assert.equal(existsSync(lockPathFor(home)), false)
  } finally {
    release()
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R3-02 concurrent rejection records from two processes are both kept', { timeout: 30_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-rejections-'))
  const { server, base } = await listen((request, body, response) => json(response, 200, {}))
  try {
    const config = configFor(home, base)
    const first = {
      accessToken: 'concurrent-a', refreshToken: 'concurrent-a-refresh',
      expiresAt: 1, clientId: null, source: 'grok-bridge',
    }
    const second = {
      accessToken: 'concurrent-b', refreshToken: 'concurrent-b-refresh',
      expiresAt: 1, clientId: null, source: 'grok-bridge',
    }
    const a = runWorker({ R3_MODE: 'remember', R3_CONFIG: JSON.stringify(config), R3_TOKENS: JSON.stringify(first) })
    const b = runWorker({ R3_MODE: 'remember', R3_CONFIG: JSON.stringify(config), R3_TOKENS: JSON.stringify(second) })
    const [exitA, exitB] = await Promise.all([a.exited, b.exited])
    assert.equal(exitA.code, 0, exitA.stderr)
    assert.equal(exitB.code, 0, exitB.stderr)
    assert.equal(await tokenWasRejected(config, first), true)
    assert.equal(await tokenWasRejected(config, second), true)
    const record = await readTokens(rejectedPathFor(home))
    assert.equal(record.rejected.includes(digest('concurrent-a')), true)
    assert.equal(record.rejected.includes(digest('concurrent-b')), true)
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R3-02 adoption never overwrites a generation that changed since discovery', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-adopt-generation-'))
  try {
    const config = configFor(home, 'http://127.0.0.1:9')
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'A1', refresh_token: 'shared-refresh', expires_at: Date.now() + 3_600_000, oidc_client_id: 'c1',
    }))
    const discovered = {
      accessToken: 'A2', refreshToken: 'shared-refresh',
      expiresAt: Date.now() + 7_200_000, clientId: 'c1', source: 'discovered',
    }
    const adopted = await adoptTokens(config, discovered)
    assert.equal(adopted.accessToken, 'A1')
    assert.equal((await readTokens(config.authFile)).access_token, 'A1')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('R3-02 a login that waited for the store commits after the in-flight refresh', { timeout: 30_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-refresh-login-'))
  let release
  const gate = new Promise(resolve => { release = resolve })
  let arrived
  const refreshSeen = new Promise(resolve => { arrived = resolve })
  let deviceRequests = 0
  const { server, base } = await listen(async (request, body, response) => {
    if (body.includes('grant_type=refresh_token')) {
      arrived()
      await gate
      return json(response, 200, { access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 })
    }
    if (body.includes('device_code=')) {
      deviceRequests += 1
      return json(response, 200, { access_token: 'device-access', refresh_token: 'device-refresh', expires_in: 3600 })
    }
    json(response, 400, { error: 'unexpected_grant' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() - 1000,
    }))
    const refreshWorker = runWorker({ R3_MODE: 'refresh', R3_FORCE: '1', R3_CONFIG: JSON.stringify(config) })
    await refreshSeen
    const loginWorker = runWorker({
      R3_MODE: 'login',
      R3_CONFIG: JSON.stringify(config),
      R3_DEVICE: JSON.stringify({
        deviceCode: 'device', userCode: 'CODE', verificationUri: 'http://127.0.0.1',
        intervalSeconds: 0, expiresInSeconds: 10,
      }),
    })
    await waitUntil(() => deviceRequests === 1, 10_000, 'the device grant request')
    await delay(250)
    // The login has its tokens but is blocked on the store: nothing may be
    // persisted behind the refresh's back.
    assert.equal((await readTokens(config.authFile)).access_token, 'old-access')
    assert.equal(existsSync(lockPathFor(home)), true)
    release()
    const [refreshExit, loginExit] = await Promise.all([refreshWorker.exited, loginWorker.exited])
    assert.equal(refreshExit.code, 0, refreshExit.stderr)
    assert.equal(loginExit.code, 0, loginExit.stderr)
    const stored = await readTokens(config.authFile)
    assert.equal(stored.access_token, 'device-access')
    assert.equal(existsSync(lockPathFor(home)), false)
  } finally {
    release()
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// R3-03: typed, strict retirement; real mock OAuth responses.
// ---------------------------------------------------------------------------

async function refreshFailureAgainst(status, body, headers = {}) {
  const home = await mkdtemp(join(tmpdir(), `r3-status-${status}-`))
  let requests = 0
  const { server, base } = await listen((request, _body, response) => {
    requests += 1
    json(response, status, body, headers)
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'kept-access', refresh_token: 'kept-refresh',
      expires_at: Date.now() - 1000, oidc_client_id: 'kept-client',
    }))
    let error
    try {
      await refreshStoredTokens(config, { force: true })
    } catch (caught) {
      error = caught
    }
    return {
      error,
      requests,
      stored: await readTokens(config.authFile),
      rejected: existsSync(rejectedPathFor(home)),
      lock: existsSync(lockPathFor(home)),
    }
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
}

test('R3-03 a real HTTP 503 invalid_grant refresh never deletes credentials', async () => {
  const result = await refreshFailureAgainst(503, { error: 'invalid_grant' })
  assert.equal(result.requests, 1)
  assert.equal(result.error instanceof OAuthOperationError, true)
  assert.equal(result.error.status, 503)
  assert.equal(result.error.permanent, false)
  assert.equal(result.error.providerCode, 'invalid_grant')
  assert.equal(isPermanentRefreshRejection(result.error), false)
  assert.equal(classifyAccountIssue(result.error), 'temporary-unavailable')
  assert.equal(credentialFailureCode(result.error), 'SERVER')
  assert.equal(result.stored.refresh_token, 'kept-refresh')
  assert.equal(result.rejected, false)
  assert.equal(result.lock, false)
})

test('R3-03 a real HTTP 500 invalid_grant refresh is temporary', async () => {
  const result = await refreshFailureAgainst(500, { error: 'invalid_grant' })
  assert.equal(result.error.permanent, false)
  assert.equal(classifyAccountIssue(result.error), 'temporary-unavailable')
  assert.equal(credentialFailureCode(result.error), 'SERVER')
  assert.equal(result.stored.refresh_token, 'kept-refresh')
  assert.equal(result.rejected, false)
})

test('R3-03 a real HTTP 429 refresh keeps Retry-After and maps to RATE_LIMIT', async () => {
  const result = await refreshFailureAgainst(429, { error: 'invalid_grant' }, { 'retry-after': '7' })
  assert.equal(result.error.status, 429)
  assert.equal(result.error.permanent, false)
  assert.equal(result.error.providerRetryAfterMs, 7000)
  assert.equal(isPermanentRefreshRejection(result.error), false)
  assert.equal(credentialFailureCode(result.error), 'RATE_LIMIT')
  assert.equal(result.stored.refresh_token, 'kept-refresh')
  assert.equal(result.rejected, false)
})

test('R3-03 a real HTTP 400 invalid_grant retires exactly that generation once', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-terminal-400-'))
  let requests = 0
  const { server, base } = await listen((request, _body, response) => {
    requests += 1
    json(response, 400, { error: 'invalid_grant' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'dead-access', refresh_token: 'dead-refresh',
      expires_at: Date.now() - 1000, oidc_client_id: 'dead-client',
    }))
    let error
    try {
      await refreshStoredTokens(config, { force: true })
    } catch (caught) {
      error = caught
    }
    assert.equal(error instanceof OAuthOperationError, true)
    assert.equal(error.permanent, true)
    assert.equal(isPermanentRefreshRejection(error), true)
    assert.equal(classifyAccountIssue(error), 'refresh-rejected')
    assert.equal(credentialFailureCode(error), 'AUTH')
    assert.equal(existsSync(config.authFile), false)
    assert.equal(existsSync(rejectedPathFor(home)), true)
    const record = await readTokens(rejectedPathFor(home))
    assert.equal(record.rejected.includes(digest('dead-access')), true)
    assert.equal(record.rejected.includes(digest('dead-refresh')), true)
    // A second refresh finds no grant and must not hit the endpoint again.
    await assert.rejects(() => refreshStoredTokens(config, { force: true }), /not configured/u)
    assert.equal(requests, 1)
    assert.equal(existsSync(lockPathFor(home)), false)
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R3-03 a resource 400 invalid_grant triggers one refresh and never retires', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-resource-400-'))
  let tokenRequests = 0
  let billingRequests = 0
  let releaseBilling
  const billingGate = new Promise(resolve => { releaseBilling = resolve })
  const { server, base } = await listen(async (request, body, response) => {
    if (request.url.startsWith('/billing')) {
      billingRequests += 1
      await billingGate
      return json(response, 400, { error: 'invalid_grant' })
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
      access_token: 'live-access', refresh_token: 'live-refresh',
      expires_at: Date.now() + 3_600_000, oidc_client_id: 'kept-client',
    }))
    releaseBilling()
    const reader = {
      loadTokens: () => loadStoredTokens(config),
      accessToken: () => getAccessToken(config),
      refreshAfterUnauthorized: () => refreshAccessTokenAfterUnauthorized(config),
      async startDevice() { throw new Error('unused') },
      async pollDevice() { throw new Error('unused') },
      async open() { return false },
      async applyDefault() { return 'unchanged' },
      readCredits: (url, token, version, mode) => readCreditSnapshot(url, token, version, mode),
    }
    const session = new AccountSession(
      config,
      reader,
      () => ({ baseURL: base, clientVersion: '1.0.98', clientMode: 'cli' }),
      undefined,
    )
    const status = await session.refreshUsage(true)
    assert.equal(billingRequests, 1)
    assert.equal(tokenRequests, 1)
    // R4-A: a resource denial after a failed refresh is not server evidence.
    assert.notEqual(status.phase, 'signed-in')
    assert.equal(status.usageUnavailable, true)
    assert.equal(status.issue, 'temporary-unavailable')
    assert.equal((await readTokens(config.authFile)).refresh_token, 'live-refresh')
    assert.equal(existsSync(rejectedPathFor(home)), false)
  } finally {
    releaseBilling()
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// R3-04: freshness is not verification.
// ---------------------------------------------------------------------------

test('R3-04 an unknown expiry with a refresh token performs one bounded refresh', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-unknown-expiry-'))
  let requests = 0
  const { server, base } = await listen((request, body, response) => {
    if (!body.includes('grant_type=refresh_token')) return json(response, 400, { error: 'unexpected' })
    requests += 1
    json(response, 200, { access_token: 'verified-access', refresh_token: 'verified-refresh', expires_in: 3600 })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'unknown-access', refresh_token: 'unknown-refresh', oidc_client_id: 'kept-client',
    }))
    const tokens = await loadStoredTokens(config)
    assert.equal(tokenFreshness(tokens), 'refresh-due')
    const access = await getAccessToken(config)
    assert.equal(access, 'verified-access')
    assert.equal(requests, 1)
    assert.equal((await readTokens(config.authFile)).access_token, 'verified-access')
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R3-04 an unknown expiry without a refresh token is not usable', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-unverified-'))
  try {
    const config = configFor(home, 'http://127.0.0.1:9')
    await writeFile(config.authFile, JSON.stringify({ access_token: 'lonely-access' }))
    const tokens = await loadStoredTokens(config)
    assert.equal(tokenFreshness(tokens), 'unverified')
    await assert.rejects(() => getAccessToken(config), /no refresh token/u)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('R3-04 login exits 2 when the saved grant needs a new authorization', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-cli-login-'))
  const savedHome = process.env.HOME
  const savedProfile = process.env.USERPROFILE
  try {
    await mkdir(join(home, '.grok-bridge'), { recursive: true })
    await writeFile(join(home, '.grok-bridge', 'auth.json'), JSON.stringify({
      access_token: 'expired-access', expires_at: Date.now() - 1000,
    }))
    process.env.HOME = home
    process.env.USERPROFILE = home
    const code = await cliMain(['login'])
    assert.equal(code, 2)
  } finally {
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    if (savedProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedProfile
    await rm(home, { recursive: true, force: true })
  }
})

test('R3-04 bootstrap does not reuse or write defaults when verification fails', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-bootstrap-unverified-'))
  const { server, base } = await listen((request, _body, response) => json(response, 503, { error: 'server_error' }))
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() - 1000,
    }))
    let applied = 0
    const result = await bootstrapXaiOAuth(config, undefined, {
      interactive: false,
      applyDefault: async () => { applied += 1; return 'unchanged' },
    })
    assert.notEqual(result.tokens, null)
    assert.equal(result.loggedIn, false)
    assert.equal(result.dsh, 'skipped')
    assert.equal(result.verified, false)
    assert.equal(applied, 0)
    assert.match(String(result.reason), /verif/u)
    assert.equal((await readTokens(config.authFile)).refresh_token, 'old-refresh')
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// R3-05: cache, generation, and reauthorization state.
// ---------------------------------------------------------------------------

function scriptedReader(overrides) {
  return {
    async loadTokens() { return null },
    async accessToken() { throw new Error('unused') },
    async refreshAfterUnauthorized() { throw new Error('unused') },
    async startDevice() { throw new Error('unused') },
    async pollDevice() { throw new Error('unused') },
    async open() { return false },
    async applyDefault() { return 'unchanged' },
    async readCredits() { return null },
    ...overrides,
  }
}

const TEST_CONNECTION = () => ({ baseURL: 'http://127.0.0.1:9', clientVersion: 'test', clientMode: 'cli' })

test('R3-05 presence needs server evidence for a refresh-due grant', async () => {
  const expired = { accessToken: 'expired', refreshToken: 'refresh', expiresAt: Date.now() - 1000, clientId: null, source: 'grok-bridge' }
  const temporary = Object.assign(new Error('HTTP 503'), { stage: 'refresh', status: 503, permanent: false })
  const unverified = new AccountSession(
    configFor('/tmp', 'http://127.0.0.1:9'),
    scriptedReader({
      async loadTokens() { return expired },
      async accessToken() { throw temporary },
    }),
    TEST_CONNECTION,
    undefined,
  )
  const first = await unverified.status()
  assert.notEqual(first.phase, 'signed-in')
  assert.equal(first.phase, 'unverified')

  const verified = new AccountSession(
    configFor('/tmp', 'http://127.0.0.1:9'),
    scriptedReader({
      async loadTokens() { return expired },
      async accessToken() { return 'refreshed-access' },
    }),
    TEST_CONNECTION,
    undefined,
  )
  const second = await verified.status()
  // Server evidence is established; the credit read is still pending, so the
  // truthful public state is "signed in, reading credit" rather than a login.
  assert.equal(second.phase, 'reading-credit')
  assert.equal(second.remainingPercent, undefined)
})

test('R3-05 a retirement survives a later missing-token poll', async () => {
  const expired = { accessToken: 'expired', refreshToken: null, expiresAt: Date.now() - 1000, clientId: null, source: 'grok-bridge' }
  let present = true
  const session = new AccountSession(
    configFor('/tmp', 'http://127.0.0.1:9'),
    scriptedReader({ async loadTokens() { return present ? expired : null } }),
    TEST_CONNECTION,
    undefined,
  )
  const first = await session.status()
  assert.equal(first.reauthorizationRequired, true)
  present = false
  const second = await session.status()
  assert.equal(second.reauthorizationRequired, true)
  assert.equal(second.phase, 'signed-out')
})

test('R3-05 the credit cache is keyed by credential generation, not by age alone', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-cache-generation-'))
  try {
    const config = configFor(home, 'http://127.0.0.1:9')
    let token = 'A'
    let reads = 0
    const tokens = () => ({ accessToken: token, refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000, clientId: null, source: 'grok-bridge' })
    const session = new AccountSession(
      config,
      scriptedReader({
        async loadTokens() { return tokens() },
        async accessToken() { return token },
        async readCredits() {
          reads += 1
          return { remainingPercent: token === 'A' ? 70 : 40, usedPercent: token === 'A' ? 30 : 60, plan: token, fetchedAt: Date.now() }
        },
      }),
      TEST_CONNECTION,
      undefined,
    )
    const first = await session.refreshUsage(true)
    assert.equal(first.remainingPercent, 70)
    assert.equal(reads, 1)
    await session.refreshUsage(false)
    assert.equal(reads, 1, 'a fresh snapshot for the same generation must be reused')
    token = 'B'
    const second = await session.refreshUsage(false)
    assert.equal(reads, 2, 'a new generation must be read, not served from the old cache')
    assert.equal(second.remainingPercent, 40)
    assert.equal(second.usageFetchedAt !== undefined, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('R3-05 a failed read keeps the last good snapshot and its timestamp', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-stale-'))
  try {
    const config = configFor(home, 'http://127.0.0.1:9')
    let fail = false
    let fetchedAt = 0
    const session = new AccountSession(
      config,
      scriptedReader({
        async loadTokens() { return { accessToken: 'A', refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000, clientId: null, source: 'grok-bridge' } },
        async accessToken() { return 'A' },
        async readCredits() {
          if (fail) throw Object.assign(new Error('HTTP 500'), { status: 500 })
          fetchedAt = Date.now()
          return { remainingPercent: 55, usedPercent: 45, plan: 'SuperGrok', fetchedAt }
        },
      }),
      TEST_CONNECTION,
      undefined,
    )
    const good = await session.refreshUsage(true)
    assert.equal(good.remainingPercent, 55)
    const goodTimestamp = good.usageFetchedAt
    fail = true
    const failed = await session.refreshUsage(true)
    assert.equal(failed.usageUnavailable, true)
    assert.equal(failed.remainingPercent, 55)
    assert.equal(failed.usageFetchedAt, goodTimestamp, 'the last successful read time must not advance on failure')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// R3-06: the real loader, not just the search helper.
// ---------------------------------------------------------------------------

test('R3-06 a rejected external canonical does not mask a valid later candidate', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-loader-'))
  try {
    const config = configFor(home, 'http://127.0.0.1:9')
    const rejected = {
      access_token: 'rejected-access', refresh_token: 'rejected-refresh',
      expires_at: Date.now() - 5000, oidc_client_id: 'old-client',
    }
    await writeFile(config.grokCliAuthFile, JSON.stringify(rejected))
    await writeFile(rejectedPathFor(home), JSON.stringify({
      rejected: [digest('rejected-access'), digest('rejected-refresh')],
    }))
    const laterDir = join(home, '.config', 'xai')
    await mkdir(laterDir, { recursive: true })
    await writeFile(join(laterDir, 'auth.json'), JSON.stringify({
      access_token: 'eligible-access', refresh_token: 'eligible-refresh',
      expires_at: Date.now() + 3_600_000, oidc_client_id: 'kept-client',
    }))
    const tokens = await loadStoredTokens(config, home)
    assert.equal(tokens.accessToken, 'eligible-access')
    assert.equal(tokens.clientId, 'kept-client')
    assert.equal(tokens.expiresAt > Date.now(), true)
    const persisted = await readTokens(config.authFile)
    assert.equal(persisted.access_token, 'eligible-access')
    assert.equal(persisted.oidc_client_id, 'kept-client')
    assert.equal(persisted.expires_at > Date.now(), true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// R3-07: commit-time cancellation.
// ---------------------------------------------------------------------------

test('R3-07 cancelling while the save waits for the store persists nothing', { timeout: 30_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-cancel-commit-'))
  let release
  const gate = new Promise(resolve => { release = resolve })
  let arrived
  const refreshSeen = new Promise(resolve => { arrived = resolve })
  let deviceRequests = 0
  const { server, base } = await listen(async (request, body, response) => {
    if (body.includes('grant_type=refresh_token')) {
      arrived()
      await gate
      return json(response, 200, { access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 })
    }
    if (body.includes('device_code=')) {
      deviceRequests += 1
      return json(response, 200, { access_token: 'device-access', refresh_token: 'device-refresh', expires_in: 3600 })
    }
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() - 1000,
    }))
    const holder = runWorker({ R3_MODE: 'refresh', R3_FORCE: '1', R3_CONFIG: JSON.stringify(config) })
    await refreshSeen
    const controller = new AbortController()
    const device = {
      deviceCode: 'device', userCode: 'CODE', verificationUri: 'http://127.0.0.1',
      intervalSeconds: 0, expiresInSeconds: 10,
    }
    const pending = pollDeviceAuth(config, device, controller.signal)
    await waitUntil(() => deviceRequests === 1, 10_000, 'the device grant request')
    await delay(150)
    controller.abort(new Error('Login cancelled'))
    await assert.rejects(() => pending, /Login cancelled/u)
    assert.equal((await readTokens(config.authFile)).access_token, 'old-access')
    release()
    const holderExit = await holder.exited
    assert.equal(holderExit.code, 0, holderExit.stderr)
    assert.equal((await readTokens(config.authFile)).access_token, 'rotated-access')
    // A later login that is not cancelled still commits.
    const committed = await pollDeviceAuth(config, device)
    assert.equal(committed.accessToken, 'device-access')
    assert.equal((await readTokens(config.authFile)).access_token, 'device-access')
    assert.equal(existsSync(lockPathFor(home)), false)
  } finally {
    release()
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})
// ---------------------------------------------------------------------------
// Additional ordering, isolation, and null-safety coverage the review named.
// ---------------------------------------------------------------------------

test('R3-05 an older failed read cannot overwrite a newer successful generation', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r3-old-failure-'))
  try {
    const config = configFor(home, 'http://127.0.0.1:9')
    let releaseOlder
    const olderGate = new Promise(resolve => { releaseOlder = resolve })
    let generation = 'A'
    const session = new AccountSession(
      config,
      scriptedReader({
        async loadTokens() {
          return { accessToken: generation, refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000, clientId: null, source: 'grok-bridge' }
        },
        async accessToken() { return generation },
        async readCredits(_base, token) {
          if (token === 'A') {
            await olderGate
            throw Object.assign(new Error('HTTP 500'), { status: 500 })
          }
          return { remainingPercent: 80, usedPercent: 20, plan: 'New', fetchedAt: 2 }
        },
      }),
      TEST_CONNECTION,
      undefined,
    )
    const older = session.refreshUsage(true)
    await delay(20)
    generation = 'B'
    const newer = await session.refreshUsage(true)
    assert.equal(newer.remainingPercent, 80)
    releaseOlder()
    await older
    const status = await session.status(false)
    assert.equal(status.remainingPercent, 80)
    assert.equal(status.usageUnavailable, undefined)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('R3-01 distinct token stores do not block each other', async () => {
  const homeA = await mkdtemp(join(tmpdir(), 'r3-store-a-'))
  const homeB = await mkdtemp(join(tmpdir(), 'r3-store-b-'))
  let requests = 0
  const { server, base } = await listen((request, _body, response) => {
    requests += 1
    json(response, 200, { access_token: `rotated-${requests}`, refresh_token: 'rotated-refresh', expires_in: 3600 })
  })
  try {
    const configA = configFor(homeA, base)
    const configB = configFor(homeB, base)
    for (const config of [configA, configB]) {
      await writeFile(config.authFile, JSON.stringify({
        access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() - 1000,
      }))
    }
    // Store A is held by a live owner for the whole test.
    await writeFile(lockPathFor(homeA), JSON.stringify({ pid: process.pid, token: 'held-a', created: Date.now() }))
    const started = Date.now()
    const tokensB = await refreshStoredTokens(configB, { force: true })
    const elapsed = Date.now() - started
    assert.equal(tokensB.accessToken, 'rotated-1')
    assert.equal(elapsed < 5000, true, `a different store waited ${elapsed} ms`)
    assert.equal((await readTokens(lockPathFor(homeA))).token, 'held-a')
  } finally {
    await closeServer(server)
    await rm(homeA, { recursive: true, force: true })
    await rm(homeB, { recursive: true, force: true })
  }
})

test('R3-03 null and unknown errors are safe', () => {
  for (const value of [null, undefined, 0, 'invalid_grant', new Error('fetch failed')]) {
    assert.equal(isPermanentRefreshRejection(value), false)
    assert.equal(classifyAccountIssue(value), 'temporary-unavailable')
  }
})
