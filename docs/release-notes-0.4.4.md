# Release notes — 0.4.4 (Stable, 0.4 line)

Status: release candidate prepared from the frozen 0.4.4 implementation. Not
published to npm and not tagged until the Owner signs off.

## What this release is

0.4.4 is the maintenance release of the 0.4 line. It keeps the same feature
set and the same 0.4 UI, and ships the credential-integrity work that the
0.4.4 review cycle accepted.

## Changes since 0.4.3

- **One refresh across processes.** Concurrent dsh Hosts, the daemon, and the
  CLI share a single token refresh instead of rotating the refresh grant twice.
- **One non-reentrant store transaction.** Every write to
  `~/.grok-bridge/auth.json` (refresh, login, adoption, retirement, rejection
  records) runs inside one owner-identified cross-process lock. A live owner is
  never stolen; release only removes the caller's own lock.
- **Compare-and-set commits.** A refresh result commits only while the store
  still holds the exact generation it was computed from. A login that won
  meanwhile is never overwritten, and a refresh response never resurrects a
  grant that was deleted in flight.
- **Exact-generation retirement.** A permanently rejected refresh retires only
  the generation that was rejected, writes the rejection record before
  deleting, and never retires a newer grant written by another program.
- **Strict terminal classification.** Only `stage=refresh`, `permanent=true`,
  HTTP 400, and `invalid_grant`/`invalid_token` retire a grant. A 5xx or 429
  whose body says `invalid_grant` keeps the credential; a 429 maps to
  `RATE_LIMIT` and its `Retry-After` is preserved; a resource 400 can trigger
  one refresh and never retires.
- **Verification is not freshness.** An unexpired token is not treated as
  signed in until the authorization server accepts it once (authenticated read
  or a successful refresh/device grant). An unknown expiry with a refresh token
  is eligible for one bounded refresh. `bootstrap` reports `verified`, and
  `dsh-llm-xai-oauth login` exits `2` when authorization is required and never
  exits `0` without server evidence.
- **Account state is generation-bound.** The credit cache, the reauthorization
  latch, and committed snapshots are tied to the credential generation and the
  newest request; a credential switch clears the old plan and snapshot, and a
  refused generation is not re-probed on every poll.
- **Both UIs** (Desktop and Web) apply responses monotonically and keep
  transport failures separate from authorization errors.

## Lock recovery: manual by design

A lock left by a dead process is reported, not reclaimed. Remove only the
reported `refresh.lock` after stopping every writer — see
[manual-lock-recovery.md](manual-lock-recovery.md). Automatic crash recovery is
deferred to a separately approved change.

## Compatibility

- `dsh` range: `>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.1 <0.2.3-0`.
- Profiles: `tui`, `headless`, `web`.
- Node: `>=22.19`.
- Verified by the release test suite on Node 22 (see below). A real
  `dsh 0.2.1-rc.5` runtime was **not run** for this candidate; the manifest and
  compatibility-gate tests cover both `0.2.1-rc.5` and `0.2.2-rc.5`, and the
  installed real gate runs on `0.2.2-rc.5`.

## Upgrade notes

- No configuration change is required.
- A token saved by an older version is verified before reuse; if it cannot be
  verified the CLI exits non-zero and keeps the file for the next attempt.
- If the token store is locked, follow the manual recovery document; do not
  delete `auth.json` or `rejected-tokens.json`.

## Verification for this release candidate

- `npm ci`, `tsc` build/typecheck, and the full `node --test` suite (135 tests)
  pass locally and in the Windows + Linux CI matrix.
- `npm pack` / `npm publish --dry-run` content and integrity are recorded in the
  release handoff; nothing is published from this repository without Owner
  approval.
