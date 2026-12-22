# Release notes — 0.6.0-dev.0 integration candidate (0.6 line)

Status: development candidate on `dev/oauth-0.6.0-integration`, based on the
published `v0.5.1` implementation (`ab701546852b800c882e56ba6cc78643e8593a2e`)
with the MITNC-1.0 license/docs changes from `origin/main`
`28ce6a65879a9b150fe637bb6db2587933536775` and the reviewed 0.6.0 Responses
candidate (`476ca58`, fixture from `474cd9d`). The package version is
`0.6.0-dev.0`. It is not published to npm, not tagged, and not merged; the
draft PR is **DO NOT MERGE**. This line remains separate from the 0.5.x
release line.

## What this candidate is

- **v0.5.1 remains the code body.** Login and credential lifecycle, concurrent
  refresh, account state and quota handling, live model catalog, CLI/daemon,
  the Grok workspace request-header fix, and the existing 0.2.x/0.3.0-rc.1/
  rc.3 compatibility behavior are preserved unchanged. The account and OAuth
  implementations were not modified by the integration.
- **MITNC-1.0 license/docs integrated from main.** `LICENSE` is the exact
  upstream MITNC-1.0 text; `package.json` and `package-lock.json` declare
  `SEE LICENSE IN LICENSE`; the English README license section follows main,
  with a matching summary added to `README.zh.md` so the bilingual docs do not
  contradict each other. Previously granted MIT licenses and third-party terms
  are unchanged.
- **Experimental Responses route absorbed from the reviewed 0.6.0 candidate.**
  A live model catalog entry with `api_backend: "responses"` (or configured
  `apiBackend: "responses"`) selects `POST /v1/responses`; absent, unknown, or
  `chat_completions` values keep `POST /v1/chat/completions`. The Responses
  serializer sends `store: false`, `include: ["reasoning.encrypted_content"]`,
  flat function tools, and `reasoning: { effort, summary: "concise" }`. The
  stream translator handles reasoning/text/function-call events, terminal
  `response.completed`/`response.incomplete`/`response.failed`, usage mapping,
  and replay metadata aligned to emitted blocks. Follow-up turns replay the raw
  reasoning/function-call items from the Host `ReplayEnvelope` and send
  `function_call_output` keyed by `call_id`.
- **No default protocol switch.** The static catalog does not declare
  `apiBackend`, so an ordinary install keeps Chat Completions. The old local
  candidate was only validated against a local synthetic mock, not live Grok;
  this candidate keeps that experimental status. The old reverse-engineered
  reference was not carried forward; the fixture now cites only the official
  documentation URLs as references.
- **O1 offline synthesis tests added.** `tests/o1-synthesis.test.mjs` pins the
  Chat Completions baseline and Responses route wire/stream/tool/usage/auth/
  abort/error behavior, and records that rc.4's `projectToolUpdates()` strips
  developer tool-change messages for routes without `toolUpdate` (which this
  adapter does not declare).
- **O2 offline reliability fixes.** Responses stream translation now keys
  blocks by `output_index`, then item id, then only unambiguous `call_id`;
  terminal canonical output reconciles terminal-only items, missing/duplicate
  and out-of-order events, and rejects invalid `call_id`, unknown output items
  and unsupported image content. Internal `output_index`/item identity still
  reconciles independently and normal unique parallel calls keep working, but
  distinct canonical tool items that reuse one `call_id` fail closed with
  `MALFORMED_RESPONSE` before any executable tool call or successful
  `tool-calls` finish is emitted (and without refresh/replay); duplicate events
  for the same item/index remain idempotent. Ordered opaque reasoning/encrypted items
  (including empty summary and trailing items) replay in order without
  fabrication; tool results pair one-to-one with their original call id;
  replay metadata cannot inject tool calls. Auth refresh/replay is gated on
  having emitted no output yet, unknown/incomplete finishes and anomalous usage
  fail closed, and only successful `stop`/`tool-calls` usage becomes a budget
  sample. The fixture now covers a 3-turn tool loop with concurrent fragmented
  calls (local synthetic mock only).
