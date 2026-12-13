import './isolate.mjs'
/**
 * R3-05 / R3-07 frontend regressions against the real `client.js`.
 *
 * The module is loaded exactly as the harness loads it (through
 * `window.__ModuleLoader__`) with a tiny React hook runtime, so these tests
 * exercise the shipped component code: its fetch ordering, its response
 * validation, and the dock's action choice. No copy of the component logic is
 * kept here.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { startAccountHost, json } from './support/account-route.mjs'

const CLIENT_SOURCE = fileURLToPath(new URL('../client.js', import.meta.url))

/** Minimal React runtime: createElement, useState, useEffect, useRef. */
function createRuntime() {
  let rendering = null
  const renderQueue = new Set()

  const schedule = instance => {
    if (!instance.alive) return
    renderQueue.add(instance)
    queueMicrotask(() => {
      if (!renderQueue.delete(instance)) return
      if (!instance.alive) return
      render(instance)
    })
  }

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Number.POSITIVE_INFINITY) }
    },
    useState(initial) {
      const instance = rendering
      const index = instance.hookIndex++
      if (!(index in instance.hooks)) {
        instance.hooks[index] = typeof initial === 'function' ? initial() : initial
      }
      return [instance.hooks[index], value => {
        instance.hooks[index] = typeof value === 'function' ? value(instance.hooks[index]) : value
        schedule(instance)
      }]
    },
    useEffect(fn, deps) {
      const instance = rendering
      const index = instance.hookIndex++
      const previous = instance.hooks[index]
      const changed = previous === undefined
        || deps === undefined
        || deps.length !== previous.deps.length
        || deps.some((value, position) => value !== previous.deps[position])
      if (!changed) return
      instance.hooks[index] = { deps: deps ?? null, fn, cleanup: previous?.cleanup }
      instance.effects.push(index)
    },
    useRef(initial) {
      const instance = rendering
      const index = instance.hookIndex++
      if (!(index in instance.hooks)) instance.hooks[index] = { current: initial }
      return instance.hooks[index]
    },
  }

  function render(instance) {
    rendering = instance
    instance.hookIndex = 0
    instance.effects = []
    const previous = instance.hooks
    instance.tree = instance.Component(instance.props)
    rendering = null
    const effects = instance.effects
    for (const index of effects) {
      const entry = instance.hooks[index] ?? previous[index]
      if (typeof entry?.cleanup === 'function') entry.cleanup()
      const cleanup = entry.fn()
      entry.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  return {
    React,
    mount(Component, props) {
      const instance = { Component, props, hooks: [], hookIndex: 0, effects: [], tree: null, alive: true }
      render(instance)
      return {
        get tree() { return instance.tree },
        rerender(nextProps) { instance.props = { ...instance.props, ...nextProps }; render(instance) },
        unmount() {
          instance.alive = false
          for (const entry of instance.hooks) {
            if (typeof entry?.cleanup === 'function') entry.cleanup()
          }
        },
      }
    },
  }
}

function documentStub() {
  return {
    baseURI: 'http://127.0.0.1:31420/',
    addEventListener() {},
    removeEventListener() {},
  }
}


function flattenText(tree) {
  if (tree === null || tree === undefined || tree === false) return ''
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(flattenText).join(' ')
  return [flattenText(tree.children), typeof tree.props?.label === 'string' ? tree.props.label : ''].join(' ')
}

function visit(tree, predicate, found = []) {
  if (tree === null || tree === undefined || typeof tree !== 'object') return found
  if (Array.isArray(tree)) {
    for (const child of tree) visit(child, predicate, found)
    return found
  }
  if (predicate(tree)) found.push(tree)
  for (const child of tree.children ?? []) visit(child, predicate, found)
  return found
}

function findButton(tree, matches) {
  const buttons = visit(tree, node => node.type === 'button')
  return buttons.find(button => matches(flattenText(button)))
}

/**
 * Load client.js with a captured loader and a controllable fetch.
 */
async function loadModule({ timers, fetchImpl }) {
  const source = await readFile(CLIENT_SOURCE, 'utf8')
  const runtime = createRuntime()
  let definition
  const window = {
    __ModuleLoader__: { load: value => { definition = value } },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    open() {},
  }
  const document = documentStub()
  const navigator = { clipboard: { writeText: async () => undefined } }
  globalThis.fetchStub = fetchImpl
  const load = new Function('window', 'document', 'React', 'navigator', 'fetch', source)
  load(window, document, runtime.React, navigator, (...args) => fetchImpl(...args))
  const module = definition.factory(name => {
    if (name === 'react') return runtime.React
    throw new Error(`unexpected require(${name})`)
  })
  const registered = new Map()
  const ctx = {
    effect: run => { run() },
    locale: { register: () => ({ dispose() {} }) },
    slots: {
      inject: (_name, run) => run(),
      register: (meta, component) => {
        registered.set(meta.name, component)
        return { dispose() {} }
      },
    },
    modelDirectories: {
      directoryFor: () => ({
        store: {
          getSnapshot: () => ({ current: { provider: 'xai' } }),
          subscribe: () => () => {},
        },
      }),
    },
  }
  module.apply(ctx)
  return { runtime, registered, ctx }
}

const immediateTimers = () => ({
  setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 5)),
  clearTimeout: id => clearTimeout(id),
})

