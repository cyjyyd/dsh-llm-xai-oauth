/**
 * R2: real registered account routes, mock provider, synthetic credentials.
 *
 * Every case drives `GET/POST /api/llm-xai-oauth/account` as registered by
 * `apply`, so request counts and public state come from the shipped route and
 * AccountSession, not from a helper.
 */
import './isolate.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { startAccountHost, json } from './support/account-route.mjs'
import { AccountSession } from '../lib/account.js'

const USABLE = {
  access_token: 'synthetic-access',
  refresh_token: null,
  expires_at: Date.now() + 3_600_000,
}

function usable() {
  return { ...USABLE, expires_at: Date.now() + 3_600_000 }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('R2 routes: a passive GET verifies the saved grant and returns credit without login', async () => {
  const host = await startAccountHost({ token: usable() })
  try {
    const first = await host.get()
    assert.equal(first.status, 200)
    assert.equal(first.body.phase, 'signed-in')
    assert.equal(first.body.remainingPercent, 99)
    assert.equal(first.body.reauthorizationRequired, undefined)
    assert.equal(host.counts.billing, 1, 'one authenticated read proves the grant')
    const cached = await host.get()
    assert.equal(cached.body.phase, 'signed-in')
    assert.equal(host.counts.billing, 1, 'a cached read must not hit the provider again')
  } finally {
    await host.close()
  }
})

test('R2 routes: two concurrent passive GETs join one provider read', async () => {
  const waiters = []
  const release = () => { while (waiters.length > 0) waiters.shift()() }
  let billingCalls = 0
  const host = await startAccountHost({
    token: usable(),
    billing: async (_request, response) => {
      billingCalls += 1
      await new Promise(resolve => waiters.push(resolve))
      json(response, 200, { config: { creditUsagePercent: 1 } })
    },
  })
  try {
    // The startup verification may still be parked; it is not the subject.
    for (let attempt = 0; attempt < 100 && waiters.length === 0; attempt += 1) await delay(10)
    release()
    await delay(30)
    billingCalls = 0
    const pending = [host.get(), host.get()]
    for (let attempt = 0; attempt < 100 && billingCalls === 0; attempt += 1) await delay(10)
    assert.equal(billingCalls, 1, `two polls started ${billingCalls} provider reads`)
    release()
    const [a, b] = await Promise.all(pending)
    assert.equal(billingCalls, 1, 'the joined poll started a second provider read')
    assert.equal(a.body.phase, 'signed-in')
    assert.equal(b.body.phase, 'signed-in')
    assert.equal(a.body.remainingPercent, 99)
    assert.equal(b.body.remainingPercent, 99)
  } finally {
    release()
    await host.close()
  }
})

test('R2 routes: a 401 is a refused check, not a login and not an auto-loop', async () => {
  const host = await startAccountHost({
    token: usable(),
    billing: (_request, response) => json(response, 401, { error: 'invalid_token' }),
  })
  try {
    const first = await host.get()
    assert.equal(first.body.phase, 'unverified')
    assert.equal(first.body.remainingPercent, undefined)
    assert.equal(first.body.reauthorizationRequired, undefined)
    assert.equal(host.counts.billing, 1)
    for (let index = 0; index < 3; index += 1) {
      const again = await host.get()
      assert.equal(again.body.phase, 'unverified')
      assert.equal(again.body.remainingPercent, undefined)
    }
    assert.equal(host.counts.billing, 1, 'a refused generation was re-probed automatically')
    const manual = await host.get('?refresh=1&retry=1')
    assert.equal(manual.body.phase, 'unverified')
    assert.equal(host.counts.billing, 2, 'the explicit retry must probe exactly once more')
  } finally {
    await host.close()
  }
})

test('R2 routes: a billing 500 is unverified with a bounded retry, not a login', async () => {
  const host = await startAccountHost({
    token: usable(),
    billing: (_request, response) => json(response, 500, { error: 'upstream' }),
  })
  try {
    const first = await host.get()
    assert.equal(first.body.phase, 'unverified')
    assert.equal(first.body.usageUnavailable, true)
    assert.equal(first.body.reauthorizationRequired, undefined)
    assert.equal(first.body.remainingPercent, undefined)
    assert.equal(host.counts.billing, 1)
    await host.get()
    await host.get()
    assert.equal(host.counts.billing, 1, 'a failing generation must back off, not loop')
  } finally {
    await host.close()
  }
})

test('R2 routes: Retry-After from a 429 is surfaced for the client backoff', async () => {
  const host = await startAccountHost({
    token: usable(),
    billing: (_request, response) => json(response, 429, { error: 'rate_limited' }, { 'retry-after': '2' }),
  })
  try {
    const first = await host.get()
    assert.equal(first.body.phase, 'unverified')
    assert.equal(first.body.retryAfterMs, 2000)
    assert.equal(host.counts.billing, 1)
    await host.get()
    assert.equal(host.counts.billing, 1)
  } finally {
    await host.close()
  }
})

test('R2 routes: an accepted credential with an unknown quota payload stays signed in', async () => {
  const host = await startAccountHost({
    token: usable(),
    billing: (_request, response) => json(response, 200, { unexpected: true }),
  })
  try {
    const first = await host.get()
    assert.equal(first.body.phase, 'signed-in')
    assert.equal(first.body.usageUnavailable, true)
    assert.equal(first.body.reauthorizationRequired, undefined)
    assert.equal(first.body.remainingPercent, undefined)
    assert.equal(host.counts.billing, 1)
  } finally {
    await host.close()
  }
})

test('R2 routes: no credential is the only passive login state', async () => {
  const host = await startAccountHost({ token: null })
  try {
    const first = await host.get()
    assert.equal(first.body.phase, 'signed-out')
    assert.equal(first.body.reauthorizationRequired, undefined)
    assert.equal(host.counts.billing, 0)
  } finally {
    await host.close()
  }
})

test('R2 routes: a permanent refresh rejection retires and a newly installed generation recovers', async () => {
  let tokenCalls = 0
  const host = await startAccountHost({
    token: {
      access_token: 'A-access',
      refresh_token: 'A-refresh',
      expires_at: Date.now() + 3_600_000,
      client_id: 'synthetic-client',
    },
    billing: (request, response) => String(request.headers.authorization) === 'Bearer B-access'
      ? json(response, 200, { config: { creditUsagePercent: 1 } })
      : json(response, 401, { error: 'invalid_token' }),
    auth: (_request, body, response) => {
      if (!body.includes('grant_type=refresh_token')) return json(response, 400, { error: 'unexpected' })
      tokenCalls += 1
      // Bootstrap refresh succeeds; the later account refresh is rejected.
      if (tokenCalls === 1) return json(response, 200, { access_token: 'A-access', refresh_token: 'A-refresh', expires_in: 3600 })
      return json(response, 400, { error: 'invalid_grant' })
    },
  })
  try {
    const retired = await host.get()
    assert.equal(retired.body.phase, 'signed-out')
    assert.equal(retired.body.reauthorizationRequired, true)
    // A stale refusal must not be re-probed by passive polls.
    const again = await host.get()
    assert.equal(again.body.reauthorizationRequired, true)
    // A different generation outside this session clears the old latch.
    const authFile = join(host.home, '.grok-bridge', 'auth.json')
    await mkdir(dirname(authFile), { recursive: true })
    await writeFile(authFile, JSON.stringify({
      access_token: 'B-access',
      refresh_token: 'B-refresh',
      expires_at: Date.now() + 3_600_000,
    }))
    const recovered = await host.get()
    assert.equal(recovered.body.phase, 'signed-in', JSON.stringify(recovered.body))
    assert.equal(recovered.body.reauthorizationRequired, undefined)
    assert.equal(recovered.body.remainingPercent, 99)
  } finally {
    await host.close()
  }
})

test('R2 routes: after a grant the passive GET reports reading-credit, then the credit', async () => {
  const waiters = []
  const release = () => { while (waiters.length > 0) waiters.shift()() }
  const host = await startAccountHost({
    token: null,
    billing: async (_request, response) => {
      await new Promise(resolve => waiters.push(resolve))
      json(response, 200, { config: { creditUsagePercent: 1 } })
    },
    auth: (_request, body, response) => decodeURIComponent(body).includes('grant_type=urn:ietf:params:oauth:grant-type:device_code')
      ? json(response, 200, { access_token: 'G-access', refresh_token: 'G-refresh', expires_in: 3600 })
      : json(response, 400, { error: 'unexpected' }),
  })
  try {
    const started = await host.post('/login', {})
    assert.equal(started.body.phase, 'waiting')
    await delay(1400)
    // The grant completed and its credit read is in flight.
    const pending = await host.get()
    assert.equal(pending.body.phase, 'reading-credit', JSON.stringify(pending.body))
    assert.equal(pending.body.usageUnavailable, undefined)
    assert.equal(pending.body.reauthorizationRequired, undefined)
    release()
    await delay(100)
    const settled = await host.get()
    assert.equal(settled.body.phase, 'signed-in', JSON.stringify(settled.body))
    assert.equal(settled.body.remainingPercent, 99)
  } finally {
    release()
    await host.close()
  }
})

function refreshDue() {
  return {
    access_token: 'due-access',
    refresh_token: 'due-refresh',
    expires_at: Date.now() - 1000,
  }
}

test('R2.1 routes: a refresh 429 cooldown blocks passive polls and a manual retry', async () => {
  let tokenCalls = 0
  const host = await startAccountHost({
    token: refreshDue(),
    auth: (_request, body, response) => {
      if (!body.includes('grant_type=refresh_token')) return json(response, 400, { error: 'unexpected' })
      tokenCalls += 1
      if (tokenCalls === 1) return json(response, 200, { access_token: 'due-access', refresh_token: 'due-refresh', expires_in: 1 })
      return json(response, 429, { error: 'rate_limited' }, { 'retry-after': '30' })
    },
  })
  try {
    const first = await host.get()
    assert.equal(first.body.phase, 'unverified', JSON.stringify(first.body))
    assert.equal(first.body.retryAfterMs, 30000)
    assert.equal(host.startup.token >= 1, true, `startup verification made ${host.startup.token} token calls`)
    const afterStartup = host.counts.token
    assert.equal(afterStartup, 1, `the account refresh made ${afterStartup} token calls`)
    await host.get()
    await host.get()
    const manual = await host.get('?refresh=1&retry=1')
    assert.equal(manual.body.phase, 'unverified')
    assert.equal(host.counts.token, afterStartup, 'a cooldown poll refreshed again')
    assert.equal(host.counts.device, 0)
  } finally {
    await host.close()
  }
})

test('R2.1 routes: a parked credit read for A does not answer or commit B', async () => {
  const waiters = []
  const release = () => { while (waiters.length > 0) waiters.shift()() }
  let billingCalls = 0
  const host = await startAccountHost({
    token: usable(),
    billing: async (request, response) => {
      billingCalls += 1
      const token = String(request.headers.authorization ?? '')
      if (token === 'Bearer synthetic-access') {
        await new Promise(resolve => waiters.push(resolve))
        return json(response, 200, { config: { creditUsagePercent: 10 } })
      }
      return json(response, 200, { config: { creditUsagePercent: 1 } })
    },
  })
  try {
    for (let attempt = 0; attempt < 100 && waiters.length === 0; attempt += 1) await delay(10)
    release()
    await delay(50)
    billingCalls = 0
    const parked = host.get()
    for (let attempt = 0; attempt < 100 && billingCalls === 0; attempt += 1) await delay(10)
    assert.equal(billingCalls, 1)
    const authFile = join(host.home, '.grok-bridge', 'auth.json')
    await writeFile(authFile, JSON.stringify({
      access_token: 'B-access', refresh_token: null, expires_at: Date.now() + 3_600_000,
    }))
    const next = await host.get()
    assert.equal(next.body.phase, 'signed-in', JSON.stringify(next.body))
    assert.equal(next.body.remainingPercent, 99)
    release()
    const stale = await parked
    assert.notEqual(stale.body.remainingPercent, 90, 'the parked A read committed over B')
    const after = await host.get()
    assert.equal(after.body.remainingPercent, 99, JSON.stringify(after.body))
  } finally {
    release()
    await host.close()
  }
})

test('R2.2 routes: repeated failures back off and an unknown quota does not reset it', async () => {
  const host = await startAccountHost({
    token: usable(),
    billing: (_request, response) => json(response, 500, { error: 'upstream' }),
  })
  try {
    const delays = []
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const before = host.counts.billing
      const body = (await host.get('?refresh=1&retry=1')).body
      assert.equal(body.phase, 'unverified', JSON.stringify(body))
      assert.equal(host.counts.billing, before + 1, 'the explicit retry did not probe')
      delays.push(body.retryAfterMs)
    }
    assert.deepEqual(delays, [undefined, undefined, undefined, undefined])
    const burst = host.counts.billing
    await host.get()
    await host.get()
    assert.equal(host.counts.billing, burst, 'passive polls ignored the local backoff')
  } finally {
    await host.close()
  }
})

