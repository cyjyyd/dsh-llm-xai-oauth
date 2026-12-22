# 0.6.0 tool-loop candidate — O1 offline synthesis and Responses replay

Status: **local synthetic replay, not a live DSH, Grok Build, or subscription
proxy run**. No real xAI/Grok request, login, token rotation, or paid call was
performed. This document records what the integrated candidate reproduces on
loopback mocks, the Host-vs-plugin attribution, and the stop point that needs
authorized live evidence.

## Pinned setup

| Item | Value |
| --- | --- |
| Worktree | `/root/dsh-work/wt/oauth-060-integration` |
| Branch | `dev/oauth-0.6.0-integration` |
| Base | `v0.5.1` peel `ab701546852b800c882e56ba6cc78643e8593a2e` |
| Integrated license/docs | `origin/main` `28ce6a65879a9b150fe637bb6db2587933536775` |
| Absorbed Responses candidate | `476ca58` (implementation), `474cd9d` (fixture) |
| Local Node / npm | `v24.24.0` / `11.21.3` |
| Test host contract | `@deepseek-ai/dsh-llm@0.3.0-rc.1`, `@deepseek-ai/cordis@4.2.0` (repo devDependencies) |
| Installed host smoke | exact `@deepseek-ai/dsh@0.3.0-rc.4`, Node `v24.24.0` |
| Model / effort | `grok-4.7` / `high` |
| Fixture repository | `tests/fixtures/tiny-readonly-repo/` (`blue-lantern-42` in README.md) |
| Synthetic replay record | `tests/fixtures/tool-loop-replay.json` |
| Official references | `https://docs.grok.com/developers/grok-4-7`, `.../rest-api-reference/inference/responses`, `.../build/features/sessions` (URLs only; no content copied) |

The replay record and tests explicitly mark this as `local-synthetic-replay`
with `realGrokRun: false`. The documentation fetch attempted from this
environment timed out, so this note does not claim to quote or verify current
live documentation, and it contains no reverse-engineered specification.
Public API documentation does not prove what a subscription OAuth proxy
supports.

## Observed comparison (local loopback only)

`tests/tool-loop.test.mjs` drives the adapter registered by the shipped
`apply()`, executes the read-only fixture tool, and compares both routes.
`tests/responses.test.mjs` and `tests/o1-synthesis.test.mjs` pin the
protocol-level behavior.

| Aspect | 0.5.1 Chat Completions baseline | 0.6.0 Responses candidate |
| --- | --- | --- |
| Selected route | `POST /v1/chat/completions` | `POST /v1/responses` only when catalog/config says `api_backend/apiBackend: responses`; absent/unknown stays Chat |
| Wire shape | `messages`, `stream_options.include_usage`, `reasoning_effort`, function tools | `input` items, `stream: true`, `store: false`, `include: ["reasoning.encrypted_content"]`, flat function tools, `reasoning: { effort, summary: "concise" }` |
| Stream events | choice deltas (`reasoning_content`, `content`, fragmented `tool_calls`), `finish_reason`, usage, `[DONE]` | `response.reasoning_*`/`response.output_text.delta`, `response.output_item.*`, `response.function_call_arguments.delta`, terminal `response.completed`/`response.incomplete`/`response.failed` |
| Tool identity/result | assistant `tool_calls[].id` + role `tool` with `tool_call_id` | raw `function_call` (`call_id`, `id`, arguments) + `function_call_output` keyed by `call_id` |
| Reasoning replay | `reasoning_content` text; no encrypted state | raw reasoning item with `encrypted_content`, hidden empty-summary reasoning replayed before the following block; output-only `status` stripped |
| Finish | `stop`/`tool-calls`/`max-tokens`/error mapping from `finish_reason` | terminal response status/output authoritative; `tool-calls` when tool-call blocks exist, `max-tokens` for incomplete, empty completed response errors, `response.failed` throws |
| Usage ownership | cached/reasoning mapped from Chat usage; stored per session key for later budget projection | cached/reasoning mapped from `response.completed` usage; same session-key storage semantics |
| Partial-output error | malformed chunk after text throws `MALFORMED_RESPONSE`; one request | `response.failed` after text throws `SERVER`; one request, no token refresh, no automatic replay |
| Abort | caller abort surfaces `ABORTED` after buffered chunks; no retry | same `ABORTED` semantics after buffered chunks; no retry |
| Auth 401 before output | refresh once and retry with fresh token | same single refresh/retry; output appears once |

Measured details from the fixture runs:

- Turn 1 sends the user prompt and tool schema; the mock returns reasoning plus
  a fragmented `read` tool call. Turn 2 executes `read` on the fixture, reads
  `blue-lantern-42`, and replays the Host-assembled assistant message plus the
  `function_call_output` for Responses, or `reasoning_content` + `tool_calls` +
  role `tool` for Chat Completions.
- Response SSE translation keeps hidden encrypted reasoning with an empty
  summary ahead of the tool call, preserves the same `call_id`, materializes
  terminal-only output in order, maps incomplete output to max tokens, and
  prunes dropped tool-call replay metadata through the Host `BlockAssembler`.
- rc.4's agent loop does append developer tool-addition/tool-removal messages
  when the session tool set changes. The rc.4 `projectToolUpdates()` strips
  those developer messages and flattens `deferLoading` when the resolved route
  does not declare `toolUpdate` (this adapter does not). The serializer's
  existing developer-role skip is therefore consistent for this route today;
  adding native tool-update replay would require a new, live-verified contract,
  not a blind serializer change.

## Host vs plugin attribution

- **Host side already present:** `ReplayEnvelope` and per-block metadata are
  part of the DSH LLM contract used by both rc.1 test libraries and the rc.4
  host; `BlockAssembler` aligns/prunes replay metadata; `projectToolUpdates()`
  owns tool-change projection. The local fixture drives the shipped `apply()`
  and the real `BlockAssembler`.
- **Plugin side added:** catalog `api_backend` routing, Responses request
  serialization, Responses SSE translation, and replay of raw output items.
  Chat Completions remains the default.
- **Not solved by the provider adapter:** native Grok Build's private
  instructions/tools orchestration and tool policy cannot be copied or
  inferred from the public API; DSH tool policy and model catalog entitlement
  remain separate. A raw protocol match would not prove harness parity.

## Stop point — live proxy verification

The local replay cannot prove:

1. whether `cli-chat-proxy.grok.com` accepts this plugin's Responses wire shape
   with the current OAuth grant, headers, and account/model entitlement;
2. whether the production `/models` payload exposes `api_backend` (and which
   value) for each account/model;
3. whether encrypted reasoning, hidden empty-summary reasoning, parallel or
   fragmented calls, and `call_id`/`function_call_output` pairing behave the
   same live, and what exact provider error/request-id appears on failure;
4. actual model/effort/tier and token/cache usage on both routes.

Next evidence requires separate approval for one low-cost live probe using the
same non-private fixture and an already-authorized credential, capturing only
sanitized request/response facts. No real request, login, refresh, paid call,
or default protocol switch happened in this task.