const frozenTimers = () => ({
  setTimeout: () => 0,
  clearTimeout: () => {},
})

/** Record scheduled delays and fire one by hand. Nothing runs on its own. */
function manualTimers() {
  let next = 1
  const pending = []
  return {
    pending,
    setTimeout(fn, ms) {
      const id = next++
      pending.push({ id, ms, fn })
      return id
    },
    clearTimeout(id) {
      const index = pending.findIndex(entry => entry.id === id)
      if (index >= 0) pending.splice(index, 1)
    },
    fire(id) {
      const index = pending.findIndex(entry => entry.id === id)
      if (index < 0) throw new Error(`timer ${id} is not pending`)
      const [entry] = pending.splice(index, 1)
      entry.fn()
    },
  }
}

async function flush(ms = 0) {
  await new Promise(resolve => setTimeout(resolve, ms))
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
}

/** A controllable fetch: each call returns a promise the test resolves. */
function controlledFetch() {
  const calls = []
  const fetchImpl = (url, init = {}) => new Promise((resolve, reject) => {
    calls.push({ url, method: init.method ?? 'GET', signal: init.signal, resolve, reject })
  })
  return { calls, fetchImpl }
}

test('R3-07 a stale read cannot overwrite a newer login action result', async () => {
  const timers = frozenTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const view = runtime.mount(LoginCard, { t: key => key })
  await flush()
  assert.equal(calls.length, 1)

  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-out' }) })
  await flush()
  const signIn = findButton(view.tree, text => text.includes('sign-in'))
  assert.notEqual(signIn, undefined, `no sign-in button in ${flattenText(view.tree)}`)
  signIn.props.onClick()
  await flush()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].method, 'POST')

  // The action result lands first...
  calls[1].resolve({ ok: true, json: async () => ({ phase: 'waiting', userCode: 'ABCD', verificationUri: 'http://x' }) })
  await flush()
  assert.match(flattenText(view.tree), /ABCD/u)

  // ...then the older GET arrives late and must be ignored.
  calls[1].resolve({ ok: true, json: async () => ({ phase: 'signed-out' }) })
  await flush()
  assert.match(flattenText(view.tree), /ABCD/u, 'a stale read overwrote the login action')
  view.unmount()
})

