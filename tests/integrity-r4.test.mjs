import './isolate.mjs'
/**
 * R4 narrow regressions.
 *
 * A: server evidence separate from local freshness (revoked-but-unexpired
 *    credentials, CLI success only with evidence).
 * B: independent same-process transactions queue instead of being called
 *    "nested", and a refused generation is reused when it was already rotated.
 * C: lock recovery never depends on the clock; ambiguous ownership fails
 *    bounded, and concurrent recovery of a dead owner stays single.
 * D: state commits are generation-checked, stale snapshots are not rendered,
 *    and the null/unknown mapper path does not throw.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { AccountSession, CreditUnauthorized, readCreditSnapshot } from '../lib/account.js'
import { main as cliMain } from '../lib/cli.js'
import { credentialFailureCode } from '../lib/index.js'
import {
  getAccessToken,
  loadStoredTokens,
  pollDeviceAuth,
  refreshAccessTokenAfterUnauthorized,
  refreshStoredTokens,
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

const TEST_CONNECTION = () => ({ baseURL: 'http://127.0.0.1:9', clientVersion: 'test', clientMode: 'cli' })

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

/** Session wired to the shipped reader functions. */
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
    waitFor(predicate, timeoutMs = 15_000) {
      const found = messages.find(predicate)
      if (found !== undefined) return Promise.resolve(found)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`worker message timeout; got ${JSON.stringify(messages)}; stderr=${stderr}`)), timeoutMs)
        waiters.push({ predicate, resolve: message => { clearTimeout(timer); resolve(message) } })
      })
    },
  }
}

async function captureCli(argv) {
  const out = []
  const errors = []
  const stdoutWrite = process.stdout.write.bind(process.stdout)
  const stderrWrite = process.stderr.write.bind(process.stderr)
  process.stdout.write = chunk => { out.push(String(chunk)); return true }
  process.stderr.write = chunk => { errors.push(String(chunk)); return true }
  try {
    const code = await cliMain(argv)
    return { code, out: out.join(''), err: errors.join('') }
  } finally {
    process.stdout.write = stdoutWrite
    process.stderr.write = stderrWrite
  }
}

