# Release notes — 0.6.0 (unreleased stable candidate freeze)

**Status:** local unpublished candidate `dsh-llm-xai-oauth@0.6.0` on the
isolated Draft branch/PR. It is **not published to npm**, **not tagged**, **not
a GitHub Release**, **not merged to `main`**, and changes **no dist-tag** or
production default. The final candidate tarball hash/bytes are recorded in the
delivery report (a package cannot claim its own tarball hash). Historical
`0.6.0-dev.0` and `0.6.0-dev.1` packs and evidence are retained read-only and
are not substituted for the final `0.6.0` candidate.
中文版：[release-notes-0.6.0.zh.md](release-notes-0.6.0.zh.md)

## What this candidate is

- **Base:** the published `v0.5.1` implementation remains the code body for
  login, credential lifecycle, concurrent refresh, account/quota handling, live
  model catalog, CLI/daemon, and request headers. The `0.6.0` line adds the
  reviewed Responses route, Chat usage normalization, catalog cold-start
  routing, O2/O4 reliability and budget work, and the MITNC-1.0 license/docs.
- **License:** `LICENSE` is the exact upstream MITNC-1.0 text
  (SHA-256 `3604cc73ccb1f5f316f94df35fef7adb4b4f8b73faa94071f18368139a474101`);
  `package.json` and `package-lock.json` declare `SEE LICENSE IN LICENSE`.
  Previously granted MIT licenses and third-party terms are unchanged.
  The license is not restored to MIT; no original authorization is removed.
- **Automatic protocol selection from trusted catalog declarations (default
  Chat fallback preserved):** a live `/models` entry (or explicit static
  configuration) that declares `api_backend: "responses"` selects
  `POST /v1/responses`; `chat_completions`, absent, unknown, unlisted,
  mismatched or failed-catalog cases keep the existing default
  `POST /v1/chat/completions` convention. Cold-start routing waits a bounded
  `catalogReadyTimeoutMs` (default 5000 ms) for the single merged catalog
  refresh; abort cancels before any model POST. There is **no default protocol
  switch**; static fallback does not declare `apiBackend`.
- **Responses path (offline synthetic evidence only):** `store: false`,
  encrypted reasoning replay, flat function tools, `reasoning.effort` and
  `summary: "concise"`, stream translation of text/reasoning/function calls,
  terminal completion/incomplete/failed handling, usage mapping, replay
  metadata and `function_call_output` pairing by `call_id`. Unknown or
  contradictory usage/events fail closed.
- **Chat usage normalization (offline synthetic evidence only):**
  inclusive usage (`total = prompt + completion`, reasoning ≤ completion) maps
  reasoning as an output subset; split usage
  (`total = prompt + completion + reasoning`) folds reasoning into
  `outputTokens` without double counting; `inputTokens = prompt - cached`,
  `cacheReadTokens = cached`, `totalTokens = total` when consistent. Reasoning
  is always an output subset; contradictory totals, missing-total with
  reasoning > completion, negative/fractional/NaN/non-numeric fields, illegal
  cache/reasoning and inconsistent mixed SSE frames are rejected
  conservatively. Responses usage semantics are unchanged. No billing/charge
  path was modified and no real billing amount is claimed.
- **O2/O4 reliability and budget boundaries:** duplicate `call_id` fails
  closed; samples are scoped by session, opaque account fingerprint, model,
  backend, context window and explicit tier with a frozen request scope,
  30-minute TTL, bounded cap and clear; standard/long window provenance is
  explicit and unknown windows fall back to the conservative 256K standard
  bound (500K/1M are opt-in long estimates only); pre-output 401/403 refresh
  re-snapshots the current scope; unsupported image content fails closed.

## DSH 0.3.0-rc.4 and 0.3.0-rc.5 compatibility

- **Declared releases:** the existing `dsh` range and all five
  `@deepseek-ai/dsh-*` peer ranges are unchanged
  (`>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.1 <0.2.3-0 || >=0.3.0-rc.1 <0.3.1-0`).
  `dsh.compatibility.dshReleases` keeps every previously verified release and
  explicitly adds `"0.3.0-rc.5": "compatible"` only after rc.5 actually
  passed. Declared list: `0.2.1-rc.2`, `0.2.1-rc.5`, `0.2.2-rc.1`,
  `0.2.2-rc.3`, `0.2.2-rc.5`, `0.3.0-rc.1`, `0.3.0-rc.3`, `0.3.0-rc.4`,
  `0.3.0-rc.5`. Unverified prereleases and `0.4.0-alpha.1` are rejected; no
  compatibility exemption was granted or used.