test('R2.2 clock: failures back off 5/10/20s, then recover once the window ends', async () => {
  let now = 1_000_000
  let reads = 0
  const stored = { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: now + 3_600_000, clientId: 'synthetic-client', source: 'grok-bridge' }
  const reader = {
    async loadTokens() { return stored },
    async accessToken() { return stored.accessToken },
    async refreshAfterUnauthorized() { throw new Error('unused') },
    async startDevice() { throw new Error('unused') },
    async pollDevice() { throw new Error('unused') },
    async open() { return false },
    async applyDefault() {},
    async readCredits() {
      reads += 1
      if (reads <= 4) { const error = new Error('upstream'); error.status = 500; throw error }
      return { remainingPercent: 40, usedPercent: 60, plan: null, fetchedAt: now }
    },
  }
  const session = new AccountSession({}, reader, () => ({ baseURL: 'http://127.0.0.1', clientVersion: '0', clientMode: 'test' }), undefined, () => now)
  const probes = []
  for (const step of [0, 5_000, 10_000, 20_000]) {
    now += step
    const before = reads
    await session.status(true, true)
    probes.push(reads - before)
  }
  assert.deepEqual(probes, [1, 1, 1, 1], 'each explicit retry after its window probed once')
  now += 1_000
  await session.status(false, false)
  assert.equal(reads, 4, 'the local delay did not hold the passive poll')
  now += 4_000
  const recovered = await session.status(false, false)
  assert.equal(reads, 5, 'the window end did not recover with exactly one read')
  assert.equal(recovered.phase, 'signed-in')
  assert.equal(recovered.remainingPercent, 40)
  const after = reads
  await session.status(false, false)
  assert.equal(reads, after, 'a fresh snapshot is not re-read immediately')
})