- **O4 offline budget/cache/compaction fixes.** Anonymous requests no longer
  share a prompt sample; samples are scoped by session, opaque account token
  fingerprint, model, backend, context window and explicit context tier with a
  30-minute TTL, 256-entry cap and explicit clear, and a late older turn cannot
  overwrite a newer one. The lookup/write scope is frozen when the actual
  request attempt is issued, so a catalog switch during streaming cannot move
  the old request's sample into the new backend/window/tier key; a pre-output
  401/403 refresh captures a fresh token and current scope for the one retry.
  `mergeXaiCatalog` keeps a live listing's window as the authoritative standard
  instead of silently taking a larger fallback; an explicit per-model
  `contextTier: "long"` plus `longContextWindow` opt-in preserves the long tier
  while recording `standardContextWindow`. Explicitly configured windows are
  preserved; when no listing/config declares one (including unknown/unlisted
  old models), the fallback is the conservative known standard upper bound of
  256K (also the harness generic default), not an unverified 500K claim. The
  built-in 500K/1M values are documented/estimated long opt-in windows only and
  are not live-verified. First requests use the local estimate (including a
  conservative image-tile heuristic) for early overflow and compaction clamp;
  compaction keeps tool pairing/history order. No native compact endpoint,
  cache header or fabricated usage/meter field was added.
- **Excluded from absorption:** `e5f370e`'s header-ordering fix is already in
  v0.5.1 (`8b7493d`/`8c1626d`), so it was not duplicated. The old worktree's
  untracked `.dispatch/`, `.dsh/`, `.home/`, `.tmp/` trees were preserved
  read-only and not merged. The old `824126a`/`e9d6e70` docs were re-authored
  for this integrated base instead of copied, because they described an older
  baseline/version and included the reverse-engineered reference.

## DSH 0.3.0-rc.4 compatibility

- Official upstream identity verified read-only:
  `deepseek-ai/deepseek-harness` tag `dsh-v0.3.0-rc.4` peels to
  `22a53e17f6b4c38096bfa655da76c46f2f9887b3`; npm
  `@deepseek-ai/dsh@0.3.0-rc.4` has integrity
  `sha512-oFCpk2UMNSwwVECCq7HIbOD7zwg7z9CXkaDKXhUd00AdsE7fG6WFd4P32AN+qmO+uwvloK5QqHMReu1823p37Q==`
  and Host engine `node: "^24.22.3 || >=26.13.1"` (workspace Node
  `v24.24.0` satisfies it).
- The existing `dsh` range
  `>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.1 <0.2.3-0 || >=0.3.0-rc.1 <0.3.1-0`
  and all five `@deepseek-ai/dsh-*` peer ranges already admit
  `0.3.0-rc.4`; the 0.2.x, rc.1, and rc.3 declarations are preserved.
  `dshReleases` now adds `"0.3.0-rc.4": "compatible"`.
- rc.4 family metadata observed: `@deepseek-ai/cordis` 4.2.1; the five dsh
  peers are `0.3.0-rc.4`; they peer on `@deepseek-ai/cordis ~4.2.1` and on
  same-version `dsh-error`/`dsh-brand`/`dsh-session`/`schemastery` packages.
  Our `@deepseek-ai/cordis` peer `^4.0.1` admits 4.2.1.
- The rc.4 `evaluatePluginCompatibility` gate was run directly on this
  candidate manifest with no exemptions: `0.2.1-rc.2`, `0.2.2-rc.5`,
  `0.3.0-rc.1`, `0.3.0-rc.3`, `0.3.0-rc.4`, and `0.3.0` were admitted;
  `0.3.1-rc.1` was rejected with `exempted: false`.
