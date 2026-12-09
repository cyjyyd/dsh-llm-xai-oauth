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
    calls.push({ url, method: init.method ?? 'GET', resolve, reject })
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
  assert.match(text, /reading-credit/u, `an unverified grant was treated as a login failure: ${text}`)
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