test('R3-07 three transport misses keep the waiting phase and never claim an authorization error', async () => {
  const timers = immediateTimers()
  let mode = 'waiting'
  let failedReads = 0
  const fetchImpl = () => {
    if (mode === 'waiting') {
      return Promise.resolve({ ok: true, json: async () => ({ phase: 'waiting', userCode: 'WXYZ', verificationUri: 'http://x' }) })
    }
    failedReads += 1
    return Promise.reject(new Error('ECONNRESET'))
  }
  const { runtime, registered } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const view = runtime.mount(LoginCard, { t: key => key })
  await flush(30)
  assert.match(flattenText(view.tree), /WXYZ/u)
  mode = 'fail'
  await flush(300)
  const text = flattenText(view.tree)
  assert.equal(failedReads >= 3, true, `only ${failedReads} failed polls were observed`)
  assert.match(text, /WXYZ/u, 'a transport failure dropped the waiting device grant')
  assert.equal(text.includes('login-failed'), false, `transport failure became an authorization error: ${text}`)
  view.unmount()
})
test('R3-05 the dock shows the sign-in action instead of credits for a retired grant', async () => {
  const timers = frozenTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const QuotaDock = registered.get('conversation.composer.dock')
  const view = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  assert.equal(calls.length, 1)
  // A stale percentage arrives with the retirement: the action must win.
  calls[0].resolve({
    ok: true,
    json: async () => ({ phase: 'signed-out', remainingPercent: 12, reauthorizationRequired: true }),
  })
  await flush()
  const text = flattenText(view.tree)
  assert.match(text, /reauthorize-action/u, `dock hid the reauthorization action: ${text}`)
  assert.equal(text.includes('12'), false)
  const button = findButton(view.tree, value => value.includes('reauthorize-action'))
  assert.notEqual(button, undefined)
  button.props.onClick()
  await flush()
  assert.equal(calls.some(call => call.method === 'POST'), true)
  view.unmount()
})

test('R3-05 the dock prefers authorization over a quota-exhausted percentage', async () => {
  const timers = frozenTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const QuotaDock = registered.get('conversation.composer.dock')
  const view = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({
    ok: true,
    json: async () => ({ phase: 'unverified', remainingPercent: 0, issue: 'quota-exhausted' }),
  })
  await flush()
  const text = flattenText(view.tree)
  // A failed check is recoverable: offer the check retry, never a login, and
  // never a stale quota badge.
  assert.match(text, /retry-check/u, `an unverified grant was not offered a check retry: ${text}`)
  assert.equal(text.includes('quota-exhausted'), false)
  assert.equal(text.includes('dock-sign-in'), false)
  view.unmount()
})

test('the login card renders the device code and never a token', async () => {
  const timers = frozenTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const view = runtime.mount(LoginCard, { t: key => key })
  await flush()
  calls[0].resolve({
    ok: true,
    json: async () => ({
      phase: 'waiting', userCode: 'WXYZ-1234', verificationUri: 'https://auth.x.ai/device',
      accessToken: 'secret-access', refreshToken: 'secret-refresh',
    }),
  })
  await flush()
  const text = flattenText(view.tree)
  assert.match(text, /WXYZ-1234/u)
  assert.equal(text.includes('secret-access'), false)
  assert.equal(text.includes('secret-refresh'), false)
  view.unmount()
})

test('UX-P1 a fresh mount stays checking until the server answers and never offers login first', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const QuotaDock = registered.get('conversation.composer.dock')
  const view = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  const before = flattenText(view.tree)
  assert.equal(calls.length, 1)
  assert.equal(before.includes('dock-sign-in'), false, `login was shown before any server evidence: ${before}`)
  assert.match(before, /checking/u, `the dock had no neutral checking state: ${before}`)
  calls[0].resolve({
    ok: true,
    json: async () => ({ phase: 'signed-in', remainingPercent: 99, usedPercent: 1 }),
  })
  await flush()
  const after = flattenText(view.tree)
  assert.match(after, /remaining/u, `credit did not appear after the first status: ${after}`)
  assert.equal(after.includes('dock-sign-in'), false)
  view.unmount()
})

test('UX-P1 checking polls again within 2s instead of waiting out the 60s credit timer', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const QuotaDock = registered.get('conversation.composer.dock')
  const view = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'checking' }) })
  await flush()
  const scheduled = timers.pending.map(entry => entry.ms)
  assert.equal(scheduled.some(ms => ms > 0 && ms <= 2000), true, `no short poll was scheduled: ${scheduled.join(',')}`)
  assert.equal(scheduled.includes(60000), false, `checking kept the 60s credit timer: ${scheduled.join(',')}`)
  view.unmount()
})

test('UX-P1 an authoritative signed-out status is the only path to the login action', async () => {
  const timers = frozenTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const QuotaDock = registered.get('conversation.composer.dock')
  const view = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-out' }) })
  await flush()
  const text = flattenText(view.tree)
  assert.match(text, /dock-sign-in/u, `an authoritative signed-out state hid login: ${text}`)
  view.unmount()
})

