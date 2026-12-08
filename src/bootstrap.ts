/**
 * Plugin-start bootstrap: search the machine for a reusable SuperGrok token,
 * fall back to the xAI device-code login on a TTY, then point dsh at Grok.
 */
import type { Context } from '@deepseek-ai/cordis'
import { searchLocalTokens } from './discover.js'
import { canPromptLogin, loginDisabledByEnv, loginPrefersVisual, runDeviceLogin } from './login-flow.js'
import { runVisualDeviceLogin } from './onboarding.js'
import { adoptTokens, discardRejectedTokens, loadCanonicalTokens, refreshGrantRejected, refreshStoredTokens, tokenFreshness, tokenWasRejected } from './oauth.js'
import type { OAuthConfig, StoredTokens } from './oauth.js'

export interface BootstrapResult {
  tokens: StoredTokens | null
  searched: boolean
  loggedIn: boolean
  dsh: 'service' | 'file' | 'unchanged' | 'skipped'
  reason?: string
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
  // Search only the canonical files plus the caller's bounded home search, and
  // skip any grant the server already rejected: a token left by an older
  // version must not be adopted again after it was removed.
  let tokens = await loadCanonicalTokens(config)
  if (tokens !== null && await tokenWasRejected(config, tokens)) {
    await discardRejectedTokens(config, tokens)
    tokens = null
  }
  if (tokens === null) {
    const discovered = await searchLocalTokens(config, options.home, candidate => tokenWasRejected(config, candidate))
    if (discovered !== null && !await tokenWasRejected(config, discovered)) {
      try {
        tokens = await adoptTokens(config, discovered)
        log.info(`llm-xai-oauth: adopted SuperGrok token from ${discovered.path}`)
      } catch {
        tokens = discovered
        log.warn(`llm-xai-oauth: found a token at ${discovered.path} but could not copy it to ${config.authFile}`)
      }
    }
  }
  if (tokens !== null) {
    // A token left by an older version may be long expired. Give it the normal
    // refresh path first: only a refresh the server rejects means the saved
    // login is dead and the machine needs a new authorization. An unknown
    // expiry is verified the same way, because reusing it unchecked is what
    // hid the sign-in button behind a dead session.
    if (tokenFreshness(tokens) === 'refresh-due' || tokenFreshness(tokens) === 'unverified') {
      try {
        tokens = await refreshStoredTokens(config)
        log.info(`llm-xai-oauth: refreshed the saved SuperGrok token from ${tokens.source}`)
      } catch (error: unknown) {
        if (refreshGrantRejected(error)) {
          tokens = null
          log.warn('llm-xai-oauth: the saved SuperGrok login can no longer be refreshed; starting a new sign-in')
          tokens = null
        } else {
          log.warn('llm-xai-oauth: could not refresh the saved SuperGrok token; keeping it for the next attempt')
          log.warn(error)
        }
      }
    }
  }
  if (tokens !== null && tokenFreshness(tokens) !== 'expired-unrefreshable') {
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
    return { tokens: null, searched: true, loggedIn: false, dsh: 'skipped', reason }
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
