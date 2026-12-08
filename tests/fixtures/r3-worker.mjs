/**
 * Child process used by tests/integrity-r3.test.mjs.
 *
 * Each mode drives the real public API in its own OS process, so the parent can
 * observe actual cross-process lock contention instead of two calls inside one
 * process. Nothing here is test-only: it calls the same functions the plugin
 * and the CLI call.
 */
import { pollDeviceAuth, refreshStoredTokens, rememberRejectedTokens } from '../../lib/oauth.js'

const mode = process.env.R3_MODE
const config = JSON.parse(process.env.R3_CONFIG)

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function finish(code) {
  process.exitCode = code
  // A referenced timer keeps the process alive long enough for the pipe to
  // flush; undici may otherwise hold the exit.
  setTimeout(() => process.exit(code), 40)
}

function describeError(error) {
  return {
    ok: false,
    name: error?.name,
    message: error?.message,
    stage: error?.stage,
    status: error?.status,
    providerCode: error?.providerCode,
    permanent: error?.permanent,
    providerRetryAfterMs: error?.providerRetryAfterMs,
  }
}

try {
  if (mode === 'refresh') {
    emit({ ok: true, phase: 'started', pid: process.pid })
    const tokens = await refreshStoredTokens(config, { force: process.env.R3_FORCE === '1' })
    emit({
      ok: true,
      phase: 'done',
      pid: process.pid,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      clientId: tokens.clientId,
      source: tokens.source,
    })
    finish(0)
  } else if (mode === 'login') {
    emit({ ok: true, phase: 'started', pid: process.pid })
    const tokens = await pollDeviceAuth(config, JSON.parse(process.env.R3_DEVICE))
    emit({ ok: true, phase: 'done', pid: process.pid, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken })
    finish(0)
  } else if (mode === 'remember') {
    await rememberRejectedTokens(config, JSON.parse(process.env.R3_TOKENS))
    emit({ ok: true, phase: 'done', pid: process.pid })
    finish(0)
  } else {
    throw new Error(`unknown R3_MODE: ${String(mode)}`)
  }
} catch (error) {
  emit(describeError(error))
  finish(1)
}
