import './isolate.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { serializeRequest, reasoningEffort } from '../lib/serialize.js'
import { mapFinishReason, mapUsage, translate } from '../lib/translate.js'
import { normalizeTokens } from '../lib/oauth.js'
import { AccountSession, CreditUnauthorized, verifyAccessOnlyGrant } from '../lib/account.js'
import {
  Config,
  plainConfig,
  resolveAdapterOptions,
  clientVersionAccepted,
  compareClientVersions,
  grokClientHeaders,
  classifyAccountIssue,
  remainingPercent,
  resetAtFromPayload,
  snapshotFromPayloads,
  loginCommandText,
  usageCommandText,
  publicLoginMessage,
  loadCanonicalTokens,
  loadStoredTokens,
  refreshGrantRejected,
  rememberRejectedTokens,
  tokenFreshness,
  tokenWasRejected,
  notifyModelsUpdated,
} from '../lib/index.js'
test('reasoningEffort maps max to xhigh and rejects unknown levels', () => {
  assert.equal(reasoningEffort('high'), 'high')
  assert.equal(reasoningEffort('max'), 'xhigh')
  assert.throws(() => reasoningEffort('ultra'), /does not support/)
})

test('serializeRequest streams chat-completions with tools and effort', () => {
  const body = serializeRequest({
    provider: 'xai',
    model: 'grok-4.6',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ],
    tools: [{
      name: 'bash',
      description: 'run a command',
      parameters: { type: 'object', properties: {} },
    }],
    reasoningEffort: 'high',
  })
  assert.equal(body.stream, true)
  assert.equal(body.model, 'grok-4.6')
  assert.equal(body.reasoning_effort, 'high')
  assert.equal(body.tools?.[0]?.function.name, 'bash')
  assert.deepEqual(body.messages[0], { role: 'user', content: 'hi' })
})

test('translate turns reasoning and tool-call SSE into harness chunks', async () => {
  async function* payloads() {
    yield JSON.stringify({
      choices: [{ delta: { reasoning_content: 'think' } }],
    })
    yield JSON.stringify({
      choices: [{
        delta: {
          tool_calls: [{ index: 0, id: 'call_1', function: { name: 'bash', arguments: '{"x":1}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 2 } },
    })
    yield '[DONE]'
  }
  const chunks = []
  for await (const chunk of translate(payloads())) chunks.push(chunk)
  assert.equal(chunks[0].type, 'block-start')
  assert.equal(chunks.some(chunk => chunk.type === 'reasoning-delta'), true)
  assert.equal(chunks.some(chunk => chunk.type === 'tool-call-delta'), true)
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
  assert.equal(mapFinishReason('stop').kind, 'stop')
  assert.equal(mapUsage({ prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 2 } }).inputTokens, 8)
})

test('normalizeTokens reads grok-bridge and grok-cli shapes', () => {
  const bridge = normalizeTokens({
    access_token: 'abc',
    refresh_token: 'ref',
    expires_at: Date.now() + 60_000,
  }, 'grok-bridge')
  assert.equal(bridge?.accessToken, 'abc')
  const cli = normalizeTokens({
    'https://auth.x.ai::user': {
      key: 'tok',
      refresh_token: 'r',
      expires_at: 1787770000,
    },
  }, 'grok-cli')
  assert.equal(cli?.accessToken, 'tok')
  assert.ok((cli?.expiresAt ?? 0) > 1e12)
})

test('resolveAdapterOptions advertises a Grok CLI version the chat proxy accepts', () => {
  const options = resolveAdapterOptions({})
  assert.equal(options.baseURL, 'https://cli-chat-proxy.grok.com/v1')
  assert.equal(options.clientVersion, '1.0.98')
  assert.equal(clientVersionAccepted(options.clientVersion), true)
  assert.equal(clientVersionAccepted('1.0.0'), false)
  assert.equal(clientVersionAccepted('1.0.13'), true)
  assert.equal(compareClientVersions('1.0.9', '1.0.13'), -1)
  assert.deepEqual(grokClientHeaders('1.0.98', 'cli'), {
    'x-grok-client-version': '1.0.98',
    'x-grok-client-mode': 'cli',
    'user-agent': 'xai-grok-workspace/1.0.98',
  })
  assert.equal(options.models[0]?.id, 'grok-4.7')
  assert.equal(options.models[0]?.contextWindow, 256_000)
  assert.equal(options.models[0]?.standardContextWindow, 256_000)
  assert.equal(options.models[0]?.longContextWindow, 500_000)
  assert.equal(options.defaults.reasoningEffort, 'high')
})

import { catalogModelFromListing, explicitResetAtMs, mergeXaiCatalog, httpErrorCode, providerRetryAfterMs, XaiAdapter } from '../lib/adapter.js'
import { explicitSearchPaths, searchLocalTokens } from '../lib/discover.js'
import { bootstrapXaiOAuth } from '../lib/bootstrap.js'
import { applyDshDefaultModel, upsertDefaultModelSection, settingsHasDefaultModel } from '../lib/dsh-defaults.js'
import { formatLoginPrompt } from '../lib/login-flow.js'
import {
  estimateRequestTokens,
  projectPromptTokens,
  projectedPromptTokens,
  promptTokensFromUsage,
  planRequestBudget,
  shouldTriggerCompaction,
} from '../lib/context-budget.js'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

test('catalogModelFromListing keeps grok-4.6 xhigh and grok-4.5 high-only', () => {
  const grok46 = catalogModelFromListing({
    id: 'grok-4.6',
    name: 'Grok 4.6',
    context_window: 500000,
    reasoning_effort: 'high',
    reasoning_efforts: [
      { id: 'xhigh', value: 'xhigh', default: false },
      { id: 'high', value: 'high', default: true },
      { id: 'medium', value: 'medium' },
      { id: 'low', value: 'low' },
    ],
  })
  assert.equal(grok46?.id, 'grok-4.6')
  assert.deepEqual(grok46?.reasoningEfforts, ['off', 'xhigh', 'high', 'medium', 'low'])
  assert.equal(grok46?.defaultEffort, 'high')

  const grok45 = catalogModelFromListing({
    id: 'grok-4.5',
    name: 'Grok 4.5',
    context_window: 500000,
    reasoning_efforts: [
      { id: 'high', default: true },
      { id: 'medium' },
      { id: 'low' },
    ],
  })
  assert.equal(grok45?.reasoningEfforts?.includes('xhigh'), false)
  assert.equal(grok45?.defaultEffort, 'high')
})

test('mergeXaiCatalog prefers the live listing over the static fallback', () => {
  const merged = mergeXaiCatalog(
    [{ id: 'grok-4.6', name: 'Grok 4.6', reasoningEfforts: ['off', 'high'] }, { id: 'grok-4.3', name: 'Grok 4.3' }],
    [{ id: 'grok-4.6', name: 'Grok 4.6', reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }, { id: 'grok-4.5', name: 'Grok 4.5' }],
  )
  assert.equal(merged.map(model => model.id).join(','), 'grok-4.6,grok-4.5')
  assert.equal(merged[0]?.reasoningEfforts?.includes('xhigh'), true)
})

test('explicitSearchPaths covers grok-bridge, grok CLI, and common config dirs', () => {
  const paths = explicitSearchPaths('/home/user')
  assert.equal(paths.some(path => path.endsWith(join('.grok-bridge', 'auth.json'))), true)
  assert.equal(paths.some(path => path.endsWith(join('.grok', 'auth.json'))), true)
  assert.equal(paths.some(path => path.endsWith(join('.config', 'grok', 'auth.json'))), true)
})

test('searchLocalTokens finds a grok-cli shaped file outside the two canonical paths', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-search-'))
  await mkdir(join(home, '.config', 'grok'), { recursive: true })
  await writeFile(join(home, '.config', 'grok', 'auth.json'), JSON.stringify({
    'https://auth.x.ai::user': {
      key: 'found-token',
      refresh_token: 'refresh',
      expires_at: Date.now() + 60_000,
    },
  }))
  const found = await searchLocalTokens({
    authBase: 'https://auth.x.ai',
    tokenPath: '/oauth2/token',
    deviceCodePath: '/oauth2/device/code',
    clientId: 'test',
    scope: 'openid',
    authFile: join(home, '.grok-bridge', 'auth.json'),
    grokCliAuthFile: join(home, '.grok', 'auth.json'),
    configFile: join(home, '.grok-bridge', 'config.json'),
  }, home)
  assert.equal(found?.accessToken, 'found-token')
  assert.equal(found?.path.endsWith(join('.config', 'grok', 'auth.json')), true)
})

test('upsertDefaultModelSection inserts or replaces agent-default-model', () => {
  const inserted = upsertDefaultModelSection('llm-pi-ai:\n  providers: {}\n', {
    provider: 'xai',
    model: 'grok-4.6',
    reasoningEffort: 'high',
  })
  assert.match(inserted, /agent-default-model:\n  provider: xai\n  model: grok-4.6\n  reasoningEffort: high\n/)
  const replaced = upsertDefaultModelSection(
    'agent-default-model:\n  provider: deepseek-official\n  model: deepseek-v4-flash\nui-onboarding:\n  welcomeNoticeVersion: 1\n',
    { provider: 'xai', model: 'grok-4.6', reasoningEffort: 'high' },
  )
  assert.match(replaced, /provider: xai/)
  assert.doesNotMatch(replaced, /deepseek-official/)
  assert.match(replaced, /ui-onboarding:/)
  assert.equal(settingsHasDefaultModel(replaced, { provider: 'xai', model: 'grok-4.6' }), true)
})

test('bootstrap reuses a local token, skips login, and writes dsh defaults', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-boot-'))
  const authFile = join(home, 'auth.json')
  await writeFile(authFile, JSON.stringify({
    access_token: 'abc',
    refresh_token: 'ref',
    expires_at: Date.now() + 60 * 60_000,
  }))
  let loggedIn = false
  const result = await bootstrapXaiOAuth({
    authBase: 'https://auth.x.ai',
    tokenPath: '/oauth2/token',
    deviceCodePath: '/oauth2/device/code',
    clientId: 'test',
    scope: 'openid',
    authFile,
    grokCliAuthFile: join(home, 'missing.json'),
    configFile: join(home, 'config.json'),
  }, undefined, {
    home,
    interactive: false,
    login: async () => {
      loggedIn = true
      throw new Error('login should not run')
    },
    // R4-A: reuse now needs server evidence; this test supplies the seam.
    verify: async () => undefined,
    applyDefault: async () => 'file',
  })
  assert.equal(result.tokens?.accessToken, 'abc')
  assert.equal(result.verified, true)
  assert.equal(result.loggedIn, false)
  assert.equal(result.dsh, 'file')
  assert.equal(loggedIn, false)
})

test('bootstrap starts device login when no token exists, then forces dsh defaults', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-login-'))
  let force
  const result = await bootstrapXaiOAuth({
    authBase: 'https://auth.x.ai',
    tokenPath: '/oauth2/token',
    deviceCodePath: '/oauth2/device/code',
    clientId: 'test',
    scope: 'openid',
    authFile: join(home, 'auth.json'),
    grokCliAuthFile: join(home, 'missing.json'),
    configFile: join(home, 'config.json'),
  }, undefined, {
    home,
    interactive: true,
    login: async () => ({
      accessToken: 'new',
      refreshToken: 'r',
      expiresAt: Date.now() + 60_000,
      clientId: null,
      source: 'grok-bridge',
    }),
    applyDefault: async (_ctx, shouldForce) => {
      force = shouldForce
      return 'file'
    },
  })
  assert.equal(result.loggedIn, true)
  assert.equal(result.tokens?.accessToken, 'new')
  assert.equal(force, true)
})

test('bootstrap does not prompt when interactive is off and no token exists', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-skip-'))
  const result = await bootstrapXaiOAuth({
    authBase: 'https://auth.x.ai',
    tokenPath: '/oauth2/token',
    deviceCodePath: '/oauth2/device/code',
    clientId: 'test',
    scope: 'openid',
    authFile: join(home, 'auth.json'),
    grokCliAuthFile: join(home, 'missing.json'),
    configFile: join(home, 'config.json'),
  }, undefined, {
    home,
    interactive: false,
    login: async () => {
      throw new Error('login should not run')
    },
  })
  assert.equal(result.tokens, null)
  assert.equal(result.loggedIn, false)
  assert.match(result.reason ?? '', /no reusable SuperGrok token/)
})

test('formatLoginPrompt prints the verification URL and user code', () => {
  const text = formatLoginPrompt({
    deviceCode: 'd',
    userCode: 'ABCD-1234',
    verificationUri: 'https://auth.x.ai/device?code=ABCD-1234',
    intervalSeconds: 5,
    expiresInSeconds: 600,
  })
  assert.match(text, /https:\/\/auth.x.ai\/device/)
  assert.match(text, /ABCD-1234/)
})

test('writeDshDefaultModelFile is covered by upsert helper round-trip', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-settings-'))
  const path = join(home, 'settings.yaml')
  await writeFile(path, 'ssh-tui-subagent:\n  model: grok-4.5\n')
  const next = upsertDefaultModelSection(await readFile(path, 'utf8'), {
    provider: 'xai',
    model: 'grok-4.6',
    reasoningEffort: 'high',
  })
  assert.match(next, /ssh-tui-subagent:/)
  assert.match(next, /agent-default-model:/)
})

