/**
 * Plugin-start bootstrap: search the machine for a reusable SuperGrok token,
 * verify it against the authorization server, fall back to the xAI device-code
 * login on a TTY, then point dsh at Grok.
 */
import type { Context } from '@deepseek-ai/cordis'
import { canPromptLogin, loginDisabledByEnv, loginPrefersVisual, runDeviceLogin } from './login-flow.js'
import { runVisualDeviceLogin } from './onboarding.js'
import { DEFAULT_CLIENT_MODE, DEFAULT_CLIENT_VERSION, DEFAULT_UPSTREAM_BASE, loadStoredTokens, refreshStoredTokens, tokenFreshness } from './oauth.js'
import { isPermanentRefreshRejection } from './errors.js'
import { CreditUnauthorized, readCreditSnapshot } from './account.js'
import { homedir } from 'node:os'
import type { OAuthConfig, StoredTokens } from './oauth.js'

export interface BootstrapResult {
  tokens: StoredTokens | null
  searched: boolean
  loggedIn: boolean
  dsh: 'service' | 'file' | 'unchanged' | 'skipped'
  reason?: string
  /** The saved grant cannot be reused; the caller must authorize again. */
  needsAuthorization?: boolean
  /** Server evidence exists for the returned tokens (refresh, device grant, or an injected check). */
  verified: boolean
}

export interface BootstrapOptions {
  login?: (config: OAuthConfig) => Promise<StoredTokens>
  applyDefault?: (
    ctx: Context | undefined,
    force: boolean,
  ) => Promise<'service' | 'file' | 'unchanged'>
  interactive?: boolean
  /** Force the visual guide on or off instead of following the platform. */
  visual?: boolean
  /** Override the home directory used for the bounded local token search. */
  home?: string
  /**
   * Server-side proof that the saved grant still works. Defaults to one bounded
   * refresh, which is the only check available without the plugin's connection.
   * A thrown error means "no evidence"; a permanent rejection means "new login".
   */
  verify?: (tokens: StoredTokens) => Promise<void>
  /** Endpoint used by the default access-only check (defaults to the plugin's). */
  upstreamBase?: string
}

function loggerOf(ctx: Context | undefined): { info: (message: string) => void; warn: (message: unknown) => void } {
  if (ctx !== undefined) return ctx.logger
  return {
    info(message: string): void {
      process.stderr.write(`${message}\n`)
    },
    warn(message: unknown): void {
      process.stderr.write(`${String(message)}\n`)
    },
  }
}

async function writeDshDefault(
  ctx: Context | undefined,
  force: boolean,
  applyDefault: BootstrapOptions['applyDefault'],
  log: { warn: (message: unknown) => void },
): Promise<'service' | 'file' | 'unchanged' | 'skipped'> {
  const writer = applyDefault ?? (async (pluginCtx, shouldForce) => {
    const { applyDshDefaultModel, defaultModelSelection } = await import('./dsh-defaults.js')
    return applyDshDefaultModel(
      pluginCtx,
      defaultModelSelection(),
      { onlyIfUnset: !shouldForce },
    )
  })
  try {
    return await writer(ctx, force)
  } catch (error: unknown) {
    log.warn('llm-xai-oauth: writing dsh agent-default-model failed')
    log.warn(error)
    return 'skipped'
  }
}