function lastDelay(timers) {
  const entry = timers.pending[timers.pending.length - 1]
  return entry === undefined ? undefined : entry.ms
}

/** Fire the single pending timer and return once the triggered work settles. */
async function tick(timers) {
  const entry = timers.pending[0]
  assert.notEqual(entry, undefined, 'expected one pending poll timer')
  timers.pending.shift()
  entry.fn()
  await flush()
}

test('R2-01 an unverified check offers retry, never a login', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const QuotaDock = registered.get('conversation.composer.dock')
  const dock = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'unverified', issue: 'temporary-unavailable', usageUnavailable: true }) })
  await flush()
  const dockText = flattenText(dock.tree)
  assert.match(dockText, /retry-check/u, `dock hid the check retry: ${dockText}`)
  assert.equal(dockText.includes('dock-sign-in'), false)
  const retry = findButton(dock.tree, text => text.includes('retry-check'))
  assert.notEqual(retry, undefined)
  retry.props.onClick()
  await flush()
  assert.equal(calls.at(-1).url.includes('retry=1'), true, `retry did not request a manual check: ${calls.at(-1).url}`)
  dock.unmount()

  const LoginCard = registered.get('settings.models.footer')
  const card = runtime.mount(LoginCard, { t: key => key })
  await flush()
  calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'unverified' }) })
  await flush()
  const cardText = flattenText(card.tree)
  assert.match(cardText, /verify-failed/u, `card did not explain the failed check: ${cardText}`)
  assert.match(cardText, /sign-in-again/u, 'manual re-sign-in must stay available in settings')
  assert.equal(cardText.includes('sign-in '), false, `card offered an automatic login path: ${cardText}`)
  card.unmount()
})

test('R2-01 reading-credit is a truthful pending state without any action', async () => {
  const timers = frozenTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const QuotaDock = registered.get('conversation.composer.dock')
  const view = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'reading-credit' }) })
  await flush()
  const text = flattenText(view.tree)
  assert.match(text, /reading-credit/u)
  assert.equal(text.includes('dock-sign-in'), false)
  assert.equal(text.includes('percentage'), false)
  view.unmount()
})

test('R2-02 a failed check backs off instead of polling every 2s', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const QuotaDock = registered.get('conversation.composer.dock')
  const view = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'unverified' }) })
  await flush()
  assert.equal(lastDelay(timers) >= 5000, true, `failure retried after ${lastDelay(timers)}ms`)
  await tick(timers)
  calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'unverified', retryAfterMs: 7000 }) })
  await flush()
  assert.equal(lastDelay(timers) >= 7000, true, `provider Retry-After was ignored: ${lastDelay(timers)}`)
  view.unmount()
})

test('R2-02 short polling has a finite budget', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const QuotaDock = registered.get('conversation.composer.dock')
  const view = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  for (let index = 0; index < 20; index += 1) {
    calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'checking' }) })
    await flush()
    const delay = lastDelay(timers)
    assert.notEqual(delay, undefined, `no timer after checking poll ${index}`)
    if (index >= 16) assert.equal(delay, 10000, `short poll budget did not expire: ${delay}`)
    await tick(timers)
  }
  view.unmount()
})

test('R2-02 one timer and one read per tick, even with a late action result', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const view = runtime.mount(LoginCard, { t: key => key })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-out' }) })
  await flush()
  assert.equal(timers.pending.length, 1)
  // Start a poll that will still be in flight when the user acts.
  await tick(timers)
  const staleRead = calls.at(-1)
  const signIn = findButton(view.tree, text => text.includes('sign-in'))
  signIn.props.onClick()
  await flush()
  const pendingPost = calls.at(-1)
  assert.equal(pendingPost.method, 'POST')
  pendingPost.resolve({ ok: true, json: async () => ({ phase: 'waiting', userCode: 'ABCD', verificationUri: 'http://x' }) })
  await flush()
  assert.match(flattenText(view.tree), /ABCD/u)
  // The earlier read is now genuinely older and must not overwrite the action.
  staleRead.resolve({ ok: true, json: async () => ({ phase: 'signed-out' }) })
  await flush()
  assert.match(flattenText(view.tree), /ABCD/u, 'a stale read overwrote the action result')
  assert.equal(timers.pending.length, 1, `duplicate poll chains: ${timers.pending.length}`)
  for (let index = 0; index < 4; index += 1) {
    const before = calls.length
    await tick(timers)
    calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'waiting', userCode: 'ABCD', verificationUri: 'http://x' }) })
    await flush()
    assert.equal(calls.length - before, 1, 'a tick produced more than one read')
    assert.equal(timers.pending.length, 1, 'a tick left a duplicate timer behind')
  }
  view.unmount()
})

