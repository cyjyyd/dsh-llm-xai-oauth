# Release notes — 0.5.0 (0.5 line)

Status: release candidate prepared from the accepted P4 0.5.0 implementation
(`3d7fbb076a331e7dd556f639205bb9e17a5b2a7d`, parent `2b63b4c9…`), updated with
the DSH 0.3.0-rc.1 compatibility manifest. Not published to npm and not tagged
until the Owner signs off. This is a separate release from the 0.4 line and
must not be mixed with it.

## What this release is

0.5.0 is the feature release of the 0.5 line. It expands the composer credit
bar into an account-status surface and ships the same credential-integrity
work as 0.4.4.

## DSH 0.3.0-rc.1 compatibility

- The manifest admits the verified `0.3.0-rc.1` host and the rest of the 0.3.0
  line (`>=0.3.0-rc.1 <0.3.1-0`) alongside the previously verified 0.2.x
  releases. `dshReleases` lists `0.3.0-rc.1` as compatible.
- Validation: the full 175-test suite, `tsc` build and `tsc --noEmit` pass
  against `@deepseek-ai/dsh-*@0.3.0-rc.1` and `@deepseek-ai/cordis@4.2.0`; the
  shipped 0.3.0 compatibility gate admits this manifest and rejects `0.3.1-rc.1`.
  The earlier 0.2.2-rc.5 CI runs remain the evidence for the 0.2.x line, whose
  implementation bytes are unchanged.
- Host Node floor: DSH `0.3.0` requires Node.js `^24.22.3 || >=26.13.1`; 0.2.x
  hosts keep the plugin's `>=22.19` floor. The CI matrix now runs Node 26.13.1.
- Cordis 0.3.0 runs every `ctx.emit()` listener and aggregates synchronous
  listener failures. The live-catalog path now logs a listener failure
  separately, so a throwing `llm/models-updated` consumer can no longer be
  reported as "catalog unavailable" after the catalog was already updated.
- The login POST now owns the transition: it pauses the shared poll loop,
  aborts/fences an in-flight read, and uses a mutation generation so a later
  GET can never discard the accepted device-code result.
- Access-only grants are verified by a shared `verifyAccessOnlyGrant` (one
  server-accepted read), not by a non-null quota snapshot. A credential the
  server accepts with an unreadable quota now proves authorization, sets the
  default model and lets the CLI exit successfully; quota availability remains
  a separate state. Both the CLI bootstrap and the plugin startup verifier use
  it.
- The 0.3.0 Web UI smoke is recorded in the release handoff; the client bundle
  uses unchanged React 18/19-compatible hooks and the slot names still shipped
  by 0.3.0.

## UI and account status

- The composer dock is now an account-status pill that matches the composer
  status pills: plan, remaining/used credit, billing period and start, the
  explicit reset instant from the current billing period, prepaid balance,
  monthly counters, on-demand counters, unified-billing flag, and the time of
  the last successful read.
- The credit reset is read from the provider's **current billing period**
  (`currentPeriod.end`), with the deprecated `billingPeriodEnd` used only when
  the live period is absent. No reset time is estimated from the read time.
- The Models settings page gains the same account state: sign-in, waiting for
  the device code, reauthorization required, and signed-in with credit detail.
- A failed credit read no longer renders a stale percentage as the current
  value; the last successful read stays visible as stale/with its own
  timestamp.
- Layout, wording surfaces, and the 0.4.4 sign-in flow are otherwise unchanged.

## Shared account state (P4)

- The Models card and the composer account capsule consume one account snapshot
  per page from a single coordinator. A login, cancel, or terminal refresh on
  either surface reaches the other immediately, without waiting for that
  surface's own 60/300 s timer.
- Two mounted surfaces still share one poll loop; the 2 s waiting poll, the
  60 s normal cadence, the 300 s future-`resetsAt` cadence, high-usage 30 s,
  server backoff, and manual `retry=1` remain unchanged. No provider read is
  added merely to synchronize the UI.
- Lifecycle, ticket ordering, stale-read fencing, and stop-on-last-unmount are
  preserved. Scope is same-page / same browser client; cross-tab, cross-window,
  and server push are not provided.

## Credential integrity (same core as 0.4.4)

- One refresh shared across processes; one non-reentrant store transaction with
  an owner-identified lock; compare-and-set commits on the full credential
  generation; exact-generation retirement with the rejection record written
  first; strict terminal classification (`refresh` + `permanent` + HTTP 400 +
  `invalid_grant`/`invalid_token` only), so 5xx/429 refusals keep credentials.
- Verification is server evidence, not local freshness: an unexpired token is
  not "signed in" until accepted once; unknown expiry with a refresh token gets
  one bounded refresh; `bootstrap` reports `verified`; `login` exits `2` when
  authorization is required and never `0` without evidence.
- Account cache, reauthorization latch, and committed snapshots are
  generation-bound and request-ordered.
- Both clients apply responses monotonically and keep transport failures
  separate from authorization errors.

## Lock recovery: manual by design

A lock left by a dead process is reported, not reclaimed. Remove only the
reported `refresh.lock` after stopping every writer — see
[manual-lock-recovery.md](manual-lock-recovery.md). Automatic crash recovery is
deferred to a separately approved change.

## Compatibility

- `dsh` range: `>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.1 <0.2.3-0 || >=0.3.0-rc.1 <0.3.1-0`.
- Profiles: `tui`, `headless`, `web`.
- Node: `>=22.19` on 0.2.x hosts; `^24.22.3 || >=26.13.1` on DSH 0.3.0 hosts.
- A real `dsh 0.2.1-rc.5` runtime was **not run**; the manifest and
  compatibility-gate tests cover it, and the 0.2.2-rc.5 history remains the
  installed-gate evidence for that line. `0.3.0-rc.1` is the installed host for
  this candidate: the gate admits it and the full suite passes against its
  libraries. Native Desktop, real xAI and the 0.3.0 Web UI smoke remain
  separately recorded NOT_RUN items unless the release handoff says otherwise.

## Upgrade notes

- 0.5.0 is a separate minor line. Do not mix its tags or npm dist-tags with the
  0.4 line.
- No configuration change is required. The account-status surface reads the
  same saved credential.
- If the token store is locked, follow the manual recovery document; do not
  delete `auth.json` or `rejected-tokens.json`.

## Verification for this release candidate

- `npm ci`, `tsc` build/typecheck, and the full `node --test` suite (180 tests)
  pass locally and in the Windows + Linux CI matrix (Node 26.13.1, DSH
  `0.3.0-rc.1` dependencies). Test files run with `--test-concurrency=1`
  because the known R5-01 lock-race test is sensitive to CPU contention; no test
  is skipped or changed.
- P4 RED/GREEN on the isolated official Web bench: frozen dock times out,
  candidate converges in 582 ms after return with 0 extra account GETs.
- `npm pack` / `npm publish --dry-run` content and integrity are recorded in the
  release handoff; nothing is published from this repository without Owner
  approval.