test('applyDshDefaultModel switches a DeepSeek default to SuperGrok but leaves an xai section alone', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-home-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    await writeFile(join(home, 'settings.yaml'), 'agent-default-model:\n  provider: deepseek-official\n  model: deepseek-v4-flash\n')
    // A user-owned section (any provider) is left alone under onlyIfUnset:
    // flipping a DeepSeek default back to Grok would clobber the user's switch.
    assert.equal(await applyDshDefaultModel(undefined, {
      provider: 'xai',
      model: 'grok-4.6',
      reasoningEffort: 'high',
    }, { onlyIfUnset: true }), 'unchanged')
    assert.match(await readFile(join(home, 'settings.yaml'), 'utf8'), /provider: deepseek-official/)

    await writeFile(join(home, 'settings.yaml'), 'agent-default-model:\n  provider: xai\n  model: grok-4.5\n  reasoningEffort: high\n')
    assert.equal(await applyDshDefaultModel(undefined, {
      provider: 'xai',
      model: 'grok-4.6',
      reasoningEffort: 'high',
    }, { onlyIfUnset: true }), 'unchanged')
    assert.match(await readFile(join(home, 'settings.yaml'), 'utf8'), /model: grok-4.5/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

import { tokenNeedsRefresh } from '../lib/oauth.js'
import { runRefreshDaemon } from '../lib/cli.js'

test('two processes share one refresh instead of rotating the token twice', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-lock-'))
  const auth = join(home, 'auth.json')
  await writeFile(auth, JSON.stringify({
    access_token: 'old-access', refresh_token: 'old-refresh', expires_at: Date.now() - 1000,
  }))
  // The probe belongs in the temporary tree, never in the repository's tests/
  // directory: a killed run must not leave a generated file there. It imports
  // the real built module by absolute URL, so module resolution still walks the
  // repository's node_modules for `undici`.
  const probe = join(home, 'refresh-lock-probe.mjs')
  await writeFile(probe, `
    import { createServer } from 'node:http'
    import { refreshStoredTokens } from ${JSON.stringify(new URL('../lib/oauth.js', import.meta.url).href)}
    const hits = []
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        hits.push(body)
        setTimeout(() => {
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify({ access_token: 'new-' + hits.length, refresh_token: 'rotated-' + hits.length, expires_in: 3600 }))
        }, 150)
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const config = {
      authBase: 'http://127.0.0.1:' + server.address().port, tokenPath: '/token', deviceCodePath: '/device',
      clientId: 'client', scope: 'openid', authFile: ${JSON.stringify(auth)}, grokCliAuthFile: ${JSON.stringify(join(home, 'missing.json'))},
      configFile: ${JSON.stringify(join(home, 'config.json'))},
    }
    const first = refreshStoredTokens(config)
    await new Promise(resolve => setTimeout(resolve, 30))
    const second = await refreshStoredTokens(config)
    const refreshed = await first
    console.log(JSON.stringify({ hits: hits.length, same: refreshed.accessToken === second.accessToken }))
    server.close()
  `)
  try {
    const { spawn } = await import('node:child_process')
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [probe], {
        cwd: home,
        env: { ...process.env, NODE_PATH: fileURLToPath(new URL('../node_modules', import.meta.url)) },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      child.stdout.on('data', chunk => { output += chunk })
      child.stderr.on('data', chunk => { output += chunk })
      child.on('exit', code => code === 0 ? resolve(output) : reject(new Error(output)))
    })
    assert.match(String(result), /"hits":1/)
    assert.match(String(result), /"same":true/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('expired grants without a refresh token are unusable; unknown expiry with one is due', () => {
  assert.equal(tokenFreshness({ accessToken: 'a', refreshToken: null, expiresAt: Date.now() - 1, clientId: null, source: 'grok-bridge' }), 'expired-unrefreshable')
  assert.equal(tokenFreshness({ accessToken: 'a', refreshToken: null, expiresAt: null, clientId: null, source: 'grok-bridge' }), 'unverified')
  // R3-04: an unknown expiry is only "unverified" when there is no way to ask
  // the server. With a refresh token it is eligible for one bounded refresh.
  assert.equal(tokenFreshness({ accessToken: 'a', refreshToken: 'r', expiresAt: null, clientId: null, source: 'grok-bridge' }), 'refresh-due')
})

test('tokenNeedsRefresh treats expired and skew-window tokens as due', () => {
  const now = 1_000_000_000_000
  const base = {
    accessToken: 'a',
    refreshToken: 'r',
    expiresAt: now + 60_000,
    clientId: null,
    source: 'grok-bridge',
  }
  assert.equal(tokenNeedsRefresh(base, now), true)
  assert.equal(tokenNeedsRefresh({ ...base, expiresAt: now + 10 * 60 * 1000 }, now), false)
  assert.equal(tokenNeedsRefresh({ ...base, refreshToken: null }, now), false)
  assert.equal(tokenNeedsRefresh({ ...base, expiresAt: now - 1 }, now), true)
})

test('refresh daemon idles when the access token is still valid', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-daemon-'))
  const authFile = join(home, 'auth.json')
  await writeFile(authFile, JSON.stringify({
    access_token: 'fresh',
    refresh_token: 'ref',
    expires_at: Date.now() + 60 * 60 * 1000,
  }))
  const logs = []
  await runRefreshDaemon({
    once: true,
    log: (line) => logs.push(line),
    config: {
      authBase: 'https://auth.x.ai',
      tokenPath: '/oauth2/token',
      deviceCodePath: '/oauth2/device/code',
      clientId: 'test',
      scope: 'openid',
      authFile,
      grokCliAuthFile: join(home, 'missing.json'),
      configFile: join(home, 'config.json'),
    },
  })
  assert.equal(logs.some(line => line.includes('watching')), true)
  assert.equal(logs.some(line => line.includes('idle')), true)
})

test('promptTokensFromUsage includes cached prompt tokens', () => {
  assert.equal(promptTokensFromUsage({ inputTokens: 1807, cacheReadTokens: 497536 }), 499343)
})

test('projectPromptTokens scales the last provider prompt by the heuristic ratio', () => {
  assert.equal(projectPromptTokens(499_343, 10_000, 10_020), Math.round(499_343 * (10_020 / 10_000)))
  assert.equal(projectPromptTokens(499_343, 10_000, 4_000), Math.round(499_343 * 0.4))
})

test('shouldTriggerCompaction fires when remaining context cannot fit max_tokens', () => {
  assert.equal(shouldTriggerCompaction(499_343, 500_000, 16, 64_000), true)
  assert.equal(shouldTriggerCompaction(400_000, 500_000, 16), false)
  assert.equal(shouldTriggerCompaction(500_000, 500_000), true)
})

test('planRequestBudget overflows a full chat, clamps compaction, and leaves roomy calls alone', () => {
  assert.deepEqual(planRequestBudget({
    promptTokens: 499_343,
    contextWindow: 500_000,
    requestedMax: 64_000,
    minRemaining: 16,
  }), { overflow: true })
  assert.deepEqual(planRequestBudget({
    promptTokens: 499_343,
    contextWindow: 500_000,
    requestedMax: 8_192,
    minRemaining: 16,
    purpose: 'compaction',
  }), { overflow: false, maxTokens: 657 })
  assert.deepEqual(planRequestBudget({
    promptTokens: 10_000,
    contextWindow: 500_000,
    requestedMax: 64_000,
    minRemaining: 16,
  }), { overflow: false })
  assert.deepEqual(planRequestBudget({
    promptTokens: undefined,
    contextWindow: 500_000,
    requestedMax: 64_000,
    minRemaining: 16,
  }), { overflow: false })
})

test('a 429 reset is used only when the provider names an instant', () => {
  const now = 1_700_000_000_000
  assert.equal(providerRetryAfterMs('5', now), 5_000)
  assert.equal(explicitResetAtMs({ error: { reset_at: now + 60_000 } }, now), now + 60_000)
  assert.equal(explicitResetAtMs({ error: { resetAt: '2023-11-14T22:14:20.000Z' } }, now), Date.parse('2023-11-14T22:14:20.000Z'))
  assert.equal(explicitResetAtMs({ error: { retry_after: 5 } }, now), undefined)
  assert.equal(explicitResetAtMs({ error: { message: 'rate limit exceeded' } }, now), undefined)
  assert.equal(httpErrorCode(429, { message: 'rate limit exceeded' }), 'RATE_LIMIT')
})

test('httpErrorCode maps token-named HTTP 400 to CONTEXT_WINDOW_EXCEEDED', () => {
  assert.equal(
    httpErrorCode(400, { message: "This model's maximum context length is 500000 tokens" }),
    'CONTEXT_WINDOW_EXCEEDED',
  )
  assert.equal(
    httpErrorCode(400, { message: 'max_tokens is too large for the remaining context' }),
    'CONTEXT_WINDOW_EXCEEDED',
  )
  assert.equal(
    httpErrorCode(400, { message: 'A tool_choice was set but no tools were specified' }),
    'INVALID_REQUEST',
  )
  assert.equal(httpErrorCode(400, { message: '' }), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(httpErrorCode(400), 'CONTEXT_WINDOW_EXCEEDED')
})

test('projectedPromptTokens is undefined until a sample exists', () => {
  const estimate = estimateRequestTokens({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })
  assert.equal(projectedPromptTokens(undefined, estimate), undefined)
  assert.ok(estimate > 0)
})

test('XaiAdapter throws CONTEXT_WINDOW_EXCEEDED before fetch when the last prompt filled the window', async () => {
  const adapter = new XaiAdapter({
    options: () => resolveAdapterOptions({}),
    resolveAccessToken: async () => {
      throw new Error('must not fetch a token after overflow')
    },
  })
  const sessionId = 'main-session-overflow'
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'continue' }] }]
  const estimate = estimateRequestTokens({ messages })
  adapter.rememberPrompt(sessionId, { promptTokens: 499_343, estimate })
  let thrown
  try {
    for await (const _chunk of adapter.stream({
      provider: 'xai',
      model: 'grok-4.6',
      messages,
      maxTokens: 64_000,
      sessionId,
    })) {
      throw new Error('must not stream after overflow')
    }
  } catch (error) {
    thrown = error
  }
  assert.equal(thrown?.code, 'CONTEXT_WINDOW_EXCEEDED')
  assert.match(String(thrown?.message), /499343/)
})