test('R2-02 unmount aborts the pending read and leaves no timer', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const view = runtime.mount(LoginCard, { t: key => key })
  await flush()
  const pending = calls[0]
  view.unmount()
  assert.equal(timers.pending.length, 0, 'unmount left a poll scheduled')
  pending.resolve({ ok: true, json: async () => ({ phase: 'signed-in', remainingPercent: 50 }) })
  await flush()
  assert.equal(calls.length, 1, 'a resolved read after unmount started another request')
})

test('R2-01 signed-in but unreadable quota offers a check retry', async () => {
  const timers = frozenTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const QuotaDock = registered.get('conversation.composer.dock')
  const view = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-in', usageUnavailable: true }) })
  await flush()
  const text = flattenText(view.tree)
  assert.match(text, /usage-unavailable/u)
  assert.equal(text.includes('dock-sign-in'), false)
  const button = findButton(view.tree, value => value.includes('usage-unavailable'))
  assert.notEqual(button, undefined, 'no retry action for an unreadable quota')
  button.props.onClick()
  await flush()
  assert.equal(calls.at(-1).url.includes('retry=1'), true)
  view.unmount()
})

test('R2-03 client + registered route: a completed grant becomes credit without reload or second login', async () => {
  const host = await startAccountHost({
    token: null,
    billing: (_request, response) => json(response, 200, { config: { creditUsagePercent: 1 } }),
    auth: (_request, body, response) => decodeURIComponent(body).includes('grant_type=urn:ietf:params:oauth:grant-type:device_code')
      ? json(response, 200, { access_token: 'N-access', refresh_token: 'N-refresh', expires_in: 3600 })
      : json(response, 400, { error: 'unexpected' }),
  })
  const timers = manualTimers()
  const posts = []
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url, 'http://127.0.0.1')
    const route = host.routes.get(parsed.pathname)
    if (route === undefined) throw new Error(`no registered route for ${parsed.pathname}`)
    const method = init.method ?? 'GET'
    if (method === 'POST') posts.push(parsed.pathname)
    const request = new Request(`http://127.0.0.1${parsed.pathname}${parsed.search}`, {
      method,
      headers: init.headers,
      body: init.body,
    })
    return route.fetch(request)
  }
  const deadline = Date.now() + 6000
  const advanceUntil = async check => {
    while (Date.now() < deadline) {
      if (check()) return true
      if (timers.pending.length > 0) await tick(timers)
      await new Promise(resolve => setTimeout(resolve, 120))
    }
    return check()
  }
  try {
    const { runtime, registered } = await loadModule({ timers, fetchImpl })
    const LoginCard = registered.get('settings.models.footer')
    const view = runtime.mount(LoginCard, { t: key => key })
    assert.equal(await advanceUntil(() => flattenText(view.tree).includes('sign-in')), true, flattenText(view.tree))
    const signIn = findButton(view.tree, text => text.includes('sign-in'))
    signIn.props.onClick()
    assert.equal(await advanceUntil(() => flattenText(view.tree).includes('TEST-CODE')), true, flattenText(view.tree))
    assert.equal(posts.length, 1)
    assert.equal(await advanceUntil(() => /reading-credit|remaining/u.test(flattenText(view.tree))), true, flattenText(view.tree))
    assert.equal(await advanceUntil(() => flattenText(view.tree).includes('remaining')), true, flattenText(view.tree))
    assert.equal(posts.length, 1, 'a second login was started automatically')
    assert.equal(host.counts.device, 1, 'a second device grant was minted')
    assert.equal(flattenText(view.tree).includes('verify-failed'), false)
    view.unmount()
  } finally {
    await host.close()
  }
})

