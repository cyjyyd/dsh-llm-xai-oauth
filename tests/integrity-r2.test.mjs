import './isolate.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { AccountSession } from '../lib/account.js'
import { runRefreshDaemon, main as cliMain } from '../lib/cli.js'
import { searchLocalTokens } from '../lib/discover.js'
import { bootstrapXaiOAuth } from '../lib/bootstrap.js'
import {
  getAccessToken,
  pollDeviceAuth,
  refreshStoredTokens,
  startDeviceAuth,
} from '../lib/oauth.js'

function configFor(home, authBase) {
  return {
    authBase, tokenPath: '/oauth2/token', deviceCodePath: '/oauth2/device/code',
    clientId: 'default-client', scope: 'openid',
    authFile: join(home, 'auth.json'), grokCliAuthFile: join(home, 'external-auth.json'),
    configFile: join(home, 'config.json'),
  }
}

function listen(handler) {
  const server = createServer(handler)
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    resolve({ server, base: `http://127.0.0.1:${address.port}` })
  }))
}

test('F01/F02 status and login do not treat an expired unrefreshable file as reusable', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r2-f01-'))
  const config = configFor(home, 'http://127.0.0.1:9')
  await writeFile(config.authFile, JSON.stringify({
    access_token: 'expired-access', expires_at: Date.now() - 1000, oidc_client_id: 'kept-client',
  }))
  const session = new AccountSession(config, {
    async loadTokens() { return { accessToken: 'expired-access', refreshToken: null, expiresAt: Date.now() - 1000, clientId: 'kept-client', source: 'grok-bridge' } },
    async accessToken() { throw new Error('must verify before use') },
    async refreshAfterUnauthorized() { throw new Error('unused') },
    async startDevice() { throw new Error('unused') },
    async pollDevice() { throw new Error('unused') },
    async open() { return false },
    async applyDefault() { return 'unchanged' },
    async readCredits() { return null },
  }, () => ({ baseURL: 'http://127.0.0.1:9', clientVersion: 'test', clientMode: 'cli' }))
  const status = await session.status(true)
  assert.notEqual(status.phase, 'signed-in')
  assert.equal(status.reauthorizationRequired, true)
  const boot = await bootstrapXaiOAuth(config, undefined, { interactive: false, login: async () => { throw new Error('must not login') } })
  assert.equal(boot.tokens, null)
  const savedHome = process.env.HOME
  const savedUserProfile = process.env.USERPROFILE
  process.env.HOME = home
  process.env.USERPROFILE = home
  await mkdir(join(home, '.grok-bridge'), { recursive: true })
  await writeFile(join(home, '.grok-bridge', 'auth.json'), await readFile(config.authFile))
  const code = await cliMain(['status'])
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  if (savedUserProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = savedUserProfile
  assert.equal(code, 2)
})

test('F03/F07 a second billing refusal does not retire a newer grant', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r2-f03-'))
  const config = configFor(home, 'http://127.0.0.1:9')
  let discarded = 0
  const session = new AccountSession(config, {
    async loadTokens() { return { accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: Date.now() + 3600000, clientId: 'kept-client', source: 'grok-bridge' } },
    async discardRejected() { discarded += 1 },
    async accessToken() { return 'new-access' },
    async refreshAfterUnauthorized() { throw Object.assign(new Error('temporary'), { stage: 'billing', status: 401, permanent: false }) },
    async startDevice() { throw new Error('unused') },
    async pollDevice() { throw new Error('unused') },
    async open() { return false },
    async applyDefault() { return 'unchanged' },
    async readCredits() { throw Object.assign(new Error('HTTP 401 invalid_grant'), { stage: 'billing', status: 401, permanent: false }) },
  }, () => ({ baseURL: 'http://127.0.0.1:9', clientVersion: 'test', clientMode: 'cli' }))
  const status = await session.refreshUsage(true)
  assert.equal(discarded, 0)
  // R4-A: a billing refusal after a failed refresh is not server evidence, so
  // the session must not claim to be signed in; the grant itself is not retired.
  assert.notEqual(status.phase, 'signed-in')
  assert.equal(status.reauthorizationRequired, undefined)
  assert.equal(status.usageUnavailable, true)
})

test('F04 a late credit result cannot commit over a newer credential generation', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r2-f04-'))
  const config = configFor(home, 'http://127.0.0.1:9')
  let generation = 'old-access'
  let release
  const gate = new Promise(resolve => { release = resolve })
  const session = new AccountSession(config, {
    async loadTokens() { return { accessToken: generation, refreshToken: 'refresh', expiresAt: Date.now() + 3600000, clientId: null, source: 'grok-bridge' } },
    async accessToken() { return generation },
    async refreshAfterUnauthorized() { generation = 'new-access'; return generation },
    async startDevice() { throw new Error('unused') },
    async pollDevice() { throw new Error('unused') },
    async open() { return false },
    async applyDefault() { return 'unchanged' },
    async readCredits(base, token) {
      if (token === 'old-access') { await gate; return { remainingPercent: 1, usedPercent: 99, plan: 'Old', fetchedAt: 1 } }
      return { remainingPercent: 80, usedPercent: 20, plan: 'New', fetchedAt: 2 }
    },
  }, () => ({ baseURL: 'http://127.0.0.1:9', clientVersion: 'test', clientMode: 'cli' }))
  const first = session.refreshUsage(true)
  await new Promise(resolve => setTimeout(resolve, 20))
  generation = 'new-access'
  const second = await session.refreshUsage(true)
  release()
  await first
  const status = await session.status(false)
  assert.equal(second.plan, 'New')
  assert.equal(status.plan, 'New')
  assert.equal(status.remainingPercent, 80)
})