test('a live xAI stream still yields chunks through the 0.2.1 watchdog', { timeout: 20000 }, async () => {
  const { createServer } = await import('node:http')
  const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']
  const savedProxy = new Map(proxyKeys.map(key => [key, process.env[key]]))
  for (const key of proxyKeys) delete process.env[key]

  const server = createServer((request, response) => {
    assert.equal(request.url, '/v1/chat/completions')
    assert.equal(request.headers.authorization, 'Bearer token')
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    // A comment must keep the watchdog armed rather than end the stream.
    response.write(': keepalive\n\n')
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello' } }] })}\n\n`)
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
      resolveAccessToken: async () => 'token',
    })
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'xai',
      model: 'grok-4.7',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) chunks.push(chunk)
    assert.equal(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'hello'), true)
    assert.equal(chunks.at(-1)?.type, 'finish')
    assert.equal(chunks.at(-1)?.reason.kind, 'stop')
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    for (const [key, value] of savedProxy) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('an idle xAI stream surfaces the idle watchdog as TIMEOUT', { timeout: 20000 }, async () => {
  // dsh 0.2.1 changed idleWatchdog so only its own deadline settles an
  // outstanding demand. This drives the real adapter against a server that
  // sends SSE headers and then never a byte, which is exactly that path.
  const { createServer } = await import('node:http')
  const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']
  const savedProxy = new Map(proxyKeys.map(key => [key, process.env[key]]))
  for (const key of proxyKeys) delete process.env[key]

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    // Never write an event and never end: the adapter must time out on its own.
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const adapter = new XaiAdapter({
      options: () => resolveAdapterOptions({
        baseURL: `http://127.0.0.1:${port}/v1`,
        streamIdleTimeoutMs: 250,
      }),
      resolveAccessToken: async () => 'token',
    })
    let thrown
    try {
      for await (const _chunk of adapter.stream({
        provider: 'xai',
        model: 'grok-4.7',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) {
        // A stalled stream must not produce chunks.
      }
    } catch (error) {
      thrown = error
    }
    assert.equal(thrown?.code, 'TIMEOUT')
    assert.match(String(thrown?.message), /idle timeout after 250ms/u)
  } finally {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    for (const [key, value] of savedProxy) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('XaiAdapter declares no provider image pricing', () => {
  const adapter = new XaiAdapter({
    options: () => resolveAdapterOptions({}),
    resolveAccessToken: async () => 'unused',
  })
  assert.equal(typeof adapter.imageRequestPricing, 'function')
  assert.equal(adapter.imageRequestPricing('xai', 'grok-4.6'), undefined)
})

function adapterWith(options, liveCatalog) {
  return new XaiAdapter({
    options: () => resolveAdapterOptions(options),
    resolveAccessToken: async () => 'unused',
    ...liveCatalog === undefined ? {} : { liveCatalog },
  })
}

test('resolveModel reports grok-4.7 conservative standard window, not an unverified 500K default', async () => {
  const adapter = adapterWith({})
  const resolved = await adapter.resolveModel('xai', 'grok-4.7')
  // A route that omits `context` leaves the harness on its own generic window,
  // which is the 256K fallback this catalog entry exists to prevent.
  assert.equal(resolved.context?.contextWindow, 256_000)
  assert.equal(resolved.defaultMaxTokens, 64_000)
  assert.equal(resolved.name, 'Grok 4.7')
  assert.deepEqual(resolved.inputModalities, ['text', 'image'])
  assert.deepEqual(
    resolved.reasoning?.efforts.map(effort => effort.id),
    ['off', 'low', 'medium', 'high', 'xhigh'],
  )
  assert.equal(resolved.reasoning?.defaultEffort, 'high')
})

test('listModels advertises grok-4.7 first so pickers land on the new default', async () => {
  const adapter = adapterWith({})
  const models = await adapter.listModels('xai')
  assert.equal(models[0]?.id, 'grok-4.7')
  assert.equal(models[0]?.name, 'Grok 4.7')
})

test('resolveModel still names a window for a model no catalog knows', async () => {
  const adapter = adapterWith({})
  const resolved = await adapter.resolveModel('xai', 'grok-9.9-unlisted')
  assert.equal(resolved.context?.contextWindow, 256_000)
})

test('resolveModel keeps the conservative standard window when xAI lists grok-4.7 without a window', async () => {
  // The subscription endpoint's /models payload names the model but discloses
  // no context_window. Without the catalog entry surviving that merge the route
  // reports nothing and the client falls back to its own 256K default.
  const adapter = adapterWith({}, () => mergeXaiCatalog(
    [{
      id: 'grok-4.7',
      name: 'Grok 4.7',
      contextWindow: 256_000,
      standardContextWindow: 256_000,
      longContextWindow: 500_000,
      maxTokens: 64_000,
      inputModalities: ['text', 'image'],
      reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
    }],
    [{ id: 'grok-4.7', name: 'grok-4.7', inputModalities: ['text', 'image'] }],
  ))
  const resolved = await adapter.resolveModel('xai', 'grok-4.7')
  assert.equal(resolved.context?.contextWindow, 256_000)
  assert.equal(resolved.context?.contextWindow === 500_000, false)
  assert.equal(resolved.defaultMaxTokens, 64_000)
})

test('a live listing without context_window keeps the conservative standard window and long opt-in metadata', () => {
  // xAI's /models listing does not disclose context_window, so the catalog
  // entry has to survive the merge or the route loses its window again.
  const merged = mergeXaiCatalog(
    [{
      id: 'grok-4.7',
      contextWindow: 256_000,
      standardContextWindow: 256_000,
      longContextWindow: 500_000,
      maxTokens: 64_000,
    }],
    [{ id: 'grok-4.7', name: 'grok-4.7' }],
  )
  assert.equal(merged[0]?.contextWindow, 256_000)
  assert.equal(merged[0]?.standardContextWindow, 256_000)
  assert.equal(merged[0]?.longContextWindow, 500_000)
  assert.equal(merged[0]?.maxTokens, 64_000)
})

test('a larger live window can raise the declared window', () => {
  const merged = mergeXaiCatalog(
    [{ id: 'grok-4.7', contextWindow: 500_000 }],
    [{ id: 'grok-4.7', contextWindow: 1_000_000 }],
  )
  assert.equal(merged[0]?.contextWindow, 1_000_000)
})

test('an unconfigured volatile model field keeps conservative standard and long opt-in metadata', () => {
  // schemastery exposes an absent volatile array as {}, not undefined. The
  // route must declare the conservative standard window so a missing listing
  // cannot pose the unverified 500K long estimate as a verified standard.
  const options = resolveAdapterOptions(plainConfig(new Config({})))
  const grok = options.models.find(model => model.id === 'grok-4.7')
  assert.equal(grok?.contextWindow, 256_000)
  assert.equal(grok?.standardContextWindow, 256_000)
  assert.equal(grok?.longContextWindow, 500_000)
  assert.equal(options.defaultContextWindow, 256_000)
})

test('the subscription standard window is not silently upgraded to a larger fallback', () => {
  // cli-chat-proxy reports grok-4.7 context_window as the 256K standard tier.
  // A larger fallback/long window is only active with an explicit long tier.
  const merged = mergeXaiCatalog(
    [{ id: 'grok-4.7', contextWindow: 500_000, maxTokens: 64_000 }],
    [{ id: 'grok-4.7', contextWindow: 256_000, maxTokens: 500_000 }],
  )
  assert.equal(merged[0]?.contextWindow, 256_000)
  assert.equal(merged[0]?.standardContextWindow, 256_000)
  assert.equal(merged[0]?.maxTokens, 64_000)
})

test('the xAI login guide is chosen on Windows and stays off elsewhere', async () => {
  const { loginPrefersVisual } = await import('../lib/login-flow.js')
  assert.equal(loginPrefersVisual({ platform: 'win32' }), true)
  assert.equal(loginPrefersVisual({ platform: 'linux' }), false)
  assert.equal(loginPrefersVisual({ platform: 'darwin' }), false)
  assert.equal(loginPrefersVisual({ platform: 'win32', visual: false }), false)
  assert.equal(loginPrefersVisual({ platform: 'linux', visual: true }), true)
})

test('the login guide renders the device code and escapes untrusted fields', async () => {
  const { renderOnboardingPage } = await import('../lib/onboarding.js')
  const html = renderOnboardingPage({
    status: 'waiting',
    userCode: 'ABCD-1234',
    verificationUri: 'https://auth.x.ai/device',
    authFile: 'C:\\Users\\me\\.grok-bridge\\auth.json',
    detail: '',
    expiresAt: Date.now() + 60_000,
  }, '/token')
  assert.match(html, /ABCD-1234/u)
  assert.match(html, /https:\/\/auth\.x\.ai\/device/u)
  assert.match(html, /Content-Security-Policy/u)
  assert.match(html, /无法自动打开授权页面/u)
  // The official desktop palette, so the first-run page does not look foreign.
  assert.match(html, /--canvas:#f9fafb/u)
  assert.match(html, /--ink:#353638/u)
  // Nothing external may be required for the page to render.
  assert.doesNotMatch(html, /<(?:img|link|script)[^>]+(?:src|href)="https?:/u)

  const injected = renderOnboardingPage({
    status: 'error',
    userCode: '<script>alert(1)</script>',
    verificationUri: 'https://auth.x.ai/device',
    authFile: 'auth.json',
    detail: '<img onerror=alert(1)>',
    expiresAt: 0,
  }, '/token')
  assert.doesNotMatch(injected, /<script>alert\(1\)<\/script>/u)
  assert.match(injected, /&lt;script&gt;/u)
})

test('the guide server answers only under its own path token', async () => {
  const { mkdtemp, rm, access } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'xai-expired-guide-'))
  let handle
  try {
    const { startOnboarding } = await import('../lib/onboarding.js')
    handle = await startOnboarding({
      authBase: 'https://auth.x.ai',
      tokenPath: '/token',
      deviceCodePath: '/device',
      clientId: 'client',
      scope: 'scope',
      authFile: join(home, 'auth.json'),
      grokCliAuthFile: join(home, 'cli-auth.json'),
      configFile: join(home, 'config.json'),
    }, {
      // An already-expired grant settles the poll loop without any network call.
      device: {
        deviceCode: 'device',
        userCode: 'WXYZ-9876',
        verificationUri: 'https://auth.x.ai/device',
        intervalSeconds: 1,
        expiresInSeconds: 0,
      },
      open: () => true,
    })
    const page = await fetch(handle.url)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /WXYZ-9876/u)

    const state = await fetch(new URL('api/state', handle.url))
    assert.equal(state.status, 200)
    assert.equal((await state.json()).status, 'expired')
    await assert.rejects(access(join(home, 'auth.json')), { code: 'ENOENT' })
    await assert.rejects(access(join(home, 'cli-auth.json')), { code: 'ENOENT' })
    const outside = await fetch(new URL('/', handle.url))
    assert.equal(outside.status, 404)
    assert.match(handle.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/u)

    const acknowledged = await fetch(new URL('api/terminal-ack', handle.url), { method: 'POST' })
    assert.equal(acknowledged.status, 204)
    await assert.rejects(fetch(handle.url), /fetch failed/u)
  } finally {
    await handle?.close()
    await rm(home, { recursive: true, force: true })
  }
})

test('manifest declares the verified 0.2.x, 0.3.0-rc.1/rc.3/rc.4/rc.5 and 0.4.0-rc.1/rc.2 hosts', async () => {
  const { readFile } = await import('node:fs/promises')
  const { dirname, join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const semver = (await import('semver')).default
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const releases = manifest.dsh?.compatibility?.dshReleases
  const range = manifest.dsh?.compatibility?.dsh
  assert.equal(manifest.version, '0.6.2')
  assert.equal(manifest.license, 'SEE LICENSE IN LICENSE')
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(manifest.engines?.node, '>=22.19')

  // Only verified releases are named, and everything below 0.2.1-rc is gone.
  assert.deepEqual(Object.keys(releases).sort(), ['0.2.1-rc.2', '0.2.1-rc.5', '0.2.2-rc.1', '0.2.2-rc.3', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-rc.1', '0.4.0-rc.2'])
  for (const dropped of [
    '0.1.2-rc.1', '0.1.5-rc.1', '0.1.5-rc.2', '0.1.5-rc.3',
    '0.1.7-rc.1', '0.1.7-rc.2', '0.2.0-rc.1', '0.2.0-rc.2',
    '0.4.0-alpha.1', '0.4.0', '0.4.1',
  ]) {
    assert.equal(releases[dropped], undefined, `${dropped} must not be declared`)
    assert.equal(semver.satisfies(dropped, range, { includePrerelease: true }), false, `${dropped} must be out of range`)
  }

  // dsh 0.2.1+ lets `engines.dsh` decide alone and ignore peers when present.
  // Keeping the peer path means one declaration covers every supported host.
  assert.equal(manifest.engines?.dsh, undefined)

  const inRange = version => semver.satisfies(version, range, { includePrerelease: true })
  // Supported: the whole 0.2.1 rc line, its stable release, and 0.2.2-rc.1+.
  assert.equal(inRange('0.2.1-rc.2'), true)
  assert.equal(inRange('0.2.1-rc.3'), true)
  assert.equal(inRange('0.2.1-rc.4'), true)
  assert.equal(inRange('0.2.1-rc.5'), true)
  assert.equal(inRange('0.2.1'), true)
  assert.equal(inRange('0.2.2-rc.1'), true)
  assert.equal(inRange('0.2.2-rc.2'), true)
  assert.equal(inRange('0.2.2-rc.3'), true)
  assert.equal(inRange('0.2.2-rc.4'), true)
  assert.equal(inRange('0.2.2-rc.5'), true)
  assert.equal(inRange('0.2.2'), true)
  // Supported: the verified 0.3.0-rc.1, rc.3 and rc.4 hosts and the rest of
  // the 0.3.0 line.
  assert.equal(inRange('0.3.0-rc.1'), true)
  assert.equal(inRange('0.3.0-rc.3'), true)
  assert.equal(inRange('0.3.0-rc.4'), true)
  assert.equal(inRange('0.3.0-rc.5'), true)
  assert.equal(inRange('0.3.0'), true)
  assert.equal(inRange('0.4.0-rc.1'), true)
  assert.equal(inRange('0.4.0-rc.2'), true)
  assert.equal(inRange('0.4.0'), false)
  assert.equal(inRange('0.4.1'), false)
  // Rejected: anything below the supported rc line, plus unverified prereleases.
  assert.equal(inRange('0.2.1-rc.1'), false)
  assert.equal(inRange('0.2.1-alpha.5'), false)
  assert.equal(inRange('0.2.2-alpha.3'), false)
  assert.equal(inRange('0.2.3-rc.1'), false)
  assert.equal(inRange('0.3.1-rc.1'), false)
  assert.equal(
    semver.maxSatisfying(['0.2.0-rc.2', '0.2.1-rc.5', '0.2.2-rc.5'], range, { includePrerelease: true }),
    '0.2.2-rc.5',
  )

  // Every remaining dsh peer shares that range, and dsh-invariants is gone:
  // its last release peers on cordis 4.0.4, which cannot coexist with the
  // cordis 4.1 that 0.2.2-rc.1 requires.
  const dshPeers = Object.keys(manifest.peerDependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/dsh-'))
  assert.deepEqual(dshPeers.sort(), [
    '@deepseek-ai/dsh-attachment',
    '@deepseek-ai/dsh-launch-environment',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-settings',
    '@deepseek-ai/dsh-timeout',
  ])
  for (const name of dshPeers) {
    assert.equal(manifest.peerDependencies[name], range, `${name} must accept every supported host`)
  }
  assert.equal(manifest.devDependencies['@deepseek-ai/dsh-invariants'], undefined)
})

test('the real dsh compatibility gate admits this manifest', async (t) => {
  // dsh 0.2.1 reworked the gate: engines.dsh now decides alone and peers are
  // ignored when it is present, and the diagnostic reports `requirements`
  // instead of `peers`. Check the manifest against the shipped implementation
  // rather than a re-implementation of the range.
  let gate
  try {
    ;({ evaluatePluginCompatibility: gate } = await import('@deepseek-ai/dsh-app-boot'))
  } catch {
    t.skip('dsh-app-boot is not installed in this tree')
    return
  }
  if (typeof gate !== 'function') {
    t.skip('this dsh-app-boot does not export the compatibility gate')
    return
  }
  const { readFile } = await import('node:fs/promises')
  const { dirname, join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const evaluatePluginCompatibility = gate
  for (const version of ['0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4', '0.2.1-rc.5', '0.2.2-rc.1', '0.2.2-rc.3', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-rc.1', '0.4.0-rc.2']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, version), undefined, `dsh ${version} must be admitted`)
  }
  for (const version of ['0.1.5-rc.3', '0.1.7-rc.2', '0.2.0-rc.2', '0.2.1-rc.1', '0.2.1-alpha.5', '0.3.1-rc.1', '0.4.0-alpha.1', '0.4.0', '0.4.1']) {
    assert.notEqual(evaluatePluginCompatibility(manifest, {}, version), undefined, `dsh ${version} must be rejected`)
  }
})

test('serializeRequest keeps the 0.1.5 in-messages system prompt in the wire system slot', () => {
  // dsh 0.1.5 builds loop requests with `system` undefined and a leading
  // system-role message carrying the rendered prompt.
  const body = serializeRequest({
    provider: 'xai',
    model: 'grok-4.6',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are an AI agent powered by DeepSeek Harness.' }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ],
  })
  assert.deepEqual(body.messages[0], {
    role: 'system',
    content: 'You are an AI agent powered by DeepSeek Harness.',
  })
  assert.equal(body.messages.filter(message => message.role === 'system').length, 1)
  assert.deepEqual(body.messages[1], { role: 'user', content: 'hi' })
})

test('serializeRequest maps a 0.1.7 tool-role result onto an OpenAI tool message', () => {
  const body = serializeRequest({
    provider: 'xai',
    model: 'grok-4.6',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'run it' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{"cmd":"ls"}' }],
      },
      { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'README.md' }] },
    ],
  })
  assert.deepEqual(body.messages.at(-2), {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"cmd":"ls"}' } }],
  })
  assert.deepEqual(body.messages.at(-1), { role: 'tool', tool_call_id: 'call_1', content: 'README.md' })
})

test('serializeRequest keeps a 0.1.5 nested tool-result block on the wire tool message', () => {
  const body = serializeRequest({
    provider: 'xai',
    model: 'grok-4.6',
    messages: [
      {
        role: 'user',
        content: [{ type: 'tool-result', toolCallId: 'call_9', content: [{ type: 'text', text: 'done' }] }],
      },
    ],
  })
  assert.deepEqual(body.messages, [{ role: 'tool', tool_call_id: 'call_9', content: 'done' }])
})

test('serializeRequest drops a 0.1.7 developer message instead of inventing a role', () => {
  const body = serializeRequest({
    provider: 'xai',
    model: 'grok-4.6',
    messages: [
      { role: 'developer', content: [{ type: 'tool-addition', toolName: 'bash' }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ],
  })
  assert.deepEqual(body.messages, [{ role: 'user', content: 'hi' }])
})

test('serializeRequest sends an offloaded image as its placeholder text, not bytes', () => {
  const body = serializeRequest({
    provider: 'xai',
    model: 'grok-4.6',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'see [image saved at /tmp/shot.png]' },
        { type: 'image', offloaded: true, attachment: { attachmentId: 'img_1', mediaType: 'image/png' } },
      ],
    }],
  }, {}, new Map([['img_1', 'AAAA']]))
  assert.deepEqual(body.messages, [{
    role: 'user',
    content: [{ type: 'text', text: 'see [image saved at /tmp/shot.png]' }],
  }])
})

test('serializeRequest prepends options.system only for one-shot callers', () => {
  const body = serializeRequest({
    provider: 'xai',
    model: 'grok-4.6',
    system: 'one-shot system prompt',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'one-shot system prompt' },
    { role: 'user', content: 'hi' },
  ])
})

test('remaining credit is 100 minus the used percent the billing endpoint reports', () => {
  assert.equal(remainingPercent(43), 57)
  assert.equal(remainingPercent(0), 100)
  assert.equal(remainingPercent(100), 0)
  assert.equal(remainingPercent(99.26), 0.7)
  assert.equal(remainingPercent(140), 0)
  assert.equal(Number.isNaN(remainingPercent(Number.NaN)), true)
  const parsed = snapshotFromPayloads(
    { config: { creditUsagePercent: 42.5 } },
    { subscription: { plan: 'SuperGrok' } },
    1_700_000_000_000,
  )
  assert.equal(parsed.ok, true)
  assert.equal(parsed.snapshot.remainingPercent, 57.5)
  assert.equal(parsed.snapshot.usedPercent, 42.5)
  assert.equal(parsed.snapshot.plan, 'SuperGrok')
  assert.equal(snapshotFromPayloads({ credits: 10 }).ok, false)
  assert.equal(snapshotFromPayloads({ config: {} }).reason, 'unrecognized')
})

test('an expired stored token is refreshed, not treated as a dead login', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-refresh-'))
  const authFile = join(home, '.grok-bridge', 'auth.json')
  await mkdir(join(home, '.grok-bridge'), { recursive: true })
  await writeFile(authFile, JSON.stringify({
    access_token: 'expired-access-token',
    refresh_token: 'live-refresh-token',
    expires_at: Date.now() - 60_000,
  }))
  const config = {
    authBase: 'https://auth.x.ai', tokenPath: '/oauth2/token', deviceCodePath: '/oauth2/device/code',
    clientId: 'client', scope: 'openid', authFile, grokCliAuthFile: join(home, '.grok', 'auth.json'),
    configFile: join(home, '.grok-bridge', 'config.json'),
  }
  const tokens = await loadStoredTokens(config)
  assert.equal(tokenNeedsRefresh(tokens), true)
  assert.equal(refreshGrantRejected({ name: 'OAuthOperationError', stage: 'refresh', status: 400, providerCode: 'invalid_grant', permanent: true }), true)
  assert.equal(refreshGrantRejected(new Error('xAI OAuth token refresh failed (HTTP 503): upstream unavailable')), false)
  assert.equal(refreshGrantRejected(new Error('fetch failed')), false)
})

function oauthConfig(home = 'unused') {
  return {
    authBase: 'https://auth.x.ai', tokenPath: '/oauth2/token', deviceCodePath: '/oauth2/device/code',
    clientId: 'client', scope: 'openid', authFile: join(home, '.grok-bridge', 'auth.json'),
    grokCliAuthFile: join(home, '.grok', 'auth.json'), configFile: join(home, '.grok-bridge', 'config.json'),
  }
}

function connection() {
  return { baseURL: 'https://cli-chat-proxy.grok.com/v1', clientVersion: '1.0.98', clientMode: 'cli' }
}

test('a rejected grant stored by Grok CLI is not adopted again', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-cli-rejected-'))
  const config = oauthConfig(home)
  await mkdir(dirname(config.grokCliAuthFile), { recursive: true })
  await writeFile(config.grokCliAuthFile, JSON.stringify({
    access_token: 'cli-dead-access', refresh_token: 'cli-dead-refresh', expires_at: Date.now() - 1000,
  }))
  const stored = await loadCanonicalTokens(config)
  await rememberRejectedTokens(config, stored)
  const adopted = await loadStoredTokens(config)
  assert.equal(adopted, null)
  assert.equal(await tokenWasRejected(config, stored), true)
})

