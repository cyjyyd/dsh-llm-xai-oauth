/**
 * Real account-route harness: mock provider + mock auth + the registered
 * GET/POST routes from `apply`, over an isolated synthetic home.
 *
 * No real credential, no real xAI endpoint, no live profile.
 */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer } from 'node:http'
import { apply } from '../../lib/index.js'

export function listen(handler) {
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      Promise.resolve(handler(request, Buffer.concat(chunks).toString(), response)).catch(error => {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'mock_failure', message: String(error) }))
      })
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }))
  })
}

export function closeServer(server) {
  return new Promise(resolve => server.close(resolve))
}

export function json(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers })
  response.end(JSON.stringify(body))
}

const PROXY_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']
const ENV_KEYS = [...PROXY_KEYS, 'HOME', 'USERPROFILE', 'DSH_HOME', 'GROK_OAUTH_BASE', 'DSH_XAI_OAUTH_NO_LOGIN']

function saveEnv() {
  return new Map(ENV_KEYS.map(key => [key, process.env[key]]))
}

function restoreEnv(saved) {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/**
 * Start one isolated Host.
 *
 * `billing(request, response, state)` decides every `/billing` answer;
 * `auth(request, body, response, state)` every `/oauth2/*` answer. Both may be
 * async and may inspect `state.counts`.
 */
export async function startAccountHost(options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-route-'))
  const counts = { billing: 0, user: 0, models: 0, device: 0, token: 0 }
  const saved = saveEnv()
  const providerState = { counts, home }
  const billing = options.billing ?? ((_request, response) => json(response, 200, { config: { creditUsagePercent: 1 } }))
  const auth = options.auth ?? ((_request, _body, response) => json(response, 400, { error: 'unused' }))
  const { server: provider, base: providerBase } = await listen((request, body, response) => {
    const url = new URL(request.url, providerBase)
    if (url.pathname.endsWith('/billing')) {
      counts.billing += 1
      return billing(request, response, providerState)
    }
    if (url.pathname.endsWith('/user')) {
      counts.user += 1
      return json(response, 200, { subscriptionTier: 'SuperGrok' })
    }
    if (url.pathname.endsWith('/models')) {
      counts.models += 1
      return json(response, 200, { data: [] })
    }
    if (url.pathname.startsWith('/oauth2/')) {
      counts.token += 1
      return auth(request, body, response, providerState)
    }
    json(response, 404, { error: 'not_found' })
  })
  const { server: authServer, base: authBase } = await listen((request, body, response) => {
    if (request.url.startsWith('/oauth2/device/code')) {
      counts.device += 1
      return json(response, 200, {
        device_code: 'synthetic-device',
        user_code: 'TEST-CODE',
        verification_uri: 'http://127.0.0.1/authorize',
        expires_in: 60,
        interval: 1,
      })
    }
    if (request.url.startsWith('/oauth2/token')) {
      counts.token += 1
      return auth(request, body, response, providerState)
    }
    json(response, 404, { error: 'not_found' })
  })
  try {
    for (const key of PROXY_KEYS) delete process.env[key]
    process.env.HOME = home
    process.env.USERPROFILE = home
    process.env.DSH_HOME = join(home, '.dsh')
    process.env.GROK_OAUTH_BASE = authBase
    process.env.DSH_XAI_OAUTH_NO_LOGIN = '1'
    if (options.token !== null && options.token !== undefined) {
      const authFile = join(home, '.grok-bridge', 'auth.json')
      await mkdir(dirname(authFile), { recursive: true })
      await writeFile(authFile, JSON.stringify(options.token))
    }
    const routes = new Map()
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      llm: { registerAdapter: () => ({ replace() {} }) },
      get: () => undefined,
      emit: () => {},
      on: () => {},
      effect: run => { run(); return () => {} },
      inject: (services, callback) => {
        const effect = run => { run(); return () => {} }
        if (services.includes('connection')) {
          callback({
            effect,
            connection: {
              fetch: {
                register: route => {
                  routes.set(route.path, route)
                  return () => {}
                },
              },
            },
          })
        } else if (services.includes('commands')) {
          callback({ effect, commands: undefined })
        } else if (services.includes('settings')) {
          callback({ effect, settings: undefined })
        }
      },
    }
    await apply(ctx, {
      baseURL: `${providerBase}/v1`,
      clientVersion: '1.0.98',
      clientMode: 'cli',
      ...options.config,
    })
    // Let the startup bootstrap settle before any count is observed.
    if (options.token !== null && options.token !== undefined) {
      const settleDeadline = Date.now() + 3000
      while (Date.now() < settleDeadline && counts.billing + counts.token + counts.user === 0) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    } else {
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    const startup = { ...counts }
    for (const key of Object.keys(counts)) counts[key] = 0
    const call = async (path, init = {}) => {
      const url = new URL(path, 'http://127.0.0.1')
      const route = routes.get(url.pathname)
      if (route === undefined) throw new Error(`no registered route for ${url.pathname}`)
      const request = new Request(`http://127.0.0.1${url.pathname}${url.search}`, {
        method: init.method ?? 'GET',
        headers: init.headers,
        body: init.body,
      })
      const response = await route.fetch(request)
      return { status: response.status, body: await response.json() }
    }
    return {
      home,
      routes,
      counts,
      startup,
      providerBase,
      authBase,
      get: (path = '') => call(`/api/llm-xai-oauth/account${path}`),
      post: (path = '', body = {}) => call(`/api/llm-xai-oauth/account${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      async close() {
        restoreEnv(saved)
        await closeServer(provider)
        await closeServer(authServer)
      },
    }
  } catch (error) {
    restoreEnv(saved)
    await closeServer(provider)
    await closeServer(authServer)
    throw error
  }
}