async function withTempHome(run) {
  const home = await mkdtemp(join(tmpdir(), 'r4-cli-'))
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    DSH_HOME: process.env.DSH_HOME,
    GROK_OAUTH_BASE: process.env.GROK_OAUTH_BASE,
  }
  try {
    await mkdir(join(home, '.grok-bridge'), { recursive: true })
    process.env.HOME = home
    process.env.USERPROFILE = home
    process.env.DSH_HOME = join(home, '.dsh')
    return await run(home)
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await rm(home, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// A: server evidence is separate from local freshness.
// ---------------------------------------------------------------------------

test('R4-A an unexpired but revoked credential is not signed in', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r4-revoked-'))
  let tokenRequests = 0
  let billingRequests = 0
  const { server, base } = await listen((request, body, response) => {
    if (request.url.startsWith('/billing')) {
      billingRequests += 1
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
      access_token: 'revoked-access', refresh_token: 'revoked-refresh',
      expires_at: Date.now() + 3_600_000, oidc_client_id: 'kept-client',
    }))
    const session = liveSession(config, base)
    const first = await session.refreshUsage(true)
    assert.notEqual(first.phase, 'signed-in', 'local freshness alone must not claim a session')
    assert.equal(first.usageUnavailable, true)
    assert.equal(first.remainingPercent, undefined)
    assert.equal((await readTokens(config.authFile)).refresh_token, 'revoked-refresh')
    assert.equal(existsSync(join(home, 'rejected-tokens.json')), false)
    assert.equal(tokenRequests, 1)
    // A repeated denial behaves the same and still does not delete the grant.
    const second = await session.refreshUsage(true)
    assert.notEqual(second.phase, 'signed-in')
    assert.equal((await readTokens(config.authFile)).refresh_token, 'revoked-refresh')
    assert.equal(existsSync(join(home, 'rejected-tokens.json')), false)
    assert.equal(tokenRequests, 2)
    assert.equal(billingRequests >= 2, true)
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R4-A a resource denial without a refresh grant is not signed in and deletes nothing', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r4-no-refresh-'))
  let tokenRequests = 0
  const { server, base } = await listen((request, body, response) => {
    if (request.url.startsWith('/billing')) return json(response, 401, {})
    if (request.url.startsWith('/user')) return json(response, 200, {})
    if (body.includes('grant_type=refresh_token')) {
      tokenRequests += 1
      return json(response, 200, {})
    }
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'lonely-access', expires_at: Date.now() + 3_600_000,
    }))
    const session = liveSession(config, base)
    const status = await session.refreshUsage(true)
    assert.notEqual(status.phase, 'signed-in')
    assert.equal(status.usageUnavailable, true)
    assert.equal(tokenRequests, 0)
    assert.equal((await readTokens(config.authFile)).access_token, 'lonely-access')
    assert.equal(existsSync(join(home, 'rejected-tokens.json')), false)
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R4-A a valid credential online verifies once and is reused', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r4-verified-'))
  let billingRequests = 0
  const { server, base } = await listen((request, _body, response) => {
    if (request.url.startsWith('/billing')) {
      billingRequests += 1
      return json(response, 200, { config: { creditUsagePercent: 20 } })
    }
    if (request.url.startsWith('/user')) return json(response, 200, { subscription: { plan: 'SuperGrok' } })
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'good-access', refresh_token: 'good-refresh',
      expires_at: Date.now() + 3_600_000,
    }))
    const session = liveSession(config, base)
    const first = await session.status(false)
    assert.equal(first.phase, 'signed-in')
    assert.equal(first.remainingPercent, 80)
    assert.equal(first.plan, 'SuperGrok')
    assert.equal(billingRequests, 1)
    const second = await session.status(false)
    assert.equal(second.phase, 'signed-in')
    assert.equal(billingRequests, 1, 'an already verified generation must not be re-read on every poll')
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})
test('R4-A CLI login does not exit 0 when the saved token cannot be verified', { timeout: 20_000 }, async () => {
  const { server, base } = await listen((request, body, response) => {
    if (body.includes('grant_type=refresh_token')) return json(response, 503, { error: 'server_error' })
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const result = await withTempHome(async home => {
      process.env.GROK_OAUTH_BASE = base
      await writeFile(join(home, '.grok-bridge', 'auth.json'), JSON.stringify({
        access_token: 'saved-access', refresh_token: 'saved-refresh',
        expires_at: Date.now() + 3_600_000,
      }))
      return await captureCli(['login'])
    })
    assert.notEqual(result.code, 0)
    assert.equal(result.out.includes('Reused'), false)
    assert.match(result.err, /verif/u)
  } finally {
    await closeServer(server)
  }
})

test('R4-A CLI login exits 0 on a verified reuse', { timeout: 20_000 }, async () => {
  const { server, base } = await listen((request, body, response) => {
    if (body.includes('grant_type=refresh_token')) {
      return json(response, 200, { access_token: 'verified-access', refresh_token: 'verified-refresh', expires_in: 3600 })
    }
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const result = await withTempHome(async home => {
      process.env.GROK_OAUTH_BASE = base
      await writeFile(join(home, '.grok-bridge', 'auth.json'), JSON.stringify({
        access_token: 'saved-access', refresh_token: 'saved-refresh',
        expires_at: Date.now() + 3_600_000,
      }))
      return await captureCli(['login'])
    })
    assert.equal(result.code, 0)
    assert.match(result.out, /Reused/u)
  } finally {
    await closeServer(server)
  }
})

test('R4-A CLI login exits 2 when an unknown expiry cannot be verified', { timeout: 20_000 }, async () => {
  const result = await withTempHome(async home => {
    await writeFile(join(home, '.grok-bridge', 'auth.json'), JSON.stringify({ access_token: 'unknown-access' }))
    return await captureCli(['login'])
  })
  assert.equal(result.code, 2)
})

// ---------------------------------------------------------------------------
// B: independent same-process transactions and rejected generations.
// ---------------------------------------------------------------------------

test('R4-B a device save waits for a same-process refresh instead of failing as nested', { timeout: 30_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r4-same-process-'))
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
    const refreshing = refreshStoredTokens(config, { force: true })
    await refreshSeen
    const device = {
      deviceCode: 'device', userCode: 'CODE', verificationUri: 'http://127.0.0.1',
      intervalSeconds: 0, expiresInSeconds: 10,
    }
    const login = pollDeviceAuth(config, device)
    await delay(250)
    // The login holds tokens but must wait (not throw "nested transaction").
    assert.equal(deviceRequests, 1)
    assert.equal((await readTokens(config.authFile)).access_token, 'old-access')
    release()
    const [rotated, granted] = await Promise.all([refreshing, login])
    assert.equal(rotated.accessToken, 'rotated-access')
    assert.equal(granted.accessToken, 'device-access')
    assert.equal((await readTokens(config.authFile)).access_token, 'device-access')
    assert.equal(existsSync(join(home, 'refresh.lock')), false)
  } finally {
    release()
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R4-B a delayed 401 for an old generation reuses the rotated token', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r4-rejected-gen-'))
  let tokenRequests = 0
  const { server, base } = await listen((request, body, response) => {
    if (body.includes('grant_type=refresh_token')) {
      tokenRequests += 1
      return json(response, 200, { access_token: 'should-not-be-used', refresh_token: 'x', expires_in: 3600 })
    }
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, base)
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'B-access', refresh_token: 'B-refresh', expires_at: Date.now() + 3_600_000,
    }))
    // The request that failed was generation A; the store already holds B.
    const token = await refreshAccessTokenAfterUnauthorized(config, 'A-access')
    assert.equal(token, 'B-access')
    assert.equal(tokenRequests, 0)
    // Manual force (no refused generation) still refreshes.
    const forced = await refreshAccessTokenAfterUnauthorized(config)
    assert.equal(forced, 'should-not-be-used')
    assert.equal(tokenRequests, 1)
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