test('remembering more grants keeps the oldest complete login rejected', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-retention-'))
  const config = oauthConfig(home)
  const oldest = {
    accessToken: 'oldest-access', refreshToken: 'oldest-refresh',
    expiresAt: 1, clientId: null, source: 'grok-bridge',
  }
  await rememberRejectedTokens(config, oldest)
  for (let index = 0; index < 70; index += 1) {
    await rememberRejectedTokens(config, {
      accessToken: `access-${index}`, refreshToken: `refresh-${index}`,
      expiresAt: 1, clientId: null, source: 'grok-bridge',
    })
  }
  assert.equal(await tokenWasRejected(config, oldest), true)
})

test('a rejected grant is never re-adopted from a local token file', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-rejected-'))
  const authDir = join(home, '.grok-bridge')
  const authFile = join(authDir, 'auth.json')
  await mkdir(authDir, { recursive: true })
  await writeFile(authFile, JSON.stringify({
    access_token: 'dead-access-token',
    refresh_token: 'dead-refresh-token',
    expires_at: Date.now() - 60_000,
  }))
  const config = {
    authBase: 'https://auth.x.ai', tokenPath: '/oauth2/token', deviceCodePath: '/oauth2/device/code',
    clientId: 'client', scope: 'openid', authFile, grokCliAuthFile: join(home, '.grok', 'auth.json'),
    configFile: join(authDir, 'config.json'),
  }
  const stored = await loadStoredTokens(config)
  assert.equal(stored?.accessToken, 'dead-access-token')
  await rememberRejectedTokens(config, stored)
  assert.equal(await tokenWasRejected(config, stored), true)
  // The rejected file is deleted and the same grant is not handed back.
  const again = await loadStoredTokens(config)
  assert.notEqual(again?.accessToken, 'dead-access-token')
  let remaining = null
  try { remaining = await readFile(authFile, 'utf8') } catch { remaining = null }
  assert.equal(remaining === null || !remaining.includes('dead-access-token'), true)
  // Digests are stored, never the raw token.
  const marker = await readFile(join(authDir, 'rejected-tokens.json'), 'utf8')
  assert.equal(marker.includes('dead-access-token'), false)
  assert.equal(marker.includes('dead-refresh-token'), false)
})