- **Installed-host smoke on exact rc.4.** The exact `@deepseek-ai/dsh@0.3.0-rc.4`
  CLI was installed into an isolated workspace `.tmp/rc4-tree` (Node
  `v24.24.0`; npm reported four unapproved dependency install scripts, which
  were not forced or exempted). The packed candidate tarball was installed
  with `dsh plugin --profile tui add file:<tgz>` and
  `dsh plugin --profile headless add file:<tgz>` (exit 0 each; pnpm emitted
  only its generic missing-peer warnings because host packages are provided
  by the DSH runtime). Both profiles report installed version
  `0.6.0-dev.0`, `version-exemptions` `{}`, and `--dump-config` includes
  `# == dsh-llm-xai-oauth` / `- id: llm-xai-oauth`.
  - `tui`: rc.4 ships no TUI app template (`PROFILE_TEMPLATES` lists only
    `acp`, `web`, `headless`, `sdk`, `sdk-preset`, `sdk-minimal`, `cua-mcp`)
    and its installed packages contain no terminal UI app; installing the
    plugin therefore produces a base-backed custom profile. A PTY harness
    booted `dsh --profile tui` against the loopback mock, sent a read-only
    synthetic prompt, and captured the raw transcript/exit: no rendered UI or
    prompt appeared, the 51-byte transcript was only the line-discipline echo
    of the sent input plus `^C`, no model `POST` was made, and the process
    stayed idle until the 12s timeout/SIGINT (`exitCode: 130`). A separate
    non-PTY bounded boot timed out at rc 124 with empty stdout/stderr. This
    rc.4 interactive TUI check is **BLOCKED/NOT_VERIFIED**, not a TUI pass:
    the external `dsh-ssh-tui` 0.9.2 package declares no `0.3.0-rc.4`
    compatibility and was not forced or exempted.
  - `headless`: with an explicit isolated profile `cordis.patch.yml`
    selecting `xai`/`grok-4.7`/`high` (avoiding the earlier settings-import
    timing failure; those two original first-attempt failure logs remain
    preserved), the first run exited 0 with stdout `REVIEWFIX_MOCK_OK` and
    empty stderr. The loopback mock received the three account/catalog GETs
    plus two `POST /v1/chat/completions` calls (the main turn with tools and
    `reasoning_effort: "high"`, and a session-title call), all to
    `127.0.0.1` with the synthetic token.
- DevDependencies and CI still pin `@deepseek-ai/dsh-*@0.3.0-rc.1`; the full
  suite is the rc.1 library suite, while rc.4 evidence is the exact installed
  host gate/profile/loopback smoke above. No rc.4 CI matrix was added.
- Not run: real xAI/Grok inference, real OAuth login/refresh, native Desktop,
  Web UI, or live subscription-proxy validation.

## Verification

- `npm run typecheck` — pass.
- `npm test` (build + Node suite, Node `v24.24.0`) — 238 tests, 238 pass,
  0 fail, 0 skipped. The suite includes the existing 0.5.1 tests plus the
  reviewed Responses tests, the two/three-turn Chat/Responses fixture replays,
  the O1 offline synthesis tests, and the O2/O4 RED-first reliability and
  budget tests, including the review-fix counterexamples (duplicate
  `call_id`, mid-stream catalog/tier scope switches, pre-output 403
  re-snapshot and conservative unknown-window fallback).
- Packed candidate metadata (final hash is recorded in the delivery report so
  the file cannot claim a hash of itself): tarball version `0.6.0-dev.0`,
  75 files, `license: "SEE LICENSE IN LICENSE"`, and `dshReleases` including
  `0.3.0-rc.4`. The packaged `LICENSE` is the MITNC-1.0 text and the two READMEs
  carry the candidate's support and Responses notes.
- The local mocks are loopback HTTP servers in the workspace. They are not
  native Grok, not a subscription proxy, and not a live tool-loop benchmark.
  See [tool-loop-benchmark-0.6.0.md](tool-loop-benchmark-0.6.0.md) for the
  O1 comparison and remaining live-proxy stop point.

## Remaining live verification

O2 (Responses reliable tool-chain contract) and O4 (context budget/cache/
compaction boundaries) were completed offline in
`OAUTH-060-O2-O4-OFFLINE-01` and its review-fix pass
`OAUTH-060-O2-O4-OFFLINE-01-REVIEW-FIX`; the rc.4 interactive TUI check
remains blocked by the missing rc.4 TUI app bundle. All evidence remains
local loopback mock traffic, not native Grok, Grok Build or
subscription-proxy validation.
Unverified live items: `/models` `api_backend` values and actual
standard/long tier entitlement, real parallel/fragmented/encrypted reasoning
replay and unknown-item behavior, provider-side streaming error/auth/usage
semantics, whether any native cache/compact contract exists, and real
token/cache/credit accounting. Whether `maxTokens`/reasoning-effort wire
claims (`xhigh`, `summary: "concise"`) match the live subscription proxy is
listed as an O3 follow-up. A low-cost real native comparison requires
separate Owner authorization and must not be inferred from public docs.
