# dsh-llm-xai-oauth

[![npm](https://img.shields.io/npm/v/dsh-llm-xai-oauth?style=flat-square&color=4b6fff)](https://www.npmjs.com/package/dsh-llm-xai-oauth)
[![npm downloads](https://img.shields.io/npm/dm/dsh-llm-xai-oauth?style=flat-square)](https://www.npmjs.com/package/dsh-llm-xai-oauth)
[![CI](https://github.com/cyjyyd/dsh-llm-xai-oauth/actions/workflows/ci.yml/badge.svg)](https://github.com/cyjyyd/dsh-llm-xai-oauth/actions/workflows/ci.yml)
[![dshfind](https://dshfind.com/api/badge/cyjyyd/dsh-llm-xai-oauth)](https://dshfind.com/en/plugins/cyjyyd/dsh-llm-xai-oauth?ref=badge)

You already pay for SuperGrok / X Premium. This plugin puts that subscription
into DeepSeek Harness as a live `xai` route: `grok-4.7`, device-code login,
token refresh that does not depend on a TUI being open. No xAI API key.

Works in **headless**, **web**, and any terminal profile. The SSH TUI
[dsh-ssh-tui](https://github.com/cyjyyd/dsh-ssh-tui) can sit on top; it is not
required.

中文：[README.zh.md](README.zh.md)

Listed on [dshfind](https://dshfind.com/en/plugins/cyjyyd/dsh-llm-xai-oauth):

[![dshfind](https://dshfind.com/api/card/cyjyyd/dsh-llm-xai-oauth?lang=en)](https://dshfind.com/en/plugins/cyjyyd/dsh-llm-xai-oauth?ref=badge)

Install from **npm** (do not use the GitHub source unless you are developing):

```bash
dsh plugin --profile headless add dsh-llm-xai-oauth@latest
npx dsh-llm-xai-oauth login
npx dsh-llm-xai-oauth daemon --install
dsh --profile headless --provider xai --model grok-4.7
```

Swap `headless` for `web` or `tui`. **Updates must use `@latest`.** A bare
`add dsh-llm-xai-oauth` keeps whatever version pnpm already pinned.

## Three facts that matter

1. **This is subscription OAuth, not an API key.** After install, dsh talks to `https://cli-chat-proxy.grok.com` with the access token in `~/.grok-bridge/auth.json`.
2. **The access token lasts about an hour.** While dsh is running, the plugin refreshes five minutes before expiry and again on HTTP 401. If dsh is not running, that refresh does not happen.
3. **So you need a refresher that is not the dsh process.** Use `dsh-llm-xai-oauth daemon`. Do not expect the TUI or a headless one-shot to keep the token alive overnight.

`/usage` returning 401, then chat also 401, almost always means: the token expired and nothing was refreshing it.

## Setup in five minutes

You need Node.js ≥ 22.19 on the 0.2.x line; DSH `0.3.0` requires Node.js `^24.22.3 || >=26.13.1`. Install the DeepSeek Harness CLI (`npm i -g @deepseek-ai/dsh`).
Supported on `0.2.1-rc.2` through `0.2.1-rc.5`, on `0.2.2-rc.1`, `0.2.2-rc.3` and `0.2.2-rc.5`, and on `0.3.0-rc.1`, `0.3.0-rc.3`, `0.3.0-rc.4`, `0.3.0-rc.5` and the exact `0.4.0-rc.1` / `0.4.0-rc.2` candidate targets — the 0.2.2 line is what the
Windows and macOS desktop builds shipped before 0.3.0. dsh `0.2.0` and every `0.1.x` release have been dropped: their settings API and message shapes are gone upstream.
Prereleases of a supported line that were never verified are rejected. See the
[compatibility audit](https://github.com/cyjyyd/dsh-llm-xai-oauth/blob/main/docs/compatibility-audit-0.2.2-rc.1.md), the 0.5.0 release notes for the `0.3.0-rc.1` validation, the 0.5.1 release notes for the `0.3.0-rc.3` validation, and the 0.6.0 release notes for the `0.3.0-rc.4` and `0.3.0-rc.5` validations ([English](docs/release-notes-0.6.0.md), [中文](docs/release-notes-0.6.0.zh.md)).

Published stable is `0.6.1`; this `0.6.2` candidate (unpublished) adds the exact `0.4.0-rc.2` Host target while retaining `0.4.0-rc.1`, without widening to any other `0.4.x`. The `0.6.2` candidate keeps Chat Completions as the default unless a trusted catalog entry explicitly declares `api_backend: "responses"`; Chat usage percentages are normalized as inclusive or split totals, and contradictory or malformed usage is rejected. These paths are verified with local synthetic fixtures and loopback mocks only — not real xAI wire, subscription-billing, or native Grok Build equivalence. `0.4.0-alpha.1` is not supported; the native Grok CLI is not a version gate for this plugin.

### 1. Add the plugin to a profile

```bash
dsh plugin --profile headless add dsh-llm-xai-oauth@latest
dsh plugin --profile web add dsh-llm-xai-oauth@latest
dsh plugin --profile tui add dsh-llm-xai-oauth@latest
```

Confirm the bundle landed (`id: llm-xai-oauth`). Without that line, `/model` will not have a live SuperGrok route:

```bash
dsh --profile headless --dump-config | grep llm-xai-oauth
```

A local checkout is for development. Prefer npm; a bare `github:` install is what outdated directories still suggest, and pnpm ≥ 10 will refuse its `prepare` script until you allow builds.

### 2. Log in once (from a machine that can open a browser)

If grok-bridge or the official Grok CLI already left `~/.grok-bridge/auth.json` or `~/.grok/auth.json` on this machine, **this step reuses it and does not open a browser**.

Otherwise, from a terminal that can open `auth.x.ai`:

```bash
npx dsh-llm-xai-oauth login
# force a new device-code even when a token already exists:
npx dsh-llm-xai-oauth login --force
```

The CLI prints a URL and a user code. Authorize SuperGrok / X Premium in the browser. On success it writes:

- token: `~/.grok-bridge/auth.json` (`0600`)
- dsh default model: `$DSH_HOME/settings.yaml` `agent-default-model` → `xai` / `grok-4.7`  
  (if that section is already `xai`, your grok model and effort are left alone)

Headless / CI hosts without a TTY skip the prompt. Set `DSH_XAI_OAUTH_NO_LOGIN=1` to skip it even on a TTY.

### Desktop and Web: sign in from Settings

Desktop and Web render the same page, so the steps are the same. After installing and restarting:

1. Open the account menu at the lower left, then **Settings → Models**. A separate **SuperGrok** card sits at the bottom of the model list. It is not inside **Add model provider**.
2. While signed out, choose **Sign in to SuperGrok**. This only requests a device code and shows the user code and verification address on the card. It does **not** open a browser.
3. Choose **Open authorization page** and confirm SuperGrok / X Premium at xAI. The card then reads *Signed in · remaining xx%*.
4. Return to any conversation. Under the composer, beside the context meter, the **SuperGrok remaining credit** bar appears. Green means plenty remains, yellow means about half is used, and red means it is nearly exhausted.

![SuperGrok sign-in card at the bottom of Models settings](https://raw.githubusercontent.com/cyjyyd/dsh-llm-xai-oauth/3d7fbb076a331e7dd556f639205bb9e17a5b2a7d/docs/desktop-models.png)

![SuperGrok remaining-credit bar under the composer](https://raw.githubusercontent.com/cyjyyd/dsh-llm-xai-oauth/3d7fbb076a331e7dd556f639205bb9e17a5b2a7d/docs/desktop-quota.png)

The screenshots are from Desktop 0.2.2. Web uses the same Settings → Models page and the same composer dock.

Install it in the profile that owns the window:

| Surface | Install |
| --- | --- |
| Desktop | Open **Plugins**, add `dsh-llm-xai-oauth`, then restart Desktop. Do not hand-edit the profile `package.json`. |
| Web | `dsh plugin --profile web add dsh-llm-xai-oauth@latest`, restart Web, then open **Settings → Models**. |

The token is still written only to `~/.grok-bridge/auth.json` on this machine. The credit bar appears under the composer only while the current session selects the `xai` route, and only then asks the local Host for status about once a minute (every 30 seconds after 80% of the credit is used, every 2 seconds while a code is waiting). The payload is the phase, user code, verification URL, and remaining percent only — **never** the access or refresh token. `/xai-login` and `/xai-usage` do the same thing from a session. They are for a person; the model cannot call them.

### Account state across Models and the composer

Both surfaces view one account snapshot per page. A login, cancel, or terminal
refresh started in **Settings → Models** reaches the composer capsule
immediately, and a capsule action reaches the card, without waiting for the
other surface's own 60/300 s timer. While both are mounted they share one poll
loop, so the provider cadence does not increase: 2 s while a device code is
waiting, 60 s normally, and 300 s when the current billing period ends in the
future. Synchronization is per page (one browser client); cross-tab,
cross-window, and server push are not provided.

The credit endpoint is unofficial. When it cannot be read, both the settings card and the composer say credit is temporarily unavailable, and chat keeps working. Without a GUI, the CLI login below still works. On Desktop and Web, use the card above instead. `npx dsh-llm-xai-oauth login` installs its own dependencies; do not run this CLI by hand from the profile `node_modules`, because a profile does not install the host packages.

### Windows: standalone visual guide

The Windows desktop build ships no console, so a terminal-only login would print its device code where nobody can read it. On `win32` the plugin serves a local page instead, opens it in the default browser, and completes the same device-code grant there:

- the device code, a copy button, and an **Open the authorization page** button;
- live status that flips to *connected* the moment xAI hands back tokens, with no manual refresh;
- light and dark themes, matching the DeepSeek Harness desktop client.

The guide stays up until the page has painted the final state and acknowledged it (5 s cap), so a successful authorization is always visible before the port closes. If the browser cannot be launched — a spawn failure or a blocked default browser — the button says so inline and the authorization URL is announced on stderr, instead of reporting a success that never happened.

The page is served from `127.0.0.1` on an ephemeral port under a random 128-bit path, so no other local process can read the pending code. It pulls in no external asset and needs no network beyond the xAI endpoints.

Force it on any platform, or suppress it:

```bash
npx dsh-llm-xai-oauth login --ui    # serve the guide even on Linux/macOS
GROK_BRIDGE_NO_BROWSER=1 npx dsh-llm-xai-oauth login   # never launch a browser
```

When no browser can be launched, the guide's URL is printed to stderr so you can open it yourself.

Check remaining lifetime:

```bash
npx dsh-llm-xai-oauth status
```

### 3. Keep the token fresh (this is not dsh)

Access tokens are short. A TUI, headless job, or cron that starts after expiry will read a dead token; `/usage` and chat then 401.

**Recommended: a user systemd unit**

```bash
npx dsh-llm-xai-oauth daemon --install
```

That writes `~/.config/systemd/user/dsh-llm-xai-oauth.service` and `enable --now`. The process re-reads `auth.json` about once a minute and refreshes five minutes before expiry. dsh does not need to be running.

No systemd, or you do not want a user unit:

```bash
# foreground
npx dsh-llm-xai-oauth daemon

# or cron every 20 minutes (no-op while the token is still valid)
*/20 * * * * npx --yes dsh-llm-xai-oauth refresh >/tmp/dsh-xai-refresh.log 2>&1
```

Remove the user unit:

```bash
npx dsh-llm-xai-oauth daemon --uninstall
```

Refresh once by hand:

```bash
npx dsh-llm-xai-oauth refresh
npx dsh-llm-xai-oauth refresh --force
```

### 4. Run one SuperGrok turn

```bash
grep -A3 agent-default-model ~/.dsh/settings.yaml

dsh --profile tui --provider xai --model grok-4.7
dsh --profile headless "Reply with exactly: xai-harness-ok. Do not use tools."
```

In [dsh-ssh-tui](https://github.com/cyjyyd/dsh-ssh-tui): `/model` picks Grok; `/usage` reads the SuperGrok weekly remaining quota. The TUI now refreshes a due token before `/usage`, and on 401 it force-refreshes once and retries. **That covers “I opened the TUI just as the token expired”. It does not cover “the machine slept overnight with no refresher”.** Step 3 is that refresher.

## Switching models later

```yaml
# $DSH_HOME/settings.yaml
agent-default-model:
  provider: xai
  model: grok-4.7
  reasoningEffort: high
```

Or pass `--provider` / `--model`, or use `/model` in the TUI. At startup the plugin calls `GET {baseURL}/models` with the current token; `/model` prefers that live catalog (currently `grok-4.7` with xhigh, `grok-4.5` up to high). The static fallback still lists `grok-4.3`.

In the `0.6.0` candidate, the adapter follows each model's trusted catalog `api_backend`: `responses` selects `POST /v1/responses` and replays encrypted reasoning, function calls, and tool results across turns; `chat_completions` or an absent/unknown value keeps the existing `POST /v1/chat/completions` path. This Responses path is experimental: it has local synthetic replay evidence only, not live Grok or subscription-proxy validation, and it is not the default for unknown models. Chat Completions usage accepts inclusive (`reasoning <= completion`) and split (`total = prompt + completion + reasoning`) totals, treating reasoning as an output subset without double counting, and rejects contradictory or malformed usage conservatively.

| Model | Context | Output cap | Reasoning efforts |
| --- | --- | --- | --- |
| `grok-4.7` | conservative 256K standard fallback; 500K long estimate only with explicit `contextTier: "long"` opt-in; a live listing window is the authoritative standard | 64K | off / low / medium / high / xhigh |
| `grok-4.5` | conservative 256K standard fallback; 500K long estimate only with explicit `contextTier: "long"` opt-in (not live-verified) | 64K | off / low / medium / high |
| `grok-4.3` | conservative 256K standard fallback; 1M long estimate only with explicit `contextTier: "long"` opt-in (not live-verified) | 30K | off / low / medium / high |

`max` in a DeepSeek-style picker maps to `xhigh`.

Optional plugin settings are `baseURL`, `reasoningEffort`, `models`, and the retry / idle timeout. They live in the profile patch, the same place every other dsh `0.2.x` setting lives, and a change reaches the next request without a restart because the fields are volatile.

In `0.6.0`, context-window facts keep their provenance: a live `/models` `context_window` is the service's declared standard tier and is authoritative (it is not silently replaced by a larger fallback); an explicitly configured `contextWindow` / `standardContextWindow` / `longContextWindow` is preserved, and the long tier is only active with an explicit per-model `contextTier: "long"` opt-in. When neither a listing nor configuration declares a window (including unknown/unlisted old models), the route uses a conservative 256K standard upper-bound fallback (also the harness generic default) instead of claiming an unverified 500K window. The built-in 500K/1M long values are estimates recorded as opt-in long windows, not live-verified capabilities. No subscription-proxy long-context or native compaction endpoint is assumed.

Long SuperGrok chats can fill the selected window and then 400 with a generic `INVALID_REQUEST` because `max_tokens` no longer fits. From 0.1.3 the adapter projects the next prompt from the last usage sample and, when remaining context cannot hold the requested completion, throws `CONTEXT_WINDOW_EXCEEDED` so harness overflow compaction can retry. From `0.6.0` this also uses the current request estimate when no reliable sample exists yet (including a conservative local image estimate), and samples are scoped by session, opaque account fingerprint, model, backend, context window and explicit context tier with a bounded 30-minute TTL and explicit clear. The scope is frozen when the actual request attempt is issued: a catalog switch during streaming cannot move the old request's sample into the new scope, and a pre-output 401/403 retry re-reads the fresh token and current scope without adding another refresh. Compaction / title calls still go through, with `max_tokens` clamped to the remainder, and do not overwrite the formal sample. Tool results must pair one-to-one with their original `call_id`; distinct canonical tool calls that reuse one `call_id` fail closed with `MALFORMED_RESPONSE` before an executable tool or successful `tool-calls` finish is emitted (duplicate events for the same item/index remain idempotent). Replies already partially emitted are never refreshed or replayed.

## 401 / expiry

```bash
npx dsh-llm-xai-oauth status
ls -l ~/.grok-bridge/auth.json
systemctl --user status dsh-llm-xai-oauth.service
journalctl --user -u dsh-llm-xai-oauth.service -n 50
```

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `/usage` or chat HTTP 401 | access token expired, nothing refreshed it | `refresh --force`, then install the daemon |
| chat HTTP 400 `INVALID_REQUEST` on a long session | remaining context < `max_tokens`; older plugin versions did not trip compaction | update to 0.1.3+; `/compact` if a turn already failed |
| status says `no refresh_token` | truncated file / not an OAuth login | `login --force` |
| dump-config has no `llm-xai-oauth` | plugin is not in this profile | repeat step 1 |
| token exists but dsh still uses DeepSeek | `agent-default-model` is not `xai` | `/model`, or edit settings.yaml |
| `daemon --install` fails | no user systemd / linger | use cron, or `loginctl enable-linger $USER` |

If a previous process was killed while writing the token store, the store can be
left locked. The plugin reports the exact `refresh.lock` path and never removes
it automatically; follow
[docs/manual-lock-recovery.md](https://github.com/cyjyyd/dsh-llm-xai-oauth/blob/3d7fbb076a331e7dd556f639205bb9e17a5b2a7d/docs/manual-lock-recovery.md). Automatic crash
recovery is deferred to a separately approved change.

`HTTPS_PROXY` / `HTTP_PROXY` apply to login, refresh, and chat.

Override client / endpoints only when xAI changes them:

| Env | Default |
| --- | --- |
| `GROK_OAUTH_CLIENT_ID` | `b1a00492-073a-47ea-816f-4c329264a828` |
| `GROK_OAUTH_SCOPE` | `openid profile email offline_access grok-cli:access api:access` |
| `GROK_OAUTH_BASE` | `https://auth.x.ai` |
| `GROK_UPSTREAM_BASE` | `https://cli-chat-proxy.grok.com/v1` |
| `GROK_CLIENT_VERSION` | `1.0.98` (stable Grok CLI; below `1.0.13` the proxy returns HTTP 426) |
| `DSH_XAI_OAUTH_NO_LOGIN` | skip the startup device-code prompt |
| `GROK_BRIDGE_NO_BROWSER` | print the URL instead of opening a browser |

## What it is not

- Not an xAI API-key provider. Metered `api.x.ai` stays on the generic catalog.
- Not a Codex / Claude / Copilot aggregator.
- Not an OAuth redirect. The Desktop / Web card and the CLI both use the device-code grant, and a token already on the machine is reused. On Windows a standalone guide can still open at startup when the settings page is not up yet.
- Remaining credit comes from the unofficial `GET /v1/billing?format=credits`. `creditUsagePercent` is the percent **used**; the UI shows `100 - used`. If xAI changes that endpoint the dock says credit is unavailable; login and chat are unaffected.
- Chat requests send `x-grok-client-version`, pinned to the [stable Grok CLI](https://x.ai/cli/stable) (`1.0.98` today). A value under the server floor (observed at `1.0.13`) gets HTTP 426. Override it with `GROK_CLIENT_VERSION` or the `clientVersion` config field.
- Does not `registerConfigurableProviders('xai')`; `llm-pi-ai` already owns that catalog key. This package owns the **live adapter route**.

## Layout

```text
src/index.ts        Cordis plugin: search / login / register the xai route
src/cli.ts          login / status / refresh / daemon
src/bootstrap.ts    local token search, device login, dsh default model
src/onboarding.ts   browser guide for the first-run device login (Windows)
src/oauth.ts        load / refresh / device-code
src/adapter.ts      fetch + SSE chat-completions adapter (retries once on 401)
src/context-budget.ts  project remaining context and trip harness overflow compaction
cordis.patch.yml    profile bundle insert
```

## License

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](LICENSE)

[MIT + No Capture (MITNC-1.1)](LICENSE) applies to original material the project copyright holder is entitled to relicense. It is a source-available license, not an OSI-approved open-source license. Others retain permission to use, modify and distribute the material under its terms, except for the parties defined in Section 2.

Section 2 defines exclusion by conduct rather than company name: training general-purpose models on public third-party works combined with asymmetric research restrictions or asymmetric VIP gating. The license text governs safe harbors, independent-user allowances, and the 30-day publicly verifiable cure mechanism. Independent non-excluded users may choose AI tools for their own purposes; service providers receive only limited session-scoped processing rights, not additional retention or training rights.

Previously granted MIT and MITNC-1.0 licenses, and third-party terms, remain unchanged. This license is not a technical access block. See the [upstream MITNC-1.1 guide](https://github.com/the-shop/mitnc/tree/v1.1).