test('R2.1 a transport failure while checking is shown and backs off', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const QuotaDock = registered.get('conversation.composer.dock')
  const view = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].reject(new Error('ECONNRESET'))
  await flush()
  const text = flattenText(view.tree)
  assert.match(text, /verify-failed/u, `a transport failure stayed a spinner: ${text}`)
  assert.equal(text.includes('dock-sign-in'), false)
  assert.equal(lastDelay(timers) >= 5000, true, `transport failure retried after ${lastDelay(timers)}ms`)
  await tick(timers)
  calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'signed-in', remainingPercent: 99, usedPercent: 1 }) })
  await flush()
  assert.match(flattenText(view.tree), /remaining/u)
  view.unmount()
})

test('R2.1 a late GET cannot schedule a timer after a newer read started', async () => {
  const timers = manualTimers()
  const calls = []
  let releaseTail
  const tail = new Promise(resolve => { releaseTail = resolve })
  const fetchImpl = () => {
    if (calls.length === 0) {
      calls.push({ settled: true })
      const response = Promise.resolve({ ok: true, json: async () => ({ phase: 'checking' }) })
      const chained = response.then(value => value)
      const original = chained.finally.bind(chained)
      chained.finally = callback => original(() => tail.then(callback))
      return chained
    }
    return new Promise((resolve, reject) => {
      calls.push({ resolve, reject, settled: false })
    })
  }
  const { runtime, registered } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const view = runtime.mount(LoginCard, { t: key => key })
  await flush()
  assert.equal(timers.pending.length, 1, 'the first answer did not schedule the next poll')
  const started = calls.length
  timers.pending.shift().fn()
  await flush()
  assert.equal(calls.length, started + 1, 'the tick did not start the newer read')
  releaseTail()
  await flush()
  assert.equal(timers.pending.length, 0, 'the stale completion scheduled over the newer read')
  calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'signed-out' }) })
  await flush()
  assert.match(flattenText(view.tree), /sign-in/u)
  assert.equal(timers.pending.length, 1)
  view.unmount()
})

test('R4-D the dock does not render a stale percentage when the read failed', async () => {
  const timers = frozenTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const QuotaDock = registered.get('conversation.composer.dock')
  const view = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({
    ok: true,
    json: async () => ({ phase: 'signed-in', remainingPercent: 57, usedPercent: 43, usageUnavailable: true }),
  })
  await flush()
  const text = flattenText(view.tree)
  assert.match(text, /usage-unavailable/u)
  assert.equal(text.includes('57'), false, `a stale percentage was rendered as current: ${text}`)
  view.unmount()
})

// P4 — the Models card and the composer dock consume one shared account
// snapshot from one poll loop. These tests run against the shipped client.js
// and fail on the P3.2 frozen bytes, where each surface owns its own hook,
// timer and state.

test('P4 two mounted surfaces share one poll, one timer and one snapshot', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const QuotaDock = registered.get('conversation.composer.dock')
  const card = runtime.mount(LoginCard, { t: key => key })
  const dock = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  assert.equal(calls.length, 1, `two surfaces started ${calls.length} reads`)
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-in', remainingPercent: 99, usedPercent: 1 }) })
  await flush()
  assert.match(flattenText(card.tree), /signed-in/u)
  assert.match(flattenText(dock.tree), /remaining/u)
  assert.equal(timers.pending.length, 1, `two surfaces left ${timers.pending.length} timers`)
  // One coordinated tick is one read, not one read per surface.
  const before = calls.length
  await tick(timers)
  assert.equal(calls.length - before, 1, `a tick produced ${calls.length - before} reads`)
  assert.equal(timers.pending.length, 0, 'the unresolved shared read already left a timer')
  calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'signed-in', remainingPercent: 99, usedPercent: 1 }) })
  await flush()
  assert.equal(timers.pending.length, 1)
  card.unmount()
  dock.unmount()
})

