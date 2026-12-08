/**
 * Plugin-start bootstrap: search the machine for a reusable SuperGrok token,
 * fall back to the xAI device-code login on a TTY, then point dsh at Grok.
 */
import type { Context } from '@deepseek-ai/cordis'
import { canPromptLogin, loginDisabledByEnv, loginPrefersVisual, runDeviceLogin } from './login-flow.js'
import { runVisualDeviceLogin } from './onboarding.js'
import { loadStoredTokens, refreshStoredTokens, tokenFreshness } from './oauth.js'
import { isPermanentRefreshRejection } from './errors.js'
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
    if (freshness === 'usable') {
      verified = true
    } else if (freshness === 'refresh-due') {
      // An unknown expiry with a refresh token is verified by a bounded
      // refresh; only the server's answer counts as evidence.
      try {
        tokens = await refreshStoredTokens(config)
        verified = true
        log.info(`llm-xai-oauth: refreshed the saved SuperGrok token from ${tokens.source}`)
      } catch (error: unknown) {
        if (isPermanentRefreshRejection(error)) {
          tokens = null
          log.warn('llm-xai-oauth: the saved SuperGrok login can no longer be refreshed; starting a new sign-in')
        } else {
          log.warn('llm-xai-oauth: could not verify the saved SuperGrok token; keeping it for the next attempt')
          log.warn(error)
          return {
            tokens,
            searched: true,
            loggedIn: false,
            dsh: 'skipped',
            needsAuthorization: false,
            reason: 'the saved SuperGrok token could not be verified; retry when the network is available',
          }
        }
      }
    } else {
      // `expired-unrefreshable`, or an unknown expiry with no refresh token: a
      // local file is not proof, so this machine needs a new authorization.
      log.warn(`llm-xai-oauth: the saved SuperGrok token is ${freshness}; starting a new sign-in`)
      tokens = null
    }
  }
  if (verified && tokens !== null) {
    log.info(`llm-xai-oauth: reused SuperGrok token from ${tokens.source}`)
    const dsh = await writeDshDefault(ctx, false, options.applyDefault, log)
    return { tokens, searched: true, loggedIn: false, dsh }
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
    return { tokens: null, searched: true, loggedIn: false, dsh: 'skipped', reason, needsAuthorization: true }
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
  return { tokens: logged, searched: true, loggedIn: true, dsh }
}