test('R2.2 clock: a provider Retry-After blocks every entry until it elapses', async () => {
  let now = 1_000_000
  let reads = 0
  const stored = { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: now + 3_600_000, clientId: 'synthetic-client', source: 'grok-bridge' }
  const reader = {
    async loadTokens() { return stored },
    async accessToken() { return stored.accessToken },
    async refreshAfterUnauthorized() { throw new Error('unused') },
    async startDevice() { throw new Error('unused') },
    async pollDevice() { throw new Error('unused') },
    async open() { return false },
    async applyDefault() {},
    async readCredits() { throw new Error('unused') },
    async readCreditsDetailed() {
      reads += 1
      if (reads === 1) return { snapshot: null, accepted: false, retryAfterMs: 30_000 }
      return { snapshot: { remainingPercent: 15, usedPercent: 85, plan: null, fetchedAt: now }, accepted: true }
    },
  }
  const session = new AccountSession({}, reader, () => ({ baseURL: 'http://127.0.0.1', clientVersion: '0', clientMode: 'test' }), undefined, () => now)
  await session.status(false, false)
  const first = await session.status(false, false)
  assert.equal(first.phase, 'signed-in', JSON.stringify(first))
  assert.equal(first.usageUnavailable, true)
  assert.equal(first.retryAfterMs, 30_000)
  now += 29_000
  await session.status(false, false)
  await session.status(true, true)
  await session.refreshUsage(true)
  assert.equal(reads, 1, 'the provider cooldown was bypassed before it elapsed')
  now += 1_000
  const recovered = await session.status(false, false)
  assert.equal(reads, 2)
  assert.equal(recovered.phase, 'signed-in')
  assert.equal(recovered.remainingPercent, 15)
})

