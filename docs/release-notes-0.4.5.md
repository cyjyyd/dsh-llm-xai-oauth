# Release notes — 0.4.5 (0.4 line patch)

Status: release candidate prepared from the accepted P4 0.4.x implementation
(`b6fde8c2fae06d3e58a5bb1dd63089e8c7eca9ab`, parent `676d643c…`). Not published
to npm and not tagged until the Owner signs off. `v0.4.4` at `92d814b` and npm
`latest=0.4.4` are unchanged.

## What this release is

0.4.5 is the maintenance patch of the 0.4 line. It keeps the 0.4 UI, credential
integrity, and the P3.2 terminal-state behaviour, and adds the P4 shared account
state coordinator.

## Changes since 0.4.4

- **One account snapshot per page.** The Models card and the composer dock now
  consume the same accepted snapshot from one coordinator instead of owning
  separate hooks and timers. A login, cancel, or terminal refresh started on one
  surface reaches the other immediately; an already-mounted dock shows a genuine
  pending grant in under a second instead of waiting out the healthy 300 s poll.
- **One poll loop, no added provider traffic.** Two mounted surfaces still
  produce one read per tick. The 2 s waiting poll, the 60 s normal cadence, the
  300 s future-`resetsAt` cadence, the high-usage 30 s cadence, the server
  backoff, and the manual `retry=1` contract are unchanged.
- **Lifecycle and ordering preserved.** Responses remain ticket-ordered, a slow
  read cannot overwrite a newer action, the last unmount clears the timer and
  aborts the read, and a remount reads once and renders the current snapshot.

Scope: same-page / same browser client only. Cross-tab, cross-window, server
push, and the hero composer slot are not part of this release.

## Compatibility

- `dsh` range: `>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.1 <0.2.3-0`.
- Profiles: `tui`, `headless`, `web`.
- Node: `>=22.19`.
- A real `dsh 0.2.1-rc.5` runtime was not run for this candidate; manifest and
  compatibility-gate tests cover both 0.2.1-rc.5 and 0.2.2-rc.5, and the
  installed real gate runs on 0.2.2-rc.5. Native Desktop, real xAI, and a
  filesystem without hard links remain NOT_RUN.

## Upgrade notes

- Drop-in for 0.4.4. No configuration or credential-store change.
- No prompt or model traffic change; the account coordinator is client-only.
- If the token store is locked, follow the manual recovery document; do not
  delete `auth.json` or `rejected-tokens.json`.

## Verification for this release candidate

- `npm ci`, `tsc --noEmit`, and the full `node --test` suite (175 tests) pass
  locally and in the Windows + Linux CI matrix.
- P4 RED/GREEN on the isolated official Web bench: frozen dock times out,
  candidate converges in 581 ms after return with 0 extra account GETs.
- `npm pack` twice from the fixed LF archive is byte-identical; `npm publish
  --dry-run` content and integrity are recorded in the release handoff.