test('P4 an accepted login in Models reaches the already-mounted dock without another read', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const QuotaDock = registered.get('conversation.composer.dock')
  const card = runtime.mount(LoginCard, { t: key => key })
  const dock = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-in', remainingPercent: 99, usedPercent: 1 }) })
  await flush()
  const signIn = findButton(card.tree, text => text.includes('sign-in-again'))
  assert.notEqual(signIn, undefined, `no re-sign-in action in ${flattenText(card.tree)}`)
  signIn.props.onClick()
  await flush()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].method, 'POST')
  calls[1].resolve({ ok: true, json: async () => ({ phase: 'waiting', userCode: 'TEST-A', verificationUri: 'http://x' }) })
  await flush()
  assert.match(flattenText(dock.tree), /dock-waiting/u, 'the mounted dock did not learn about the pending grant')
  assert.equal(calls.length, 2, 'the propagation triggered an extra account read')
  card.unmount()
  dock.unmount()
})

test('P4 a login started from the dock reaches the Models card', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const QuotaDock = registered.get('conversation.composer.dock')
  const card = runtime.mount(LoginCard, { t: key => key })
  const dock = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-out' }) })
  await flush()
  const signIn = findButton(dock.tree, text => text.includes('dock-sign-in'))
  assert.notEqual(signIn, undefined, `no dock sign-in action in ${flattenText(dock.tree)}`)
  signIn.props.onClick()
  await flush()
  assert.equal(calls.at(-1).method, 'POST')
  calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'waiting', userCode: 'TEST-A', verificationUri: 'http://x' }) })
  await flush()
  assert.match(flattenText(card.tree), /TEST-A/u, 'the Models card did not learn about the docker-started grant')
  assert.equal(calls.length, 2)
  card.unmount()
  dock.unmount()
})

test('P4 a slow read cannot overwrite a newer action on either surface', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const QuotaDock = registered.get('conversation.composer.dock')
  const card = runtime.mount(LoginCard, { t: key => key })
  const dock = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-out' }) })
  await flush()
  assert.equal(timers.pending.length, 1)
  // Start a poll that is still in flight, then act.
  await tick(timers)
  const stale = calls.at(-1)
  assert.equal(stale.method, 'GET')
  const signIn = findButton(card.tree, text => text.includes('sign-in'))
  assert.notEqual(signIn, undefined, `no sign-in action in ${flattenText(card.tree)}`)
  signIn.props.onClick()
  await flush()
  const post = calls.at(-1)
  assert.equal(post.method, 'POST')
  post.resolve({ ok: true, json: async () => ({ phase: 'waiting', userCode: 'TEST-A', verificationUri: 'http://x' }) })
  await flush()
  assert.match(flattenText(dock.tree), /dock-waiting/u)
  // The earlier read is now genuinely older and must not overwrite the action.
  stale.resolve({ ok: true, json: async () => ({ phase: 'signed-out' }) })
  await flush()
  assert.match(flattenText(dock.tree), /dock-waiting/u, 'a stale read overwrote the shared action result')
  assert.match(flattenText(card.tree), /TEST-A/u, 'a stale read overwrote the Models action result')
  card.unmount()
  dock.unmount()
})

test('P4 the last unmount stops polling and a remount reads once with the current snapshot', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const QuotaDock = registered.get('conversation.composer.dock')
  const card = runtime.mount(LoginCard, { t: key => key })
  const dock = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-in', remainingPercent: 99, usedPercent: 1 }) })
  await flush()
  assert.equal(timers.pending.length, 1)
  card.unmount()
  dock.unmount()
  assert.equal(timers.pending.length, 0, 'the last unmount left a poll scheduled')
  const before = calls.length
  const remounted = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  assert.equal(calls.length, before + 1, 'a remount did not read immediately')
  assert.match(flattenText(remounted.tree), /remaining/u, 'a remount did not show the current shared snapshot')
  calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'signed-in', remainingPercent: 99, usedPercent: 1 }) })
  await flush()
  remounted.unmount()
})

test('P4 an inactive dock adds no consumer and catches up when it activates', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const QuotaDock = registered.get('conversation.composer.dock')
  let provider = 'deepseek'
  const listeners = new Set()
  const app = {
    modelDirectories: {
      directoryFor: () => ({
        store: {
          getSnapshot: () => ({ current: { provider } }),
          subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
        },
      }),
    },
  }
  const card = runtime.mount(LoginCard, { t: key => key })
  const dock = runtime.mount(QuotaDock, { t: key => key, app, sessionId: 's1' })
  await flush()
  assert.equal(calls.length, 1, 'the inactive dock started its own read')
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-in', remainingPercent: 99, usedPercent: 1 }) })
  await flush()
  provider = 'xai'
  for (const fn of [...listeners]) fn()
  await flush()
  assert.match(flattenText(dock.tree), /remaining/u, 'the activated dock did not consume the shared snapshot')
  assert.equal(calls.length, 1, 'activating the dock started another read while the card already polls')
  card.unmount()
  dock.unmount()
})