- **rc.5 identity:** official root tarball 5,862,840 B / 843 files, SHA-256
  `ddae093cb441714092e8c32693771e16dbaafdf4a736d9c63be2389371b247d7`,
  SHA-1 `53759ab96cf5b5e14112cf0b37bb887a01b6ba3b`, SRI
  `sha512-EhmlJGikusfAdsk1JNXL6xZB56KL534ABYAzPFAX+/iRoiJuWrFE1ODtIp3goasOMCK6bVOShf0CNhHvO3K85g==`;
  installed strict family 389 `@deepseek-ai/*` packages at `0.3.0-rc.5`,
  single `@deepseek-ai/cordis@4.2.1`, `@deepseek-ai/schemastery@3.20.1`.
  rc.4 comparator: root SHA-256
  `b4fb1d441a2249ad0fbfdadbe43962dc9361ec90186921b9c8e93d615ace8382`,
  same single Cordis 4.2.1.
- **rc.4 → rc.5 interface diff:** root tarball file lists are identical (843).
  Real content changes are limited to `dsh-tool-pwsh` (PowerShell optional
  `description`; promotion `value.kind`/job events already existed in rc.4),
  Web client packages (`dsh-client-modules`, `dsh-client-ui-connectors`,
  `dsh-client-ui-settings-account`, `dsh-client-ui-settings-general`,
  `dsh-client-ui-sidebar`, `dsh-client-ui-tool`, `dsh-timeline`,
  `dsh-web-frontend`), `dsh-cua-windows`, and the `dsh-exec-host` daemon
  version marker. This plugin does not import `dsh-tool-pwsh` or the jobs API.
  Packages it directly imports (`dsh-llm`, `dsh-timeout`, `dsh-attachment`,
  `dsh-launch-environment`, `dsh-settings`, `dsh-app-boot`, `cordis`,
  `cosmokit`, `schemastery`) are content-identical between rc.4 and rc.5.
- **Strict Host gate:** the real installed `evaluatePluginCompatibility` from
  both rc.4 and rc.5 Hosts, with no exemptions, admits all declared releases,
  rc.5 and `0.3.0`, and rejects `0.2.1-rc.1`, older lines, `0.3.1-rc.1` and
  `0.4.0-alpha.1` with `exempted: false`.
- **Packed strict Host smokes:** the packed candidate is installed into an
  isolated profile with every packed file byte-verified, zero profile Cordis
  copies, `--dump-config` contains `# == dsh-llm-xai-oauth` /
  `id: llm-xai-oauth`, and the unmodified rc.4/rc.5 Host boots a real headless
  probe against a loopback-only delayed `/models` mock declaring
  `api_backend: "responses"` (first main POST `/v1/responses`, input shape,
  0 Chat POST, network guard 0 blocked).

## Offline real-entry, Web, CI and startup boundaries

- **Four-path packed real entry (loopback mock + `unshare -n` + tripwire):**
  Headless × default Chat and declared Responses, and Relay TUI × default Chat
  and declared Responses, pass on both Hosts. rc.4 TUI uses Relay
  `dsh-ssh-tui@0.9.3-rc.1` (retained baseline); rc.5 TUI uses the officially
  published Relay pack `dsh-ssh-tui@0.9.3-rc.2`
  (SHA-256 `f13ed4636418d7e75fac940c50db643ccd09edcfea64d7e0ffbd27507eba173d`,
  not upgraded in production; rc.2 is not a human-verified comparison). Every
  case covers cold first request waiting for the delayed catalog, real
  `tool_call`/`tool_result` with the same `call_id`, Turn 2/Turn 3 history
  replay in the same session, actual outbound endpoint/shape, visible usage
  values, fixture unchanged and cleanup. These are offline synthetic fixtures,
  not real xAI/subscription traffic.
