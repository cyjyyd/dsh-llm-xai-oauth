#!/usr/bin/env node
/**
 * Strict Host verification + packed real-entry smoke for one pinned Host.
 *
 * Usage:
 *   node scripts/ci-strict-host.mjs --version <0.3.0-rc.4|0.3.0-rc.5|0.4.0-rc.1|0.4.0-rc.2> \
 *     --host-dir <installed strict Host dir> [--plugin-tgz <tgz>] [--json-out <file>]
 *
 * Checks (no compatibility exemptions anywhere):
 *  - installed Host identity: exact version, root package.json SHA-256, lock
 *    integrity, every @deepseek-ai/dsh* package exact version, single
 *    @deepseek-ai/cordis@4.2.1, single schemastery;
 *  - real installed Host evaluatePluginCompatibility() admits the declared
 *    support list plus rc.5/0.3.0 and rejects unverified/alpha versions;
 *  - npm pack candidate (or supplied tgz), install into an isolated profile,
 *    verify every packed file byte-for-byte, no profile Cordis copy, no
 *    compatibility exemptions;
 *  - --dump-config contains the plugin bundle;
 *  - packed real Host headless cold-start smoke against a loopback-only mock
 *    (delayed /models declaring api_backend=responses) under a network guard.
 *
 * No real credential, login or external model request is used.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import http from 'node:http'
import process from 'node:process'
import {
  HOST_PINS,
  PRIOR_CANDIDATE_ARCHIVE_PINS,
  PUBLISHED_ARCHIVE_PINS,
  historicalCandidatePinProblem,
} from './ci-install-host.mjs'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const GUARD = join(REPO_ROOT, 'scripts', 'ci-network-guard.cjs')
const NODE = process.execPath
const IS_WIN = process.platform === 'win32'
const PRIOR_RELEASES = [
  '0.2.1-rc.2', '0.2.1-rc.5',
  '0.2.2-rc.1', '0.2.2-rc.3', '0.2.2-rc.5',
  '0.3.0-rc.1', '0.3.0-rc.3', '0.3.0-rc.4',
]
const VERIFIED_RELEASES = [...PRIOR_RELEASES, '0.3.0-rc.5', '0.4.0-rc.1', '0.4.0-rc.2'].sort()
const ADMITTED_VERSIONS = [
  '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4', '0.2.1-rc.5',
  '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.4', '0.2.2-rc.5',
  '0.3.0-rc.1', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.0', '0.4.0-rc.1', '0.4.0-rc.2',
]
const REJECTED_VERSIONS = [
  '0.1.5-rc.3', '0.1.7-rc.2', '0.2.0-rc.2', '0.2.1-rc.1', '0.2.1-alpha.5',
  '0.2.2-alpha.3', '0.2.3-rc.1', '0.3.1-rc.1', '0.4.0-alpha.1', '0.4.0', '0.4.1',
]
const LICENSE_SHA256 = 'b3f6965611adca5d0259a542200cd12ecae6f49902a32ceea4d4e6ba01d2acdc'
// Immutable historical record: MITNC-1.0 bytes carried by published 0.6.1 and the
// prior pre-license 0.6.2 candidate. Active gate only accepts LICENSE_SHA256.
const HISTORICAL_MITNC_10_LICENSE_SHA256 = '3604cc73ccb1f5f316f94df35fef7adb4b4f8b73faa94071f18368139a474101'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key.startsWith('--')) { out[key.slice(2)] = argv[i + 1]; i += 1 }
  }
  return out
}
const sha256 = buf => createHash('sha256').update(buf).digest('hex')
const sha1 = buf => createHash('sha1').update(buf).digest('hex')
const sri = buf => `sha512-${createHash('sha512').update(buf).digest('base64')}`
const sha256File = file => sha256(readFileSync(file))

function readTarGz(file) {
  const buf = (() => {
    const raw = readFileSync(file)
    if (raw[0] === 0x1f && raw[1] === 0x8b) return gunzipSync(raw)
    return raw
  })()
  const files = new Map()
  let off = 0
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512)
    if (header.every(byte => byte === 0)) break
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/su, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/su, '')
    const sizeText = header.subarray(124, 136).toString('utf8').replace(/\0.*$/su, '').trim()
    const size = Number.parseInt(sizeText || '0', 8)
    const type = String.fromCharCode(header[156] || 48)
    const full = prefix ? `${prefix}/${name}` : name
    const dataStart = off + 512
    if (type === '0' || type === '\0') files.set(full, sha256(buf.subarray(dataStart, dataStart + size)))
    off = dataStart + Math.ceil(size / 512) * 512
  }
  return files
}

function listFiles(root, base = root, out = new Map()) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) listFiles(full, base, out)
    else if (entry.isFile()) out.set(relative(base, full).split(sep).join('/'), sha256(readFileSync(full)))
  }
  return out
}
function scanDeepseekPackages(nodeModulesDir, found = []) {
  let entries
  try { entries = readdirSync(nodeModulesDir, { withFileTypes: true }) } catch { return found }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const entryPath = join(nodeModulesDir, entry.name)
    if (entry.name.startsWith('@')) {
      let scoped = []
      try { scoped = readdirSync(entryPath, { withFileTypes: true }) } catch { continue }
      for (const child of scoped) {
        if (!child.isDirectory() && !child.isSymbolicLink()) continue
        const pkgDir = join(entryPath, child.name)
        const pkgJson = join(pkgDir, 'package.json')
        if (existsSync(pkgJson)) {
          try {
            const pkg = JSON.parse(readFileSync(pkgJson, 'utf8'))
            if (typeof pkg.name === 'string' && pkg.name.startsWith('@deepseek-ai')) found.push({ name: pkg.name, version: pkg.version, path: pkgDir })
          } catch { /* ignore */ }
        }
        scanDeepseekPackages(join(pkgDir, 'node_modules'), found)
      }
    } else {
      scanDeepseekPackages(join(entryPath, 'node_modules'), found)
    }
  }
  return found
}
function findCordisDirs(root, out = []) {
  let entries
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const full = join(root, entry.name)
    if (entry.name === 'cordis' && basename(dirname(full)) === '@deepseek-ai') out.push(full)
    findCordisDirs(full, out)
  }
  return out
}
function contentText(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(item => typeof item === 'string' ? item : item?.text ?? item?.content ?? '').join('')
  return value?.text ?? ''
}
function cleanBaseEnv(home, dshHome, tmp) {
  const env = { ...process.env }
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY', 'NO_PROXY', 'no_proxy']) delete env[key]
  Object.assign(env, {
    HOME: home, USERPROFILE: home,
    DSH_HOME: dshHome,
    TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state'),
    DSH_XAI_OAUTH_NO_LOGIN: '1', GROK_BRIDGE_NO_BROWSER: '1', DSH_TUI_NO_UPDATE_CHECK: '1',
    LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
  })
  return env
}
function runNode(args, { cwd, env, timeout = 120_000 }) {
  return new Promise(resolve => {
    const child = spawn(NODE, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, 1500).unref()
    }, timeout)
    child.on('error', error => {
      clearTimeout(timer)
      resolve({ code: null, signal: null, error: String(error), timedOut, stdout, stderr })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal: signal ?? null, error: timedOut ? 'ETIMEDOUT' : null, timedOut, stdout, stderr })
    })
  })
}
function npmPack() {
  const packDir = mkdtempSync(join(tmpdir(), 'oauth-ci-pack-'))
  const result = spawnSync('npm', ['pack', '--json', '--pack-destination', packDir], {
    cwd: REPO_ROOT, encoding: 'utf8', shell: IS_WIN, timeout: 180_000,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm pack exited ${result.status}: ${result.stderr}`)
  let parsed
  try {
    const start = result.stdout.indexOf('[')
    parsed = JSON.parse(result.stdout.slice(start))
  } catch (error) {
    throw new Error(`cannot parse npm pack --json output: ${error.message}\n${result.stdout}`)
  }
  const tgz = join(packDir, parsed[0].filename)
  return { tgz, packDir }
}
function createMock(portRef, { apiBackend = 'responses', delayMs = 400, chatText = 'CI_STRICT_CHAT_OK', responseText = 'CI_STRICT_PROBE_OK' } = {}) {
  const events = []
  const bodiesDir = join(portRef.tmp, 'smoke-bodies')
  mkdirSync(bodiesDir, { recursive: true })
  let seq = 0
  const record = row => { seq += 1; events.push({ ts: new Date().toISOString(), seq, ...row }) }
  const sendJson = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)) }
  const sendSse = (res, frames) => {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    for (const frame of frames) res.write(`data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`)
    res.end()
  }
  let modelsReleasedAt = null
  const releaseModels = (res) => {
    modelsReleasedAt = Date.now()
    record({ event: 'models_release', ts: new Date(modelsReleasedAt).toISOString() })
    const model = {
      id: 'grok-4.7', model: 'grok-4.7', name: 'Grok 4.7', context_window: 256000, max_output_tokens: 64000,
      reasoning_effort: 'high', reasoning_efforts: [{ id: 'off' }, { id: 'low' }, { id: 'medium' }, { id: 'high', default: true }, { id: 'xhigh' }],
      ...(apiBackend === 'responses' ? { api_backend: 'responses' } : {}),
    }
    sendJson(res, 200, { data: [model] })
  }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      let body
      try { body = raw === '' ? undefined : JSON.parse(raw) } catch { body = undefined }
      if (req.method === 'GET' && url.pathname === '/v1/billing') {
        record({ event: 'request', method: 'GET', path: `/v1/billing${url.search}`, response: 'billing' })
        sendJson(res, 200, { config: { creditUsagePercent: 10 }, currentPeriod: { type: 'weekly', end: new Date(Date.now() + 6e6).toISOString() } })
        return
      }
      if (req.method === 'GET' && url.pathname === '/v1/user') {
        record({ event: 'request', method: 'GET', path: `/v1/user${url.search}`, response: 'user' })
        sendJson(res, 200, { subscriptionTier: 'SuperGrok' })
        return
      }
      if (url.pathname.startsWith('/oauth')) {
        record({ event: 'request', method: req.method, path: url.pathname, response: 'oauth_mock' })
        sendJson(res, 400, { error: 'invalid_grant' })
        return
      }
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        record({ event: 'request', method: 'GET', path: url.pathname, response: delayMs > 0 ? 'models_delayed' : 'models', delayMs, declaredApiBackend: apiBackend ?? null })
        if (delayMs > 0) setTimeout(() => releaseModels(res), delayMs)
        else releaseModels(res)
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/responses') {
        const input = Array.isArray(body?.input) ? body.input : []
        const systemText = input.filter(item => item?.type === 'message' && item.role === 'system').map(item => contentText(item.content)).join('\n')
        const isTitle = /Create a concise title/iu.test(systemText) || input.some(item => /Create a concise title/iu.test(contentText(item?.content)))
        const text = isTitle ? 'CI_STRICT_PROBE_TITLE' : responseText
        record({ event: 'request', method: 'POST', path: url.pathname, response: isTitle ? 'title' : 'probe_answer', bodyShape: { hasInput: Array.isArray(body?.input), hasMessages: Array.isArray(body?.messages), model: body?.model, stream: body?.stream, inputLength: input.length } })
        writeFileSync(join(bodiesDir, `probe-${seq + 1}.json`), `${JSON.stringify(body, null, 2)}\n`)
        sendSse(res, [
          { type: 'response.output_text.delta', output_index: 0, delta: text },
          { type: 'response.completed', response: { id: `resp_probe_${seq}`, model: 'grok-4.7', status: 'completed', output: [{ type: 'message', id: 'msg_probe', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
        ])
        return
      }
      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const messages = Array.isArray(body?.messages) ? body.messages : []
        const systemText = messages.filter(item => item?.role === 'system').map(item => contentText(item.content)).join('\n')
        const isTitle = /Create a concise title/iu.test(systemText) || messages.some(item => /Create a concise title/iu.test(contentText(item?.content)))
        const text = isTitle ? 'CI_STRICT_CHAT_TITLE' : chatText
        record({ event: 'request', method: 'POST', path: url.pathname, response: isTitle ? 'title' : 'probe_answer', bodyShape: { hasMessages: Array.isArray(body?.messages), hasInput: Array.isArray(body?.input), model: body?.model, stream: body?.stream, messagesLength: messages.length } })
        writeFileSync(join(bodiesDir, `probe-${seq + 1}.json`), `${JSON.stringify(body, null, 2)}\n`)
        const id = `chatcmpl_probe_${seq}`
        const created = Math.floor(Date.now() / 1e3)
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'grok-4.7', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'grok-4.7', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 24, completion_tokens: 6, total_tokens: 30 } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      record({ event: 'request', method: req.method, path: url.pathname, response: 'not_found' })
      sendJson(res, 404, { error: { message: `no route ${req.method} ${url.pathname}` } })
    })
  })
  return { server, events, getModelsReleasedAt: () => modelsReleasedAt, delayMs }
}
const args = parseArgs(process.argv.slice(2))
const version = args.version
const pin = HOST_PINS[version]
if (!pin) { console.error(`unsupported Host version: ${version}`); process.exit(2) }
if (!args['host-dir']) { console.error('--host-dir is required'); process.exit(2) }
const hostDir = resolve(args['host-dir'])
const tempRoot = mkdtempSync(join(tmpdir(), 'oauth-ci-strict-'))
const problems = []
const result = { status: 'FAIL', timestamp: new Date().toISOString(), requestedHostVersion: version, hostDir, platform: process.platform, node: process.version }
let mock = null
let packed = null
try {
  // 1. Host identity and package family
  const hostModules = join(hostDir, 'node_modules')
  const hostPkgPath = join(hostModules, '@deepseek-ai', 'dsh', 'package.json')
  if (!existsSync(hostPkgPath)) throw new Error(`missing Host package at ${hostPkgPath}`)
  const hostPkg = JSON.parse(readFileSync(hostPkgPath, 'utf8'))
  const hostPkgSha = sha256File(hostPkgPath)
  const lockPath = join(hostDir, 'package-lock.json')
  const lockEntry = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')).packages?.['node_modules/@deepseek-ai/dsh'] : undefined
  if (hostPkg.version !== version) problems.push(`host version ${hostPkg.version} != ${version}`)
  if (hostPkgSha !== pin.pkgSha256) problems.push(`host package.json sha256 ${hostPkgSha} != ${pin.pkgSha256}`)
  if (lockEntry?.integrity !== pin.integrity) problems.push(`host lock integrity ${lockEntry?.integrity} != ${pin.integrity}`)
  const packages = scanDeepseekPackages(hostModules)
  const dshFamily = packages.filter(pkg => pkg.name === '@deepseek-ai/dsh' || pkg.name.startsWith('@deepseek-ai/dsh-'))
  const badFamily = dshFamily.filter(pkg => pkg.version !== version)
  if (badFamily.length > 0) problems.push(`non-exact dsh family packages: ${badFamily.slice(0, 5).map(p => `${p.name}@${p.version}`).join(', ')}`)
  if (dshFamily.length < 350) problems.push(`dsh family package count unexpectedly low: ${dshFamily.length}`)
  const isRc040 = version === '0.4.0-rc.1' || version === '0.4.0-rc.2'
  const expectedCordis = isRc040 ? '4.3.0' : '4.2.1'
  const expectedSchemastery = isRc040 ? '3.21.0' : '3.20.1'
  const cordisCopies = packages.filter(pkg => pkg.name === '@deepseek-ai/cordis')
  if (cordisCopies.length !== 1 || cordisCopies[0].version !== expectedCordis) problems.push(`cordis copies must be single ${expectedCordis}: ${cordisCopies.map(p => `${p.version}@${p.path}`).join(', ')}`)
  const schemasteryCopies = packages.filter(pkg => pkg.name === '@deepseek-ai/schemastery')
  if (schemasteryCopies.length !== 1 || schemasteryCopies[0].version !== expectedSchemastery) problems.push(`schemastery copies must be single ${expectedSchemastery}, got ${schemasteryCopies.map(p => `${p.version}@${p.path}`).join(', ') || '(none)'}`)
  const cordisDirs = findCordisDirs(hostModules)
  if (cordisDirs.length !== 1) problems.push(`cordis package dirs expected 1, got ${cordisDirs.length}`)
  const hostExtras = {}
  if (isRc040) {
    const cosmokitCopies = packages.filter(pkg => pkg.name === '@deepseek-ai/cosmokit')
    if (cosmokitCopies.length !== 1 || cosmokitCopies[0].version !== '1.11.0') problems.push(`cosmokit copies must be single 1.11.0: ${cosmokitCopies.map(p => `${p.version}@${p.path}`).join(', ')}`)
    const piAiPkg = join(hostModules, '@earendil-works', 'pi-ai', 'package.json')
    const piAiVersion = existsSync(piAiPkg) ? JSON.parse(readFileSync(piAiPkg, 'utf8')).version : null
    if (piAiVersion !== '1.12.0') problems.push(`pi-ai version must be 1.12.0, got ${piAiVersion}`)
    hostExtras.cosmokitCopies = cosmokitCopies.map(p => ({ version: p.version, path: p.path }))
    hostExtras.piAiVersion = piAiVersion
  }
  result.host = {
    version: hostPkg.version,
    packageJsonSha256: hostPkgSha,
    expectedPackageJsonSha256: pin.pkgSha256,
    lockIntegrity: lockEntry?.integrity ?? null,
    expectedIntegrity: pin.integrity,
    dshFamilyPackageCount: dshFamily.length,
    deepseekPackageCount: packages.length,
    expectedCordis,
    expectedSchemastery,
    cordisCopies: cordisCopies.map(p => ({ version: p.version, path: p.path })),
    schemasteryCopies: schemasteryCopies.map(p => ({ version: p.version, path: p.path })),
    cordisDirCount: cordisDirs.length,
    ...hostExtras,
  }

  // 2. Manifest declaration and real installed Host gate (no exemptions)
  const manifestPath = join(REPO_ROOT, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  result.manifestVersion = manifest.version
  const releases = manifest.dsh?.compatibility?.dshReleases ?? {}
  const releaseKeys = Object.keys(releases).sort()
  if (JSON.stringify(releaseKeys) !== JSON.stringify(VERIFIED_RELEASES)) problems.push(`manifest dshReleases keys ${JSON.stringify(releaseKeys)} != ${JSON.stringify(VERIFIED_RELEASES)}`)
  if (releases['0.3.0-rc.5'] !== 'compatible') problems.push('manifest does not explicitly declare 0.3.0-rc.5 compatible')
  if (releases['0.4.0-rc.1'] !== 'compatible') problems.push('manifest does not explicitly declare 0.4.0-rc.1 compatible')
  if (releases['0.4.0-rc.2'] !== 'compatible') problems.push('manifest does not explicitly declare 0.4.0-rc.2 compatible')
  if (releases['0.4.0-alpha.1'] !== undefined) problems.push('alpha must not be declared')
  if (typeof manifest.dsh?.compatibility?.dsh !== 'string' || manifest.dsh.compatibility.dsh.length === 0) problems.push('manifest compatibility.dsh is empty')
  const dshPeers = Object.keys(manifest.peerDependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/dsh-'))
  if (dshPeers.length !== 5) problems.push(`manifest must keep exactly 5 @deepseek-ai/dsh-* peers, got ${dshPeers.length}`)
  for (const name of dshPeers) {
    if (manifest.peerDependencies[name] !== manifest.dsh?.compatibility?.dsh) problems.push(`manifest peer ${name} does not match compatibility.dsh`)
  }
  if (manifest.peerDependencies?.['@deepseek-ai/cordis'] !== '^4.0.1') problems.push(`manifest Cordis peer must remain ^4.0.1, got ${manifest.peerDependencies?.['@deepseek-ai/cordis']}`)
  const bootEntry = join(hostModules, '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')
  const { evaluatePluginCompatibility } = await import(pathToFileURL(bootEntry).href)
  if (typeof evaluatePluginCompatibility !== 'function') throw new Error('installed Host dsh-app-boot has no gate')
  const gateProblems = []
  for (const candidateVersion of ADMITTED_VERSIONS) {
    const issue = evaluatePluginCompatibility(manifest, {}, candidateVersion)
    if (issue !== undefined) gateProblems.push(`admitted ${candidateVersion} rejected: ${JSON.stringify(issue)}`)
  }
  for (const candidateVersion of REJECTED_VERSIONS) {
    const issue = evaluatePluginCompatibility(manifest, {}, candidateVersion)
    if (issue === undefined) gateProblems.push(`rejected ${candidateVersion} admitted`)
    else if (issue.exempted !== false) gateProblems.push(`rejected ${candidateVersion} exempted=${issue.exempted}`)
  }
  const defaultRuntimeIssue = evaluatePluginCompatibility(manifest, {})
  if (defaultRuntimeIssue !== undefined) gateProblems.push(`default runtime ${version} rejected: ${JSON.stringify(defaultRuntimeIssue)}`)
  problems.push(...gateProblems)
  result.gate = {
    implementedBy: bootEntry,
    admittedVersions: ADMITTED_VERSIONS,
    rejectedVersions: REJECTED_VERSIONS,
    defaultRuntimeAdmitted: defaultRuntimeIssue === undefined,
    exemptedAlwaysFalse: gateProblems.length === 0,
    problems: gateProblems,
  }
  result.manifestReleases = releaseKeys
  result.publishedArchivePins = PUBLISHED_ARCHIVE_PINS
  result.priorCandidateArchivePins = PRIOR_CANDIDATE_ARCHIVE_PINS

  // 3. Pack + install into isolated profile + file-by-file verification
  if (args['plugin-tgz']) packed = { tgz: resolve(args['plugin-tgz']), packDir: null }
  else packed = npmPack()
  const tgzBuf = readFileSync(packed.tgz)
  const tarFiles = readTarGz(packed.tgz)
  const packSha = sha256(tgzBuf)
  const licenseHash = tarFiles.get('package/LICENSE')
  if (licenseHash !== LICENSE_SHA256) problems.push(`pack LICENSE sha256 ${licenseHash} != ${LICENSE_SHA256}`)
  if (licenseHash === HISTORICAL_MITNC_10_LICENSE_SHA256) problems.push('pack LICENSE is the historical MITNC-1.0 digest')
  const badPaths = [...tarFiles.keys()].filter(path => /^package\/(?:tests|scripts|\.github|\.git|\.tmp)\//u.test(path))
  if (badPaths.length > 0) problems.push(`pack contains forbidden paths: ${badPaths.slice(0, 5).join(', ')}`)
  if (tarFiles.size !== 75) problems.push(`pack file count ${tarFiles.size} != 75`)
  const expectedPluginSha256 = args['expected-plugin-sha256'] ?? null
  const sha256MatchesExpected = expectedPluginSha256 === null ? null : packSha === expectedPluginSha256
  if (expectedPluginSha256 !== null && !sha256MatchesExpected) {
    throw new Error(`pack sha256 ${packSha} != expected ${expectedPluginSha256}; refusing to install or smoke an unbound tarball`)
  }
  const historicalProblem = historicalCandidatePinProblem(expectedPluginSha256, manifest.version)
  if (historicalProblem !== null) throw new Error(historicalProblem)
  result.pack = {
    bytes: tgzBuf.length, files: tarFiles.size, sha256: packSha, sha1: sha1(tgzBuf), sri: sri(tgzBuf),
    licenseSha256: licenseHash,
    privatePathHits: badPaths.length,
    filenameVersionCheck: basename(packed.tgz).includes(manifest.version),
    expectedSha256: expectedPluginSha256,
    sha256MatchesExpected,
  }
  if (basename(packed.tgz) !== `dsh-llm-xai-oauth-${manifest.version}.tgz`) problems.push(`pack filename ${basename(packed.tgz)} does not match manifest version ${manifest.version}`)
  const installRoot = join(tempRoot, 'install-home')
  const installHome = join(installRoot, 'home')
  const installDshHome = join(installRoot, 'dsh-home')
  const installTmp = join(installRoot, 'tmp')
  for (const d of [installHome, installDshHome, installTmp, join(installHome, '.config'), join(installHome, '.cache'), join(installHome, '.local', 'share'), join(installHome, '.local', 'state'), join(installHome, '.grok-bridge')]) mkdirSync(d, { recursive: true })
  const hostBin = join(hostModules, '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const tgzCopy = join(installRoot, 'plugin.tgz')
  writeFileSync(tgzCopy, tgzBuf)
  const installEnv = cleanBaseEnv(installHome, installDshHome, installTmp)
  // Real strict Host plugin installation: the installed Host plugin manager
  // (pnpm) resolves every peer; no --force, --legacy-peer-deps or version exemption.
  const installResult = await runNode([hostBin, 'plugin', '--profile', 'headless', 'add', tgzCopy], {
    cwd: installRoot, env: installEnv, timeout: 180_000,
  })
  const installLog = `${installResult.stdout ?? ''}${installResult.stderr ?? ''}`
  if (installResult.code !== 0) problems.push(`strict dsh plugin add exited ${installResult.code}: ${installLog.slice(0, 1200)}`)
  if (/--force|--legacy-peer-deps|--allow-version/iu.test(installLog)) problems.push('strict install log records a peer/version bypass')
  const profilesRoot = join(installDshHome, 'profiles')
  const profileRoot = join(profilesRoot, 'headless')
  const profileManifestPath = join(profileRoot, 'package.json')
  const profileManifest = existsSync(profileManifestPath) ? JSON.parse(readFileSync(profileManifestPath, 'utf8')) : null
  if (profileManifest === null) problems.push('strict install did not create the headless profile manifest')
  const installedDir = join(profileRoot, 'node_modules', 'dsh-llm-xai-oauth')
  const installedFiles = existsSync(installedDir) ? listFiles(installedDir) : new Map()
  const onlyTgz = [...tarFiles.keys()].filter(key => !installedFiles.has(key.replace(/^package\//u, '')))
  const onlyInstalled = [...installedFiles.keys()].filter(key => !tarFiles.has(`package/${key}`))
  const mismatches = [...tarFiles.keys()].filter(key => installedFiles.has(key.replace(/^package\//u, '')) && installedFiles.get(key.replace(/^package\//u, '')) !== tarFiles.get(key))
  if (onlyTgz.length || onlyInstalled.length || mismatches.length) problems.push(`packed file mismatch: onlyTgz=${onlyTgz.length} onlyInstalled=${onlyInstalled.length} mismatches=${mismatches.length}`)
  const profileCordisDirs = existsSync(profileRoot) ? findCordisDirs(join(profileRoot, 'node_modules')) : []
  if (profileCordisDirs.length !== 0) problems.push(`profile has ${profileCordisDirs.length} Cordis package copy/copies`)
  const installedPkg = existsSync(join(installedDir, 'package.json')) ? JSON.parse(readFileSync(join(installedDir, 'package.json'), 'utf8')) : null
  if (installedPkg?.version !== manifest.version) problems.push(`installed plugin version ${installedPkg?.version} != ${manifest.version}`)
  const profileManifestDependency = profileManifest?.dependencies?.['dsh-llm-xai-oauth'] ?? null
  if (typeof profileManifestDependency !== 'string' || !profileManifestDependency.startsWith('file:')) problems.push(`profile dependency must record the local tgz, got ${JSON.stringify(profileManifestDependency)}`)
  const profileBundles = profileManifest?.dsh?.profile?.bundles ?? []
  if (!profileBundles.includes('dsh-llm-xai-oauth')) problems.push(`profile bundles omit dsh-llm-xai-oauth: ${JSON.stringify(profileBundles)}`)
  result.packedInstall = {
    packFilename: basename(packed.tgz),
    tgzFiles: tarFiles.size,
    installedFiles: installedFiles.size,
    onlyTgz: onlyTgz.length,
    onlyInstalled: onlyInstalled.length,
    mismatches: mismatches.length,
    profileCordisPackageDirs: profileCordisDirs.length,
    installedPluginVersion: installedPkg?.version ?? null,
    compatibilityFilePresent: existsSync(join(profileRoot, 'compatibility.json')),
    installCommand: [NODE, hostBin, 'plugin', '--profile', 'headless', 'add', tgzCopy],
    installExitCode: installResult.code,
    installLogTail: installLog.slice(-1200),
    profileManifestDependency,
    profileBundles,
  }
  if (existsSync(join(profileRoot, 'compatibility.json'))) problems.push('profile carries a compatibility exemptions file')

  // 4. --dump-config on a fresh profile copy
  const dumpHome = join(tempRoot, 'dump-home')
  const dumpDshHome = join(dumpHome, '.dsh')
  cpSync(profilesRoot, join(dumpDshHome, 'profiles'), { recursive: true })
  const dumpEnv = cleanBaseEnv(join(dumpHome, 'user'), dumpDshHome, join(dumpHome, 'tmp'))
  for (const d of [dumpEnv.HOME, dumpEnv.DSH_HOME, dumpEnv.TMPDIR, join(dumpEnv.HOME, '.config'), join(dumpEnv.HOME, '.cache'), join(dumpEnv.HOME, '.local', 'share'), join(dumpEnv.HOME, '.local', 'state'), join(dumpEnv.HOME, '.grok-bridge')]) mkdirSync(d, { recursive: true })
  const dumpRun = await runNode([hostBin, '--profile', 'headless', '--dump-config'], { cwd: tempRoot, env: dumpEnv, timeout: 60_000 })
  const dumpHasBundle = dumpRun.stdout.includes('# == dsh-llm-xai-oauth')
  const dumpHasPlugin = dumpRun.stdout.includes('- id: llm-xai-oauth')
  if (dumpRun.code !== 0 || !dumpHasBundle || !dumpHasPlugin) problems.push(`dump-config failed code=${dumpRun.code} hasBundle=${dumpHasBundle} hasPlugin=${dumpHasPlugin}`)
  result.dumpConfig = { exitCode: dumpRun.code, hasBundle: dumpHasBundle, hasPlugin: dumpHasPlugin, stderrBytes: Buffer.byteLength(dumpRun.stderr), stderr: dumpRun.stderr.slice(0, 500) }

  // 4b. Minimal real TUI and Web profile composition (settings surface boundary)
  result.profiles = []
  for (const profileName of ['tui', 'web']) {
    const pRoot = join(tempRoot, `profile-${profileName}`)
    const pHome = join(pRoot, 'home')
    const pDsh = join(pRoot, 'dsh')
    const pTmp = join(pRoot, 'tmp')
    for (const d of [pHome, pDsh, pTmp, join(pHome, '.config'), join(pHome, '.cache'), join(pHome, '.local', 'share'), join(pHome, '.local', 'state'), join(pHome, '.grok-bridge')]) mkdirSync(d, { recursive: true })
    const pEnv = cleanBaseEnv(pHome, pDsh, pTmp)
    const pInstall = await runNode([hostBin, 'plugin', '--profile', profileName, 'add', tgzCopy], { cwd: pRoot, env: pEnv, timeout: 180_000 })
    const pLog = `${pInstall.stdout ?? ''}${pInstall.stderr ?? ''}`
    if (pInstall.code !== 0) problems.push(`${profileName} strict dsh plugin add exited ${pInstall.code}: ${pLog.slice(0, 800)}`)
    if (/--force|--legacy-peer-deps|--allow-version/iu.test(pLog)) problems.push(`${profileName} strict install log records a peer/version bypass`)
    const pManifestPath = join(pDsh, 'profiles', profileName, 'package.json')
    const pManifest = existsSync(pManifestPath) ? JSON.parse(readFileSync(pManifestPath, 'utf8')) : null
    if (pManifest === null) problems.push(`${profileName} profile manifest missing after strict install`)
    const pBundles = pManifest?.dsh?.profile?.bundles ?? []
    if (!pBundles.includes('dsh-llm-xai-oauth')) problems.push(`${profileName} profile bundles omit dsh-llm-xai-oauth: ${JSON.stringify(pBundles)}`)
    const pDump = await runNode([hostBin, '--profile', profileName, '--dump-config'], { cwd: pRoot, env: pEnv, timeout: 60_000 })
    const pText = pDump.stdout ?? ''
    const pHasBundle = pText.includes('# == dsh-llm-xai-oauth')
    const pHasPlugin = pText.includes('- id: llm-xai-oauth')
    const pHasWebSettingsClient = pText.includes('dsh-client-ui-settings-models')
    if (pDump.code !== 0 || !pHasBundle || !pHasPlugin) problems.push(`${profileName} dump-config failed code=${pDump.code} hasBundle=${pHasBundle} hasPlugin=${pHasPlugin}`)
    if (profileName === 'web' && !pHasWebSettingsClient) problems.push('web profile dump-config lacks the settings-models client injection')
    result.profiles.push({
      name: profileName,
      installExitCode: pInstall.code,
      installLogTail: pLog.slice(-800),
      profileBundles: pBundles,
      dumpExitCode: pDump.code,
      hasBundle: pHasBundle,
      hasPlugin: pHasPlugin,
      hasWebSettingsClient: pHasWebSettingsClient,
      dumpStderrBytes: Buffer.byteLength(pDump.stderr ?? ''),
    })
  }

  // 5. Packed real Host headless smokes against a loopback-only API mock:
  // default Chat and capability-aware Responses both use the same packed
  // candidate and loopback-only synthetic fixture.
  const smokeCases = [
    { label: 'chat', apiBackend: null, delayMs: 0, expectedPath: '/v1/chat/completions', expectedToken: 'CI_STRICT_CHAT_OK', task: 'Reply with CI_STRICT_CHAT_OK', expectDelayed: false },
    { label: 'responses', apiBackend: 'responses', delayMs: 400, expectedPath: '/v1/responses', expectedToken: 'CI_STRICT_PROBE_OK', task: 'Reply with CI_STRICT_PROBE_OK', expectDelayed: true },
  ]
  result.smokes = []
  for (const smokeCase of smokeCases) {
    const smokeRoot = join(tempRoot, `smoke-${smokeCase.label}`)
    const home = join(smokeRoot, 'home')
    const dshHome = join(smokeRoot, 'dsh-home')
    const cwd = join(smokeRoot, 'cwd')
    const tmp = join(smokeRoot, 'tmp')
    for (const d of [home, dshHome, cwd, tmp, join(home, '.config'), join(home, '.cache'), join(home, '.local', 'share'), join(home, '.local', 'state'), join(home, '.grok-bridge')]) mkdirSync(d, { recursive: true })
    cpSync(profilesRoot, join(dshHome, 'profiles'), { recursive: true })
    writeFileSync(join(home, '.grok-bridge', 'auth.json'), `${JSON.stringify({
      access_token: 'synthetic-ci-strict-probe-access-not-real', refresh_token: null,
      expires_at: Date.now() + 3_600_000, token_type: 'Bearer',
    }, null, 2)}\n`, { mode: 0o600 })
    mock = createMock({ tmp }, { apiBackend: smokeCase.apiBackend, delayMs: smokeCase.delayMs })
    await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
    const port = mock.server.address().port
    const patchPath = join(smokeRoot, 'patch.yml')
    writeFileSync(patchPath, `# strict packed candidate smoke overlay (no apiBackend field)\n- id: agent-default-model\n  config:\n    provider: xai\n    model: grok-4.7\n    reasoningEffort: high\n- id: llm-xai-oauth\n  config:\n    baseURL: http://127.0.0.1:${port}/v1\n    clientVersion: 1.0.98\n    clientMode: cli\n    reasoningEffort: high\n    models:\n      - id: grok-4.7\n        name: Grok 4.7\n        contextWindow: 256000\n        maxTokens: 64000\n        reasoningEfforts:\n          - off\n          - low\n          - medium\n          - high\n          - xhigh\n`)
    const guardLog = join(smokeRoot, 'guard.log')
    const smokeEnv = cleanBaseEnv(home, dshHome, tmp)
    Object.assign(smokeEnv, {
      GROK_UPSTREAM_BASE: `http://127.0.0.1:${port}/v1`,
      GROK_OAUTH_BASE: `http://127.0.0.1:${port}/oauth`,
      GROK_OAUTH_TOKEN_PATH: '/oauth2/token',
      GROK_OAUTH_DEVICE_PATH: '/oauth2/device/code',
      CI_NET_GUARD_LOG: guardLog,
      NODE_OPTIONS: `--require ${GUARD.split(sep).join('/')}`,
    })
    const smokeRun = await runNode([hostBin, '--profile', 'headless', '--patch', patchPath, '--json', smokeCase.task], { cwd, env: smokeEnv, timeout: 150_000 })
    const mockEvents = [...mock.events]
    const mockModelsReleasedAt = mock.getModelsReleasedAt()
    const mockDelayMs = mock.delayMs
    await new Promise(resolve => setTimeout(resolve, 200))
    mock.server.closeAllConnections?.()
    await new Promise(resolve => mock.server.close(resolve))
    mock = null
    const parsed = []
    for (const line of smokeRun.stdout.split('\n').filter(Boolean)) { try { parsed.push(JSON.parse(line)) } catch { /* diagnostics */ } }
    const final = parsed.filter(event => event.type === 'final').at(-1)
    const stepUsages = parsed.filter(event => event.type === 'status' && event.phase === 'step_end').map(event => ({ turn: event.turn, step: event.step, usage: event.usage }))
    const events = mockEvents
    const modelRequests = events.filter(e => e.event === 'request' && e.path === '/v1/models')
    const responsePosts = events.filter(e => e.event === 'request' && e.method === 'POST' && e.path === '/v1/responses')
    const chatPosts = events.filter(e => e.event === 'request' && e.method === 'POST' && e.path === '/v1/chat/completions')
    const mainResponsePosts = responsePosts.filter(e => e.response !== 'title')
    const mainChatPosts = chatPosts.filter(e => e.response !== 'title')
    const mainPosts = smokeCase.expectedPath === '/v1/chat/completions' ? mainChatPosts : mainResponsePosts
    const firstMain = mainPosts[0]
    const firstAfterRelease = firstMain !== undefined && mockModelsReleasedAt !== null && Date.parse(firstMain.ts) >= mockModelsReleasedAt
    const guardEntries = existsSync(guardLog) ? readFileSync(guardLog, 'utf8').split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return { kind: 'unparsable' } } }) : []
    const guardBlocked = guardEntries.filter(entry => entry.blocked === true)
    const smokeProblems = []
    if (smokeRun.code !== 0) smokeProblems.push(`Host exit ${smokeRun.code}${smokeRun.error ? ` (${smokeRun.error})` : ''}`)
    if (typeof final?.text !== 'string' || !final.text.includes(smokeCase.expectedToken)) smokeProblems.push('visible probe token missing')
    if (smokeCase.expectedPath === '/v1/chat/completions') {
      if (responsePosts.length !== 0) smokeProblems.push(`expected 0 Responses POST, got ${responsePosts.length}`)
      if (mainChatPosts.length !== 1) smokeProblems.push(`expected 1 main Chat POST, got ${mainChatPosts.length}`)
      if (!chatPosts.every(p => p.bodyShape?.hasMessages && !p.bodyShape?.hasInput)) smokeProblems.push('Chat POST body shape must be messages-only')
    } else {
      if (chatPosts.length !== 0) smokeProblems.push(`expected 0 Chat POST, got ${chatPosts.length}`)
      if (mainResponsePosts.length < 1) smokeProblems.push('no main Responses POST')
      if (!responsePosts.every(p => p.bodyShape?.hasInput && !p.bodyShape?.hasMessages)) smokeProblems.push('Responses POST body shape not input-only')
    }
    if (modelRequests.length !== 1) smokeProblems.push(`models GET count ${modelRequests.length} != 1`)
    if (smokeCase.expectDelayed && !firstAfterRelease) smokeProblems.push('first main POST happened before delayed /models release')
    if (!smokeCase.expectDelayed && mockModelsReleasedAt === null) smokeProblems.push('models catalog was not released for the Chat path')
    if (guardBlocked.length !== 0) smokeProblems.push(`network guard blocked ${guardBlocked.length} non-loopback request(s)`)
    if (smokeRun.stderr.trim().length > 0 && smokeRun.code !== 0) smokeProblems.push(`stderr: ${smokeRun.stderr.slice(0, 400)}`)
    problems.push(...smokeProblems.map(message => `smoke[${smokeCase.label}]: ${message}`))
    const smokeResult = {
      label: smokeCase.label,
      expectedPath: smokeCase.expectedPath,
      command: [NODE, hostBin, '--profile', 'headless', '--patch', patchPath, '--json', smokeCase.task],
      exitCode: smokeRun.code, signal: smokeRun.signal, error: smokeRun.error, timedOut: smokeRun.timedOut === true,
      finalText: typeof final?.text === 'string' ? final.text : null,
      installedPluginVersion: installedPkg?.version ?? null,
      modelsRequestCount: modelRequests.length, modelsDelayMs: mockDelayMs,
      modelsReleasedAt: mockModelsReleasedAt === null ? null : new Date(mockModelsReleasedAt).toISOString(),
      responsePostCount: responsePosts.length, mainResponsePostCount: mainResponsePosts.length,
      chatPostCount: chatPosts.length, mainChatPostCount: mainChatPosts.length,
      firstMainPostAfterModelsRelease: firstAfterRelease,
      firstMainPostShape: firstMain?.bodyShape ?? null,
      stepUsages,
      guardEntries: guardEntries.length, guardBlocked: guardBlocked.length,
      stderr: smokeRun.stderr.slice(0, 1200),
      problems: smokeProblems,
    }
    if (smokeRun.code === 0 && typeof final?.text === 'string' && final.text.includes(smokeCase.expectedToken) && smokeRun.stderr.trim().length > 0) {
      smokeResult.stderrBytes = Buffer.byteLength(smokeRun.stderr)
    }
    result.smokes.push(smokeResult)
  }
  result.problems = problems
  result.status = problems.length === 0 ? 'PASS' : 'FAIL'
} catch (error) {
  problems.push(`exception: ${error?.stack ?? error}`)
  result.problems = problems
  result.status = 'FAIL'
  result.error = String(error?.stack ?? error)
} finally {
  if (mock) { try { mock.server.closeAllConnections?.(); mock.server.close() } catch { /* ignore */ } }
  try { rmSync(tempRoot, { recursive: true, force: true }) } catch { /* ignore */ }
  if (packed?.packDir) { try { rmSync(packed.packDir, { recursive: true, force: true }) } catch { /* ignore */ } }
}
result.cleanup = { tempRemoved: !existsSync(tempRoot), packTempRemoved: packed?.packDir ? !existsSync(packed.packDir) : true }
if (args['json-out']) {
  const outPath = resolve(args['json-out'])
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`)
}
console.log(JSON.stringify(result, null, 2))
process.exitCode = result.status === 'PASS' ? 0 : 1