test('R4-B an account read reuses the rotated generation after a delayed 401', { timeout: 20_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r4-account-rotated-'))
  let tokenRequests = 0
  let releaseBilling
  const billingGate = new Promise(resolve => { releaseBilling = resolve })
  let arrived
  const billingSeen = new Promise(resolve => { arrived = resolve })
  const { server, base } = await listen(async (request, body, response) => {
    if (request.url.startsWith('/billing')) {
      const authorization = String(request.headers.authorization ?? '')
      if (authorization.includes('A-access')) {
        arrived()
        await billingGate
        return json(response, 401, {})
      }
      if (authorization.includes('B-access')) return json(response, 200, { config: { creditUsagePercent: 25 } })
      return json(response, 401, {})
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
      access_token: 'A-access', refresh_token: 'A-refresh', expires_at: Date.now() + 3_600_000,
    }))
    const session = liveSession(config, base)
    const pending = session.refreshUsage(true)
    await billingSeen
    // Another process rotates the store while the 401 is still in flight.
    await writeFile(config.authFile, JSON.stringify({
      access_token: 'B-access', refresh_token: 'B-refresh', expires_at: Date.now() + 3_600_000,
    }))
    releaseBilling()
    const status = await pending
    assert.equal(tokenRequests, 0, 'the refused generation was already superseded')
    assert.equal(status.phase, 'signed-in')
    assert.equal(status.remainingPercent, 75)
  } finally {
    releaseBilling()
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// C: lock recovery without age-based ownership guesses.
// ---------------------------------------------------------------------------

test('R4-C/R5-01 a dead owner fails closed for every contender; manual removal then serializes', { timeout: 30_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r4-concurrent-reap-'))
  const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await new Promise(resolve => dead.once('exit', resolve))
  let tokenRequests = 0
  const { server, base } = await listen((request, body, response) => {
    if (!body.includes('grant_type=refresh_token')) return json(response, 400, { error: 'unexpected' })
    tokenRequests += 1
    json(response, 200, { access_token: `rotated-${tokenRequests}`, refresh_token: 'rotated-refresh', expires_in: 3600 })
  })
  try {
    const config = configFor(home, base)
    const original = JSON.stringify({
      access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() - 1000,
    })
    await writeFile(config.authFile, original)
    const deadLock = JSON.stringify({ pid: dead.pid, token: 'dead-token', created: Date.now() })
    await writeFile(join(home, 'refresh.lock'), deadLock)
    const first = runWorker({ R3_MODE: 'refresh', R3_FORCE: '1', R3_CONFIG: JSON.stringify(config) })
    const second = runWorker({ R3_MODE: 'refresh', R3_FORCE: '1', R3_CONFIG: JSON.stringify(config) })
    const [a, b] = await Promise.all([first.exited, second.exited])
    // Both fail closed: no automatic detachment of a lock whose owner is dead.
    assert.equal(a.code, 1)
    assert.equal(b.code, 1)
    assert.equal(tokenRequests, 0)
    assert.equal(await readFile(join(home, 'refresh.lock'), 'utf8'), deadLock)
    assert.equal(await readFile(config.authFile, 'utf8'), original)
    // After the documented manual removal, one refresh wins and the other
    // reuses its generation.
    await rm(join(home, 'refresh.lock'), { force: true })
    // Non-forced: whichever loads first refreshes the expired grant, the other
    // reuses the rotated generation whether it loaded before or after.
    const third = runWorker({ R3_MODE: 'refresh', R3_FORCE: '0', R3_CONFIG: JSON.stringify(config) })
    const fourth = runWorker({ R3_MODE: 'refresh', R3_FORCE: '0', R3_CONFIG: JSON.stringify(config) })
    const [c, d] = await Promise.all([third.exited, fourth.exited])
    assert.equal(c.code, 0, c.stderr)
    assert.equal(d.code, 0, d.stderr)
    assert.equal(tokenRequests, 1)
    const entries = await readdir(home)
    assert.deepEqual(entries.filter(name => name.startsWith('refresh.lock')), [])
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})
// ---------------------------------------------------------------------------
// D: generation-checked state, stale display, and mapper guards.
// ---------------------------------------------------------------------------

test('R4-D the failure mapper accepts null and unknown values', () => {
  for (const value of [null, undefined, 0, '', new Error('fetch failed')]) {
    assert.equal(credentialFailureCode(value), 'SERVER')
  }
})

test('R4-D status(false) after an external switch never exposes the old snapshot', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r4-external-switch-'))
  try {
    const config = configFor(home, 'http://127.0.0.1:9')
    let token = 'A'
    const session = new AccountSession(config, scriptedReader({
      async loadTokens() {
        return { accessToken: token, refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000, clientId: null, source: 'grok-bridge' }
      },
      async accessToken() { return token },
      async readCredits(_base, value) {
        if (value === 'A') return { remainingPercent: 70, usedPercent: 30, plan: 'Old', fetchedAt: 1 }
        throw new CreditUnauthorized()
      },
      async refreshAfterUnauthorized() {
        throw Object.assign(new Error('HTTP 503'), { stage: 'refresh', status: 503, permanent: false })
      },
    }), TEST_CONNECTION, undefined)
    const first = await session.status(false)
    assert.equal(first.phase, 'signed-in')
    assert.equal(first.plan, 'Old')
    token = 'B'
    const second = await session.status(false)
    assert.notEqual(second.phase, 'signed-in')
    assert.equal(second.plan, undefined, 'the old plan must not survive a credential switch')
    assert.equal(second.remainingPercent, undefined, 'the old snapshot must not be exposed as current')
    assert.equal(second.usageUnavailable, true)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('R4-D an old failure after an external switch does not mark the new generation failed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r4-old-failure-'))
  try {
    const config = configFor(home, 'http://127.0.0.1:9')
    let token = 'A'
    let release
    const gate = new Promise(resolve => { release = resolve })
    const session = new AccountSession(config, scriptedReader({
      async loadTokens() {
        return { accessToken: token, refreshToken: 'refresh', expiresAt: Date.now() + 3_600_000, clientId: null, source: 'grok-bridge' }
      },
      async accessToken() { return token },
      async readCredits(_base, value) {
        if (value === 'A') {
          await gate
          throw Object.assign(new Error('HTTP 500'), { status: 500 })
        }
        return { remainingPercent: 80, usedPercent: 20, plan: 'New', fetchedAt: 2 }
      },
    }), TEST_CONNECTION, undefined)
    const older = session.refreshUsage(true)
    await delay(20)
    token = 'B'
    const newer = await session.refreshUsage(true)
    assert.equal(newer.remainingPercent, 80)
    release()
    await older
    const status = await session.status(false)
    assert.equal(status.remainingPercent, 80)
    assert.equal(status.usageUnavailable, undefined)
    assert.equal(status.plan, 'New')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('R4-C an unreadable lock fails bounded and is left untouched', { timeout: 15_000 }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'r4-unreadable-'))
  let tokenRequests = 0
  const { server, base } = await listen((request, body, response) => {
    if (body.includes('grant_type=refresh_token')) {
      tokenRequests += 1
      return json(response, 200, { access_token: 'rotated', refresh_token: 'rotated-refresh', expires_in: 3600 })
    }
    json(response, 400, { error: 'unexpected' })
  })
  try {
    const config = configFor(home, base)
    const original = JSON.stringify({
      access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() - 1000,
    })
    await writeFile(config.authFile, original)
    await writeFile(join(home, 'refresh.lock'), 'orphan')
    const started = Date.now()
    await assert.rejects(() => refreshStoredTokens(config), /unreadable/u)
    assert.equal(Date.now() - started < 5000, true)
    assert.equal(tokenRequests, 0)
    assert.equal(await readFile(join(home, 'refresh.lock'), 'utf8'), 'orphan')
    assert.equal(await readFile(config.authFile, 'utf8'), original)
  } finally {
    await closeServer(server)
    await rm(home, { recursive: true, force: true })
  }
})