test('F05 an unreadable lock is reported, never stolen by age', async () => {
  let refreshes = 0
  const { server, base } = await listen((request, response) => {
    refreshes += 1
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ access_token: `rotated-${refreshes}`, refresh_token: `rotated-refresh-${refreshes}`, expires_in: 3600 }))
  })
  const home = await mkdtemp(join(tmpdir(), 'r2-f05-'))
  const config = configFor(home, base)
  const original = JSON.stringify({
    access_token: 'old-access', refresh_token: 'old-refresh',
    expires_at: Date.now() - 1000, oidc_client_id: 'kept-client',
  })
  await writeFile(config.authFile, original)
  // R4-C: an unreadable lock has unknown ownership. It is reported, not
  // reclaimed after a timeout, and nothing in the store is touched.
  await writeFile(join(home, 'refresh.lock'), 'orphan', { flag: 'wx' })
  await assert.rejects(() => refreshStoredTokens(config), /unreadable/u)
  assert.equal(refreshes, 0)
  assert.equal(await readFile(join(home, 'refresh.lock'), 'utf8'), 'orphan')
  assert.equal(await readFile(config.authFile, 'utf8'), original)
  server.close()
  await rm(home, { recursive: true, force: true })
})
test('F06 discovery skips a rejected canonical candidate and preserves a nondefault client id', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r2-f06-'))
  const config = configFor(home, 'http://127.0.0.1:9')
  await writeFile(config.authFile, JSON.stringify({ access_token: 'rejected-access', refresh_token: 'rejected-refresh', expires_at: Date.now() - 5000, oidc_client_id: 'old-client' }))
  const { createHash } = await import('node:crypto')
  const digest = value => createHash('sha256').update(`dsh-xai-oauth:${value}`).digest('hex').slice(0, 32)
  await writeFile(join(home, 'rejected-tokens.json'), JSON.stringify({ rejected: [digest('rejected-access'), digest('rejected-refresh')] }))
  const laterDir = join(home, '.config', 'xai')
  await mkdir(laterDir, { recursive: true })
  await writeFile(join(laterDir, 'auth.json'), JSON.stringify({ access_token: 'eligible-access', refresh_token: 'eligible-refresh', expires_at: Date.now() + 3600000, oidc_client_id: 'kept-client' }))
  const { tokenWasRejected } = await import('../lib/oauth.js')
  const found = await searchLocalTokens(config, home, candidate => tokenWasRejected(config, candidate))
  assert.equal(found?.accessToken, 'eligible-access')
  assert.equal(found?.clientId, 'kept-client')
  assert.equal(found?.expiresAt > Date.now(), true)
})

test('F08 concurrent deferred login starts once and cancellation prevents persistence', async () => {
  let starts = 0
  let release
  const gate = new Promise(resolve => { release = resolve })
  const home = await mkdtemp(join(tmpdir(), 'r2-f08-'))
  const config = configFor(home, 'http://127.0.0.1:9')
  const session = new AccountSession(config, {
    async loadTokens() { return null },
    async accessToken() { throw new Error('unused') },
    async refreshAfterUnauthorized() { throw new Error('unused') },
    async startDevice() { starts += 1; await gate; return { deviceCode: 'device', userCode: 'CODE', verificationUri: 'http://127.0.0.1/verify', intervalSeconds: 5, expiresInSeconds: 600 } },
    async pollDevice() { return { accessToken: 'late-access', refreshToken: 'late-refresh', expiresAt: Date.now() + 3600000, clientId: 'kept-client', source: 'grok-bridge' } },
    async open() { return false },
    async applyDefault() { return 'unchanged' },
    async readCredits() { return null },
  }, () => ({ baseURL: 'http://127.0.0.1:9', clientVersion: 'test', clientMode: 'cli' }))
  const both = Promise.all([session.beginLogin(false), session.beginLogin(false)])
  await new Promise(resolve => setTimeout(resolve, 20))
  session.cancel()
  release()
  await both
  assert.equal(starts, 1)
  const saved = await readFile(config.authFile, 'utf8').catch(() => '')
  assert.equal(saved.includes('late-access'), false)
})

test('daemon does not call an expired token without a refresh grant valid', async () => {
  const home = await mkdtemp(join(tmpdir(), 'r2-daemon-'))
  const config = configFor(home, 'http://127.0.0.1:9')
  await writeFile(config.authFile, JSON.stringify({ access_token: 'expired-access', expires_at: Date.now() - 1000 }))
  const lines = []
  await runRefreshDaemon({ once: true, config, log: line => lines.push(line) })
  assert.equal(lines.some(line => /idle/u.test(line)), false)
})

void startDeviceAuth
void pollDeviceAuth
void getAccessToken