test('P4 a remounted dock sees a pending grant created while it was unmounted', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const QuotaDock = registered.get('conversation.composer.dock')
  const card = runtime.mount(LoginCard, { t: key => key })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-out' }) })
  await flush()
  const signIn = findButton(card.tree, text => text.includes('sign-in'))
  assert.notEqual(signIn, undefined, `no sign-in action in ${flattenText(card.tree)}`)
  signIn.props.onClick()
  await flush()
  calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'waiting', userCode: 'TEST-A', verificationUri: 'http://x' }) })
  await flush()
  const dock = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  assert.match(flattenText(dock.tree), /dock-waiting/u, 'the remounted dock did not consume the pending snapshot')
  assert.equal(calls.length, 2, 'the remount re-read instead of consuming the shared snapshot')
  card.unmount()
  dock.unmount()
})

test('P2-01 a login POST pauses polling and fences the read it replaces', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered, ctx } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const QuotaDock = registered.get('conversation.composer.dock')
  const card = runtime.mount(LoginCard, { t: key => key })
  const dock = runtime.mount(QuotaDock, { t: key => key, app: ctx, sessionId: 's1' })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-in', remainingPercent: 99, usedPercent: 1 }) })
  await flush()
  assert.equal(timers.pending.length, 1)
  // Start a poll that is still in flight when the user acts.
  await tick(timers)
  const staleRead = calls.at(-1)
  assert.equal(staleRead.method, 'GET')
  const signIn = findButton(card.tree, text => text.includes('sign-in-again'))
  assert.notEqual(signIn, undefined, `no re-sign-in action in ${flattenText(card.tree)}`)
  signIn.props.onClick()
  await flush()
  assert.equal(calls.at(-1).method, 'POST')
  assert.equal(staleRead.signal?.aborted, true, 'the in-flight read was not aborted')
  assert.equal(timers.pending.length, 0, 'polling must pause while the login POST is in flight')
  // A resolved stale read must not clear the pending action.
  staleRead.resolve({ ok: true, json: async () => ({ phase: 'signed-out' }) })
  await flush()
  calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'waiting', userCode: 'TEST-A', verificationUri: 'http://x' }) })
  await flush()
  assert.match(flattenText(card.tree), /TEST-A/u)
  assert.match(flattenText(dock.tree), /dock-waiting/u)
  assert.equal(timers.pending.length, 1)
  card.unmount()
  dock.unmount()
})

test('P2-01 a pending poll cannot start while the login POST is in flight', async () => {
  const timers = manualTimers()
  const { calls, fetchImpl } = controlledFetch()
  const { runtime, registered } = await loadModule({ timers, fetchImpl })
  const LoginCard = registered.get('settings.models.footer')
  const card = runtime.mount(LoginCard, { t: key => key })
  await flush()
  calls[0].resolve({ ok: true, json: async () => ({ phase: 'signed-in', remainingPercent: 99, usedPercent: 1 }) })
  await flush()
  assert.equal(timers.pending.length, 1)
  const signIn = findButton(card.tree, text => text.includes('sign-in-again'))
  assert.notEqual(signIn, undefined, `no re-sign-in action in ${flattenText(card.tree)}`)
  signIn.props.onClick()
  await flush()
  assert.equal(calls.at(-1).method, 'POST')
  assert.equal(timers.pending.length, 0, 'a pending poll survived the login POST')
  // If a host ignored the pause and a read started anyway, it must not
  // discard the accepted action result.
  if (timers.pending.length > 0) {
    timers.pending.shift().fn()
    await flush()
    calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'signed-out' }) })
    await flush()
  }
  calls.at(-1).resolve({ ok: true, json: async () => ({ phase: 'waiting', userCode: 'TEST-A', verificationUri: 'http://x' }) })
  await flush()
  assert.match(flattenText(card.tree), /TEST-A/u)
  card.unmount()
})