test('R2.2 routes: an accepted but unknown quota keeps the backoff', async () => {
  const host = await startAccountHost({
    token: usable(),
    billing: (_request, response) => json(response, 200, { config: {} }),
  })
  try {
    const first = await host.get()
    assert.equal(first.body.phase, 'signed-in')
    assert.equal(first.body.usageUnavailable, true)
    const reads = host.counts.billing
    await host.get()
    await host.get()
    assert.equal(host.counts.billing, reads, 'an unknown quota let passive polls straight back in')
    const manual = await host.get('?refresh=1&retry=1')
    assert.equal(manual.body.usageUnavailable, true)
    assert.equal(host.counts.billing, reads + 1, 'the explicit retry must still probe once')
  } finally {
    await host.close()
  }
})

test('R2.2 routes: a parked refresh for A cannot verify or deny B', async () => {
  const waiters = []
  const release = () => { while (waiters.length > 0) waiters.shift()() }
  let tokenCalls = 0
  const host = await startAccountHost({
    token: refreshDue(),
    auth: async (request, body, response) => {
      tokenCalls += 1
      if (tokenCalls === 1) {
        await Promise.race([
          new Promise(resolve => waiters.push(resolve)),
          delay(2000),
        ])
        return json(response, 200, { access_token: 'due-access', refresh_token: 'due-refresh', expires_in: 3600 })
      }
      return json(response, 200, { access_token: 'B-access', refresh_token: 'B-refresh', expires_in: 3600 })
    },
  })
  try {
    for (let attempt = 0; attempt < 100 && waiters.length === 0; attempt += 1) await delay(10)
    const parked = host.get()
    const authFile = join(host.home, '.grok-bridge', 'auth.json')
    await writeFile(authFile, JSON.stringify({
      access_token: 'B-access', refresh_token: 'B-refresh', expires_at: Date.now() + 3_600_000,
    }))
    release()
    const stale = await parked
    const after = await host.get()
    assert.equal(after.body.reauthorizationRequired, undefined, JSON.stringify(stale.body))
    assert.notEqual(after.body.phase, 'signed-out', 'the parked A refresh retired B')
  } finally {
    release()
    await host.close()
  }
})