export async function bootstrapXaiOAuth(
  config: OAuthConfig,
  ctx?: Context,
  options: BootstrapOptions = {},
): Promise<BootstrapResult> {
  const log = loggerOf(ctx)
  // `loadStoredTokens` retires a rejected canonical grant inside the store
  // transaction and keeps searching, so a rejected file cannot mask a valid
  // later candidate and the same dead grant is never adopted twice.
  let tokens = await loadStoredTokens(config, options.home ?? homedir())
  let verified = false
  if (tokens !== null) {
    const freshness = tokenFreshness(tokens)
    if (freshness === 'expired-unrefreshable' || freshness === 'unverified') {
      // No usable grant and no way to ask the server: a local file is not proof.
      log.warn(`llm-xai-oauth: the saved SuperGrok token is ${freshness}; starting a new sign-in`)
      tokens = null
    } else {
      // Local freshness (`usable`) is not server evidence. One bounded check is
      // required before this machine may reuse the grant or switch defaults.
      const verify = options.verify ?? (async (candidate: StoredTokens) => {
        if (candidate.refreshToken !== null) {
          await refreshStoredTokens(config, { force: true })
          return
        }
        // An access-only grant cannot be refreshed. Prove it with one bounded
        // authenticated read instead of treating the missing grant as a
        // network failure, which would reject a perfectly valid token.
        const snapshot = await readCreditSnapshot(
          options.upstreamBase ?? DEFAULT_UPSTREAM_BASE,
          candidate.accessToken,
          DEFAULT_CLIENT_VERSION,
          DEFAULT_CLIENT_MODE,
        )
        if (snapshot === null) throw new Error('the xAI endpoint did not confirm the saved access token')
      })
      try {
        await verify(tokens)
        verified = true
        const refreshed = await loadStoredTokens(config)
        if (refreshed !== null) tokens = refreshed
        log.info(`llm-xai-oauth: verified the saved SuperGrok token from ${tokens.source}`)
      } catch (error: unknown) {
        if (isPermanentRefreshRejection(error)) {
          tokens = null
          log.warn('llm-xai-oauth: the saved SuperGrok login can no longer be refreshed; starting a new sign-in')
        } else if (error instanceof CreditUnauthorized) {
          // An explicit refusal is not a network failure: the grant is kept but
          // the caller must report that a new authorization is required.
          log.warn('llm-xai-oauth: the saved SuperGrok token was refused; a new authorization is required')
          return {
            tokens,
            searched: true,
            loggedIn: false,
            dsh: 'skipped',
            verified: false,
            needsAuthorization: true,
            reason: 'the saved SuperGrok token was refused; run login --force to authorize again',
          }
        } else {
          log.warn('llm-xai-oauth: could not verify the saved SuperGrok token; keeping it for the next attempt')
          log.warn(error)
          return {
            tokens,
            searched: true,
            loggedIn: false,
            dsh: 'skipped',
            verified: false,
            needsAuthorization: false,
            reason: 'the saved SuperGrok token could not be verified; retry when the network is available',
          }
        }
      }
    }
  }
  if (verified && tokens !== null) {
    log.info(`llm-xai-oauth: reused SuperGrok token from ${tokens.source}`)
    const dsh = await writeDshDefault(ctx, false, options.applyDefault, log)
    return { tokens, searched: true, loggedIn: false, dsh, verified: true }
  }

  const visual = loginPrefersVisual({ visual: options.visual })
  // The visual guide needs no TTY: it is how the Windows desktop client, which
  // attaches no console, completes a first-run login.
  const interactive = options.interactive ?? ((canPromptLogin() || visual) && !loginDisabledByEnv())
  if (!interactive) {
    const reason = loginDisabledByEnv()
      ? 'DSH_XAI_OAUTH_NO_LOGIN is set; skipped the device-code login'
      : 'no reusable SuperGrok token on this machine and no TTY for device login'
    log.warn(`llm-xai-oauth: ${reason}`)
    return { tokens: null, searched: true, loggedIn: false, dsh: 'skipped', reason, needsAuthorization: true, verified: false }
  }

  log.info(visual
    ? 'llm-xai-oauth: no reusable token found; opening the Grok sign-in guide'
    : 'llm-xai-oauth: no reusable token found; starting xAI device login')
  const login = options.login ?? (visual
    ? (oauth: OAuthConfig) => runVisualDeviceLogin(oauth)
    : (oauth: OAuthConfig) => runDeviceLogin(oauth))
  const logged = await login(config)
  const dsh = await writeDshDefault(ctx, true, options.applyDefault, log)
  const { defaultModelSelection } = await import('./dsh-defaults.js')
  const selection = defaultModelSelection()
  log.info(`llm-xai-oauth: SuperGrok login complete; dsh default model set to ${selection.provider} / ${selection.model}`)
  return { tokens: logged, searched: true, loggedIn: true, dsh, verified: true }
}