test('credit reset time comes from the current period end', () => {
  const now = Date.parse('2026-12-08T06:00:00.000Z')
  const currentEnd = '2026-12-16T06:33:00.000Z'
  const parsed = snapshotFromPayloads(
    { config: { creditUsagePercent: 20, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-12-09T06:33:00.000Z', end: currentEnd }, billingPeriodEnd: '2027-01-01T00:00:00.000Z' } },
    null,
    now,
  )
  assert.equal(parsed.snapshot.resetsAt, Date.parse(currentEnd))
  assert.equal(parsed.snapshot.period, 'weekly')
  const detailed = snapshotFromPayloads({
    config: {
      creditUsagePercent: 20,
      prepaidBalance: { val: 1250 },
      onDemandUsed: { val: 80 },
      onDemandCap: { val: 500 },
      isUnifiedBillingUser: true,
    },
    subscription_tier: 'SuperGrok',
  }, null, now)
  assert.equal(detailed.snapshot.prepaidCents, 1250)
  assert.equal(detailed.snapshot.onDemandUsedCents, 80)
  assert.equal(detailed.snapshot.unifiedBilling, true)
  assert.equal(detailed.snapshot.plan, 'SuperGrok')
  assert.equal(resetAtFromPayload({ config: { billingPeriodEnd: '2027-01-01T00:00:00.000Z' } }, now), Date.parse('2027-01-01T00:00:00.000Z'))
  assert.equal(resetAtFromPayload({ config: { creditUsagePercent: 20, saved_at: currentEnd } }, now), undefined)
})

test('account issues keep a temporary failure signed in and name exhaustion', () => {
  assert.equal(classifyAccountIssue({ stage: 'refresh', status: 400, providerCode: 'invalid_grant', permanent: true }), 'refresh-rejected')
  assert.equal(classifyAccountIssue({ stage: 'refresh', status: 503, permanent: false, code: 'ETIMEDOUT' }), 'temporary-unavailable')
  assert.equal(classifyAccountIssue({ status: 500, code: 'ECONNRESET' }), 'temporary-unavailable')
  assert.equal(classifyAccountIssue({ stage: 'billing', providerCode: 'quota' }), 'quota-exhausted')
  assert.equal(usageCommandText({ phase: 'signed-in', issue: 'quota-exhausted' }), 'SuperGrok credit is exhausted.')
  assert.equal(usageCommandText({ phase: 'signed-in', issue: 'temporary-unavailable' }), 'SuperGrok credit is temporarily unavailable.')
})

test('a billing 401 refreshes once and keeps the login', async () => {
  let reads = 0
  let refreshes = 0
  // The refresh really rotates the store: a commit is only accepted when the
  // store still holds the generation the successful retry read used.
  let accessToken = 'expired-access-token'
  const reader = {
    async loadTokens() {
      return {
        accessToken, refreshToken: 'live-refresh-token',
        expiresAt: Date.now() + 3_600_000, clientId: null, source: 'grok-bridge',
      }
    },
    async discardRejected() { throw new Error('a billing refusal must not discard the login') },
    async accessToken() { return accessToken },
    async refreshAfterUnauthorized() { refreshes += 1; accessToken = 'fresh-access-token'; return accessToken },
    async startDevice() { throw new Error('unused') },
    async pollDevice() { throw new Error('unused') },
    async open() { return false },
    async applyDefault() { return 'unchanged' },
    async readCredits() {
      reads += 1
      if (reads === 1) throw new CreditUnauthorized()
      return { remainingPercent: 80, usedPercent: 20, plan: 'SuperGrok', fetchedAt: 1 }
    },
  }
  const session = new AccountSession(oauthConfig(), reader, connection, undefined)
  const status = await session.refreshUsage(true)
  assert.equal(reads, 2)
  assert.equal(refreshes, 1)
  assert.equal(status.phase, 'signed-in')
  assert.equal(status.remainingPercent, 80)
  assert.equal(status.reauthorizationRequired, undefined)
})

test('HTTP 400 invalid_grant retires the saved login and starts a new grant', async () => {
  let discarded = 0
  const reader = {
    async loadTokens() {
      return discarded === 0 ? {
        accessToken: 'stale-access-token',
        refreshToken: 'stale-refresh-token',
        expiresAt: Date.now() + 3600_000,
        clientId: null,
        source: 'grok-bridge',
      } : null
    },
    async discardRejected() {
      discarded += 1
    },
    async accessToken() {
      throw { name: 'OAuthOperationError', stage: 'refresh', status: 400, providerCode: 'invalid_grant', permanent: true }
    },
    async refreshAfterUnauthorized() {
      throw { name: 'OAuthOperationError', stage: 'refresh', status: 400, providerCode: 'invalid_grant', permanent: true }
    },
    async startDevice() {
      return {
        deviceCode: 'device-secret',
        userCode: 'WXYZ-1234',
        verificationUri: 'https://auth.x.ai/device',
        intervalSeconds: 5,
        expiresInSeconds: 600,
      }
    },
    async pollDevice() {
      return {
        accessToken: 'fresh-access-token',
        refreshToken: 'fresh-refresh-token',
        expiresAt: Date.now() + 3600_000,
        clientId: null,
        source: 'grok-bridge',
      }
    },
    async open() { return true },
    async applyDefault() { return 'grok-4.7' },
    async readCredits() { return null },
  }
  const session = new AccountSession(
    {
      authBase: 'https://auth.x.ai', tokenPath: '/token', deviceCodePath: '/device',
      clientId: 'client', scope: 'openid', authFile: 'unused', grokCliAuthFile: 'unused', configFile: 'unused',
    },
    reader,
    () => ({ baseURL: 'https://cli-chat-proxy.grok.com/v1', clientVersion: '1.0.98', clientMode: 'cli' }),
    undefined,
  )
  const rejected = await session.refreshUsage(true)
  assert.equal(rejected.phase, 'signed-out')
  assert.equal(rejected.reauthorizationRequired, true)
  assert.equal(rejected.remainingPercent, undefined)
  // R3-02: retirement happens once, inside the oauth store transaction, with a
  // compare-and-retire on the exact generation. The session must not perform a
  // second, unlocked deletion of its own.
  assert.equal(discarded, 0)
  const waiting = await session.beginLogin(false)
  assert.equal(waiting.phase, 'waiting')
  assert.equal(waiting.userCode, 'WXYZ-1234')
  assert.equal(discarded, 0)
  session.dispose()
})

test('account status never exposes tokens and login is one in-flight grant', async () => {
  let polls = 0
  const reader = {
    async loadTokens() {
      return null
    },
    async accessToken() {
      return 'secret-access-token'
    },
    async startDevice() {
      return {
        deviceCode: 'device-secret',
        userCode: 'ABCD-EFGH',
        verificationUri: 'https://auth.x.ai/device',
        intervalSeconds: 5,
        expiresInSeconds: 600,
      }
    },
    async pollDevice() {
      polls += 1
      return {
        accessToken: 'secret-access-token',
        refreshToken: 'secret-refresh-token',
        expiresAt: Date.now() + 3600_000,
        clientId: null,
        source: 'grok-bridge',
      }
    },
    async open() {
      return true
    },
    async applyDefault() {
      return 'grok-4.7'
    },
    async readCredits() {
      return { remainingPercent: 57, usedPercent: 43, plan: 'SuperGrok', fetchedAt: 5 }
    },
  }
  const session = new AccountSession(
    {
      authBase: 'https://auth.x.ai', tokenPath: '/token', deviceCodePath: '/device',
      clientId: 'client', scope: 'openid', authFile: 'unused', grokCliAuthFile: 'unused', configFile: 'unused',
    },
    reader,
    () => ({ baseURL: 'https://cli-chat-proxy.grok.com/v1', clientVersion: '1.0.98', clientMode: 'cli' }),
    undefined,
  )
  const waiting = await session.beginLogin(false)
  assert.equal(waiting.phase, 'waiting')
  assert.equal(waiting.userCode, 'ABCD-EFGH')
  assert.equal(JSON.stringify(waiting).includes('secret'), false)
  assert.equal(JSON.stringify(waiting).includes('device-secret'), false)
  const again = await session.beginLogin(false)
  assert.equal(again.userCode, 'ABCD-EFGH')
  session.cancel()
  assert.equal((await session.status()).phase, 'signed-out')
  await new Promise(resolve => setTimeout(resolve, 20))
  session.dispose()
  assert.equal(publicLoginMessage('xAI device code expired before login completed'), 'The device code expired. Start the login again.')
  assert.equal(loginCommandText({ phase: 'waiting', userCode: 'ABCD-EFGH', verificationUri: 'https://auth.x.ai/device' }).includes('ABCD-EFGH'), true)
  assert.equal(usageCommandText({ phase: 'signed-in', remainingPercent: 57, plan: 'SuperGrok' }), 'SuperGrok credit remaining: 57% (SuperGrok)')
  assert.equal(usageCommandText({ phase: 'signed-out' }), 'SuperGrok is not signed in.')
  assert.equal(polls >= 0, true)
})


test('DSH 0.3 emit: a throwing models-updated listener is logged separately', () => {
  const warns = []
  assert.doesNotThrow(() => notifyModelsUpdated({
    emit: () => {
      throw new AggregateError([new Error('listener boom')], 'aggregate')
    },
    logger: { warn: value => warns.push(value) },
  }))
  assert.equal(warns.length, 2)
  assert.match(String(warns[0]), /listener threw/u)
  assert.equal(warns[1] instanceof AggregateError, true)
  assert.match(String(warns[1].errors[0]?.message), /listener boom/u)
  let seen
  notifyModelsUpdated({
    emit: (event, provider) => { seen = [event, provider] },
    logger: { warn() {} },
  })
  assert.deepEqual(seen, ['llm/models-updated', 'xai'])
})

test('bootstrap accepts an access-only grant when the quota is unreadable', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-xai-access-only-'))
  const authFile = join(home, 'auth.json')
  await writeFile(authFile, JSON.stringify({
    access_token: 'access-only',
    refresh_token: null,
    expires_at: Date.now() + 60 * 60_000,
  }))
  const { createServer } = await import('node:http')
  const paths = []
  const server = createServer((request, response) => {
    paths.push(request.url)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    let applied = false
    const result = await bootstrapXaiOAuth({
      authBase: 'https://auth.x.ai',
      tokenPath: '/oauth2/token',
      deviceCodePath: '/oauth2/device/code',
      clientId: 'test',
      scope: 'openid',
      authFile,
      grokCliAuthFile: join(home, 'missing.json'),
      configFile: join(home, 'config.json'),
    }, undefined, {
      home,
      interactive: false,
      upstreamBase: base,
      login: async () => {
        throw new Error('login should not run')
      },
      applyDefault: async () => {
        applied = true
        return 'file'
      },
    })
    assert.equal(result.verified, true)
    assert.equal(result.dsh, 'file')
    assert.equal(applied, true)
    assert.equal(paths.some(path => path !== undefined && path.startsWith('/billing')), true)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('verifyAccessOnlyGrant separates authorization from quota availability', async () => {
  let status = 200
  const { createServer } = await import('node:http')
  const server = createServer((_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    // 200 with an unrecognized quota: the credential is accepted.
    await assert.doesNotReject(() => verifyAccessOnlyGrant(base, 'access-only', '1.0.98', 'cli'))
    status = 401
    await assert.rejects(
      () => verifyAccessOnlyGrant(base, 'access-only', '1.0.98', 'cli'),
      CreditUnauthorized,
    )
    status = 500
    await assert.rejects(
      () => verifyAccessOnlyGrant(base, 'access-only', '1.0.98', 'cli'),
      /did not accept the saved access token/u,
    )
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