test('R2.2 clock: a store read error is a failed check and deletes nothing', async () => {
  let now = 1_000_000
  let reads = 0
  const stored = { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expiresAt: now + 3_600_000, clientId: 'synthetic-client', source: 'grok-bridge' }
  let broken = false
  const reader = {
    async loadTokens() {
      reads += 1
      if (broken) throw new Error('EIO')
      return stored
    },
    async accessToken() { return stored.accessToken },
    async refreshAfterUnauthorized() { throw new Error('unused') },
    async startDevice() { throw new Error('unused') },
    async pollDevice() { throw new Error('unused') },
    async open() { return false },
    async applyDefault() {},
    async readCredits() { return { remainingPercent: 40, usedPercent: 60, plan: null, fetchedAt: now } },
  }
  const session = new AccountSession({}, reader, () => ({ baseURL: 'http://127.0.0.1', clientVersion: '0', clientMode: 'test' }), undefined, () => now)
  const ok = await session.status(false, false)
  assert.equal(ok.phase, 'signed-in')
  broken = true
  const failed = await session.status(false, false)
  assert.equal(failed.phase, 'unverified', JSON.stringify(failed))
  assert.equal(failed.usageUnavailable, true, 'a failed store read showed the old credit as fresh')
  assert.notEqual(failed.phase, 'signed-out')
  assert.equal(reads >= 2, true)
})

test('R2 routes: the login POST starts one grant and never auto-logs-in afterwards', async () => {
  const host = await startAccountHost({
    token: null,
    billing: (_request, response) => json(response, 200, { config: { creditUsagePercent: 1 } }),
    auth: (_request, body, response) => {
      if (decodeURIComponent(body).includes('grant_type=urn:ietf:params:oauth:grant-type:device_code')) {
        return json(response, 200, { access_token: 'N-access', refresh_token: 'N-refresh', expires_in: 3600 })
      }
      return json(response, 400, { error: 'unexpected' })
    },
  })
  try {
    const started = await host.post('/login', {})
    assert.equal(started.status, 200)
    assert.equal(started.body.phase, 'waiting')
    assert.equal(started.body.userCode, 'TEST-CODE')
    assert.equal(host.counts.device, 1)
    // The device poll finishes in the background; the passive route then sees
    // the grant and reads credit without another login.
    await delay(1400)
    const afterGrant = await host.get()
    assert.equal(afterGrant.body.phase, 'signed-in', JSON.stringify(afterGrant.body))
    assert.equal(afterGrant.body.remainingPercent, 99)
    assert.equal(host.counts.device, 1, 'a second device grant was minted')
  } finally {
    await host.close()
  }
})
