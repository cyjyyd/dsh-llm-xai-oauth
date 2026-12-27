# Release notes — 0.5.1 (0.5 line patch candidate)

Status: patch candidate for the 0.5 line, built from the accepted 0.5.0
implementation. Not published to npm and not tagged until the Owner signs off.
This is a separate release from the 0.4 and 0.6 lines and must not be mixed
with either.

## What this patch is

0.5.1 is the 0.5-line patch candidate. It contains:

- The Grok workspace client headers are merged after `attributionHeaders()`, so
  the generic harness user-agent cannot replace the pinned workspace identity
  on inference requests.
- A regression test drives the real adapter against a local HTTP mock and
  asserts `user-agent`, `x-grok-client-version` and `x-grok-client-mode`.
- `dsh.compatibility.dshReleases` records `0.3.0-rc.3` as a verified host.
- No request body, protocol or login behavior changes; no 0.6.0 fixture or
  benchmark is included.

## DSH 0.3.0-rc.3 compatibility

- The existing range
  `>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.1 <0.2.3-0 || >=0.3.0-rc.1 <0.3.1-0`
  already admits `0.3.0-rc.3`. The range and every remaining
  `@deepseek-ai/dsh-*` peer range are unchanged; this registration does not
  widen the compatibility window.
- `dshReleases` now lists `0.3.0-rc.1` and `0.3.0-rc.3` as compatible, with the
  earlier 0.2.x entries unchanged. The verified 0.3.0 line remains
  `>=0.3.0-rc.1 <0.3.1-0`.
- The already-built validation tarball
  `dsh-llm-xai-oauth-0.5.1.tgz` (SHA-256
  `f3559bb67faaeee5ad6926242d74e80ed8cbd69deaf2a4bddeeee55d5a160c69`) was
  installed unchanged into isolated `tui` and `headless` profiles on the exact
  `dsh 0.3.0-rc.3` host with Node.js 24.24.0. No compatibility exemption was
  needed.
- Startup was exercised with a local mock and a synthetic, isolated
  access-only grant. Both profiles loaded the plugin; the mock observed the
  authenticated `/v1/billing?format=credits`,
  `/v1/user?include=subscription` and `/v1/models` reads. No compatibility
  warning was printed. The headless `--help` boot exited 0. The `tui` profile
  is a base-backed custom profile in this host because the 0.3.0-rc.3
  installation ships no `tui` app bundle, so it was intentionally stopped by
  timeout after the plugin loaded.
- No real xAI/Grok request, OAuth login, token refresh or paid call was made.

## Verification for this candidate

- `npm test` (Node.js 24.24.0): 181 tests, 181 pass, 0 fail, 0 skipped. The
  suite still runs against the repository's pinned
  `@deepseek-ai/dsh-*@0.3.0-rc.1` devDependencies; the 0.3.0-rc.3 evidence is
  the installed-host boot above.
- The tarball was repacked after this registration so the artifact carries the
  new manifest entry. The original validation tarball SHA-256 is the value
  above; the repacked tarball SHA-256 is recorded in the delivery handoff
  rather than in this file, because a tarball cannot contain its own hash.
- Not run in this increment: real xAI/Grok inference, OAuth login or refresh,
  Desktop/Web UI, rc.2 revalidation (completed separately), and 0.6.0. The
  0.3.0 final release and prereleases other than `0.3.0-rc.1` and
  `0.3.0-rc.3` remain unlisted.

## Compatibility

- `dsh` range:
  `>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.1 <0.2.3-0 || >=0.3.0-rc.1 <0.3.1-0`.
- Profiles: `tui`, `headless`, `web`.
- Node: `>=22.19` on 0.2.x hosts; `^24.22.3 || >=26.13.1` on DSH 0.3.0 hosts.
- Native Desktop, real xAI and the 0.3.0 Web UI smoke remain separately
  recorded NOT_RUN items unless the release handoff says otherwise.

See [release-notes-0.5.0.md](release-notes-0.5.0.md) for the 0.5.0 feature and
`0.3.0-rc.1` validation history.