- **Web profile smoke:** on both rc.4 and rc.5, the real unmodified Host Web
  profile starts offline with fake HOME/synthetic auth and a loopback mock;
  root HTML contains the `dsh-llm-xai-oauth` client-injection metadata
  (`dsh-client-locale`, `dsh-client-ui-conversation`,
  `dsh-client-ui-settings-models`, `immediately: true`), the served client
  bundle contains the Models footer card, composer dock, EN/ZH SuperGrok
  dictionaries and account route, `/api/llm-xai-oauth/account` returns a
  signed-in snapshot (`remainingPercent: 90`) with no tokens, startup
  `/v1/models` refresh and account reads stay on loopback, and `--dump-config`
  preserves an existing non-xai `agent-default-model`. Actual browser rendering,
  visual layout, mouse/keyboard interaction, real device login and human
  account display are **NOT_VERIFIED**; this is an offline Host interface
  smoke, not a human Web UI test.
- **Windows boundary:** CI runs the rc.4/rc.5 strict-host legs on
  `windows-latest` (pinned package overlay, full suite, real Host tree, packed
  Host headless smoke) and the original rc.1 legs, while Ubuntu legs remain the
  comparison. A GitHub Windows runner is test infrastructure only; real
  Windows machine, Windows Terminal/ConPTY, SSH client, IME, browser rendering
  and human acceptance are **NOT_VERIFIED**. No false OS label is used.
- **Startup normal refresh design (existing behavior; not a new regression):**
  offline evaluation of exact `0.6.0-dev.0` and `0.6.0-dev.1` (same
  bootstrap/oauth code) shows one normal forced refresh verification POST and
  one credential write-back per startup process for a reusable refreshable
  grant (`usable` and `refresh-due`); a same-process concurrent second call
  shares the in-flight refresh (1 POST), while a sequential second bootstrap
  call verifies again (2 POSTs; normal Host apply runs once per process).
  `invalid_grant` retires the auth file and records rejected digests, returns
  `needsAuthorization`, and a repeat call does not adopt or POST again;
  access-only usable grants verify with one billing read and no refresh POST;
  access-only 401 keeps the file and reports `needsAuthorization` without
  flipping the default model. No additional regression, duplicate startup
  request path or security issue was found; server verification and revoked
  grant handling are preserved unchanged and were not weakened or skipped.

## Verification summary

- Exact baseline `0.6.0-dev.1`: original `238` offline tests plus the `18`
  review-fix tests = `256/256` retained. The `0.6.0` candidate keeps the old
  tests (only the version identity assertion is updated) and adds 3 rc.5
  declaration/gate/devDependency-identity tests: **259 tests / 259 pass / 0
  fail / 0 skipped / 0 todo** on rc.1 devDependencies, on a pinned rc.5
  devDependency overlay, and on a pinned rc.4 devDependency overlay (typecheck
  included). CI strict-host legs repeat the pinned rc.4/rc.5 overlay and Host
  checks on Ubuntu and Windows; exact final run id, attempt, jobs and test
  counts bound to the frozen commit are recorded in the delivery report.
- Final unpublished pack: version `0.6.0`, 75 files, MITNC-1.0 LICENSE hash
  above, packed file-by-file verification, strict rc.4 and rc.5 Host installs,
  and final frozen bytes targeted validation are recorded in the delivery
  report. The candidate was not published, tagged, released or merged.

## Not verified / boundaries

- Real subscription `/models` `api_backend` values and standard/long tier
  entitlement, real Responses wire/encrypted reasoning replay, real provider
  streaming errors/auth/usage, real raw HTTP endpoint/body capture, and real
  token/cache/credit accounting or billing amounts: **NOT_VERIFIED**. All
  product tests use fake HOME, synthetic credentials, loopback mocks and
  network tripwires; no real xAI/Grok/SuperGrok request or billable request was
  made in this freeze task.
- Real OAuth device login, token refresh against auth.x.ai, account/quota
  reads against xAI, Desktop app, native Windows/macOS clients: **NOT_RUN /
  NOT_VERIFIED**.
- **Native Grok Build / Grok CLI comparison:** **NOT_RUN** — not installed,
  not logged in, not tested, and not a version gate for this plugin. Nothing
  here claims native equivalence.
- **`0.4.0-alpha.1`:** unsupported and rejected; no alpha compatibility claim.
- Web browser rendering/visual/IME interactions: **NOT_VERIFIED** (offline
  served HTML/client module/account API/startup catalog/dump-config only).
- The release remains a candidate freeze only; publication, tagging, Release,
  merge, dist-tag changes and default-protocol/production switches require the
  Owner's separate release decision after the observation period.
