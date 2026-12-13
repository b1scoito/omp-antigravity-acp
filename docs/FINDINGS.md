# Research findings

Everything here was observed on 2026-12-11 on macOS (arm64) with Antigravity CLI **1.5.29**
(`agy acp`, ACP protocol **1**), Oh My Pi **19.5.1**, Bun 1.4.x, on a Google AI Ultra account.
"Observed" means seen in raw JSON-RPC traffic or runtime logs; "[inference]" marks conclusions the
evidence supports but does not prove.

## 1. Google's rules for third-party ACP clients

Antigravity Terms, clause 6 (antigravity.google/terms):

> Do not … (a) use entitlements or credentials (such as OAuth tokens) provided by the Antigravity
> service directly within third-party software, tools, or services outside the official Antigravity
> runtime; (b) modify or bypass the Antigravity runtime, or repurpose the Antigravity harness to act
> as a raw model proxy for an external agent loop or inference backend; … However, running the
> unmodified Antigravity harness through its supported interfaces—such as wrapping it with a
> third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from
> another harness, using the Antigravity CLI in headless mode, or configuring it through supported
> customization and extension mechanisms …—is permitted.

ACP docs (antigravity.google/docs/ide/extensions/acp): `agy acp` speaks ACP v1 over stdio; it uses
the credentials cached by an interactive `agy` session (`Authentication required`, -32000, otherwise);
"Your permission rules still apply"; `--dangerously-skip-permissions` only "in a sandboxed or
disposable environment"; "Sending a prompt while a turn runs steers that turn"; "Cancel … abandons
pending permission requests"; "Third-party models are only offered to JetBrains IDEs …, Zed, and
Xcode" (observed differently on this account, see §3).

**Design consequence.** This extension runs the unmodified `agy acp` with its default data directory
(so it uses the same login as `agy`), never reads or copies credentials, never replaces Antigravity's
agent, system prompt or tools, and never runs OMP's agent loop through Antigravity. It is the
"third-party user interface via ACP" case.

## 2. Handshake and capabilities (observed)

`initialize` → `protocolVersion: 1`, `agentInfo: {name: "Antigravity ACP Server", version: "1.5.29"}`,
`loadSession: true`, `sessionCapabilities: {resume, close, load, list, additionalDirectories, fork}`,
`promptCapabilities: {image, audio, embeddedContext}`, `mcpCapabilities: {http}`,
`auth: {logout}`, `_meta.antigravity: {tier, systemPrompt: {append}, autoReview}`; auth methods
`oauth-personal`, `gemini-api-key`, `agent-platform`. agy also duplicates several fields in
snake_case (`load_session`, `session_capabilities`); this client reads only the spec names.

## 3. How Antigravity represents models (the core finding)

`session/new` returns **two** descriptions of the roster at once:

| field | status in ACP v1 | values (this account) |
| --- | --- | --- |
| `configOptions[id=model, category=model]` | stable | families: `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`, `gemini-pro-orchestrator-argon`, `claude-opus-5-5`, `claude-sonnet-5-5` |
| `configOptions[id=thought_level, category=thought_level]` | stable | depends on the selected model (below) |
| `configOptions[id=mode, category=mode]` | stable | `default`, `accept-edits`, `auto`, `plan` |
| `models.availableModels` / `currentModelId` | **removed from the spec** (2026-06) | 20 variant ids, identical to `agy models`: `gemini-4-neon-low` … `gemini-4-neon-xhigh`, … |
| `modes` | deprecated in favour of config options | same four modes |

Reasoning levels per model, read from `thought_level` after selecting each model:

| model | levels | default after `session/new` |
| --- | --- | --- |
| gemini-4-neon | low, medium, high, xhigh ("Extra") | high (account setting "Gemini 4 Neon (High)") |
| gemini-4-hydrogen | low, medium, high, xhigh | — |
| gemini-4-carbon, claude-opus-5-5, claude-sonnet-5-5 | low, medium, high | — |
| orchestrators | *no `thought_level` option at all* | — |

Behaviour of `session/set_config_option` (`configId: "model"`):

* a family value (`gemini-4-neon`) selects it and keeps the current level if the new model offers
  it (`high` carried from Neon to Carbon), otherwise picks another;
* a legacy variant value (`gemini-4-neon-xhigh`) is **also accepted** and selects family + level
  (`model=gemini-4-neon`, `thought_level=xhigh`);
* a non-existent combination (`gemini-4-carbon-xhigh`, `gemini-4-neon-max`) fails with
  `-32602 Unknown model ID: <value>`; an invalid level fails with
  `-32602 Thinking level "max" is not offered for model "Gemini 4 Neon"`;
* the response always carries the full `configOptions`; a `config_option_update` notification with
  the same state follows the response (it arrives after the response and before the next one, so
  processing in order is consistent).

The removed `session/set_model` still works in 1.5.29 for both forms. It is not used.

Model choice is **not persisted** per conversation: `session/resume` / `session/load` of a session that
ran on Neon `xhigh` came back as `gemini-4-neon-high`. A client must re-apply its selection after
every restore. Selection does not change the account default for new sessions.

**Consequences implemented:** the roster comes only from the running session's config options;
values are opaque (`models/@x:y` style ids work); stripping `-xhigh` is never done — the
variant→(model, level) table shown by `/antigravity models` and `/antigravity doctor` is the runtime's
own answer to selecting each variant during discovery; every selection is verified against the
returned `currentValue`s and fails loudly otherwise; the selection is re-applied before every turn.

## 4. "Unknown model ID: gemini-4-neon"

The message is agy's `-32602` answer to `set_config_option model=gemini-4-neon`. On this account and
runtime, `gemini-4-neon` is a valid value in every healthy session (§3), so the error means the
session that received it did not offer Neon at that moment. OMP's native provider logged it 1.6 s
after each 429 turn failure (OMP log 15:01:56 and 15:19:04), i.e. on a freshly re-spawned runtime
after its automatic retry. The native provider runs agy with its own staged credential directory,
whose runtime logs show `You are not logged into Antigravity` at boot before the staged token is
picked up. [inference] A session opened in that window gets a degraded roster; magpie
`agy-cli` documents the same ("an offer short of Gemini 4 Neon and Carbon was saved while agy's
calls to its service failed"). This extension (a) uses agy's own login, (b) never selects a model
the live session does not list, and (c) treats a shrunken roster in a live update as "not currently
offered" instead of dropping models, so a transient degraded roster cannot erase choices.

## 5. 429 RESOURCE_EXHAUSTED and "Provider stream stalled"

Evidence from the native provider's agy logs
(`~/.omp/antigravity-cli/gemini/<hash>/antigravity-cli/log/acp-server-20261211_*.log`):

```
14:54:57 ACP Request received: session/prompt
14:55:29 machine_generate.go] Run: attempt 1 failed (transport error (ResourceExhausted, HTTP 429) …
…        attempts 2–8 at ~33–55 s intervals
15:01:55 agent executor error: generating and executing: … RESOURCE_EXHAUSTED (code 429)
```

* agy **retries 429s internally and silently**: eight attempts over ~7 minutes with no ACP
  notification at all, then ends the turn. OMP's generic stream watchdog (`Provider stream stalled
  while waiting for the next event`, `packages/ai/src/providers/register-builtins.ts`) fires during
  that silence — a quiet stream, not a dead process.
* These 429s are **not account quota exhaustion**: `agy usage` reported 100 % of the five-hour and
  weekly limits remaining, and in the same minutes (15:39–15:41) raw ACP prompts sent to `agy acp`
  with its default data directory (the probes behind this document, including Neon XHigh) succeeded
  on the same account, while the native provider's runtime kept failing (15:40:33 attempt 1 failed).
* The difference is the request shape. OMP's native provider starts agy with a custom agent
  (`--agent bridge`, `excludeDefaultComponents: true`, `tools: []`), appends OMP's whole system
  prompt through `_meta.antigravity.systemPrompt.append`, replays OMP transcripts as prompt text,
  routes OMP's tools over `--ide-mcp-port`, and passes `--dangerously-skip-permissions`. Third-party
  projects report that particular OMP prompt lines are answered with 429 regardless of quota
  (SenCha `prompt-cloak.ts`, OMP issue #34 there) and that custom agents cost ~4× quota
  (antigravity-cli#1890). [inference] The 429s come from Google-side policy on that usage shape,
  which the terms describe as using the harness "as a raw model proxy for an external agent loop".
* A separate observed 429 came from a non-inference endpoint during shutdown
  (`v1internal:writeTrajectoryAcls`), so a 429 in agy logs is not necessarily about inference.

**Consequences implemented:** no OMP system prompt, tool definitions or date/cwd reminder are sent;
OMP history is handed over only when the Antigravity conversation has not seen it; explicit 429s (RPC errors, or agy's final
`⚠ …RESOURCE_EXHAUSTED…` / "quota reached" notice) are reported as `rate-limited` and never
retried (marked "retries exhausted" for OMP); silence with a live process is shown as quiet in OMP's working indicator and only
cancelled after `timeouts.inactivityMs` (15 min default, longer than agy's own retry window); a
prompt whose turn ran tools is never re-sent automatically. No prompt "cloaking" or other circumvention is implemented.

## 6. Streaming, tools, permissions, cancellation, steering (observed)

* Updates: `agent_message_chunk` / `agent_thought_chunk` carry `messageId` (`step-1`, `step-3`, …);
  thoughts arrive as whole paragraphs; `usage_update {used, size}` (size 1 048 576 for Neon) and
  `session_info_update {title}` arrive right after a prompt, before any output.
* `session/prompt` result carries a non-spec `usage {inputTokens, outputTokens, cachedReadTokens,
  cachedWriteTokens, thoughtTokens, totalTokens}`.
* Tool calls: `tool_call` (`kind: execute`, `title` = command, `rawInput.CommandLine`) →
  `tool_call_update pending` → `session/request_permission` (string id `"1"`, options
  `allow/allow_once`, `deny/reject_once`) → `in_progress` → `completed` with `rawOutput` and text
  `content`. Denial makes agy fail the tool with "user denied permission … Do not attempt to
  circumvent this denial" and end the turn.
* `session/cancel` during generation → the prompt answers `stopReason: "cancelled"` (with usage)
  within ~10 ms; the session stays usable.
* A second `session/prompt` during a turn makes agy answer the first one immediately with
  `end_turn` (no usage) and continue; the second prompt's answer ends the combined turn.
* `session/fork` with `_meta: {jetbrains: {air: {fork: {messageId}}}}` branches the conversation after
  the turn that produced `messageId` (a `step-N` id from `agent_message_chunk`/`agent_thought_chunk`);
  without the meta it copies the whole conversation; unknown ids fail with `-32602`. Verified: after
  turns "remember APPLE" and "remember BANANA", a fork at the first turn's id knows only APPLE.
* `mcpServers` on `session/new`/`resume`/`load`/`fork` are started by agy (stdio, and http per
  `mcpCapabilities`); their tools reach the model as MCP tools (`MCP Tool <name>` in OMP).
* `session/list` ignores its `cwd` filter and returns conversations of every project; this client
  filters by `cwd` itself. Never-prompted sessions are not listed.
* `agy acp` exits on stdin EOF (no orphan when the host dies).

## 7. OMP integration surface (OMP 19.5.1 source)

* No API makes an external ACP agent the *primary* session. The documented route is a
  command-backed provider (`pi.registerProvider(name, { api, streamSimple, models })`,
  docs/extensions.md "Command-backed providers": "keep its own tool loop inside the child process
  and emit only the resulting assistant events"). Extension models appear in `/model` (verified in
  the TUI model browser).
* `ctx.startAgent` registers an external agent as a **subagent** (roster, Agent Hub, `agent://`); used
  by `/antigravity delegate`.
* Custom APIs are not wrapped by OMP's stall watchdog; this extension owns its timers.
* OMP auto-retries failed turns only when no text was committed (`turn-recovery.ts`
  `isRetryableError`); failures here always write the error into the message, and a delivered
  input is refused if OMP sends it again.
* `session_before_compact` runs after OMP announces automatic compaction. A veto shows as a
  cancellation and can repeat at every tool boundary. Instead the extension suspends automatic
  and idle compaction in the active agy session. `/antigravity compact` runs agy's own `/compact`.
* `"antigravity-acp"` is a reserved built-in API id; this extension uses provider `agy`, API
  `omp-antigravity-acp`.
* After Esc, OMP removes an interrupted turn that produced no output from the branch (and puts the
  text back in the editor); with partial output it keeps the message. A cancelled turn therefore
  does not advance this extension's conversation identity, so both cases continue the same
  Antigravity conversation (verified in the TUI).
* OMP prepends its date/cwd `<system-reminder>` to the first user turn and wraps messages typed
  during a turn in a `<system-notice>User interjection …</system-notice>` envelope; both are OMP
  harness text addressed to OMP's own model and are not forwarded.
* OMP offers providers its queued steering mid-response (`StreamOptions.liveSteering`) only when the
  OpenAI-specific setting `providers.openaiLiveSteering` is on (default off). Typed messages are
  therefore taken from the `input` event: the text is steered into the running Antigravity turn,
  the reply ends, and OMP delivers its queued copy at that boundary (recognised, not sent again).
* OMP treats a reply that ends (`stop`) without text or a tool call as an empty stop: it drops it and
  retries with an `empty-stop-retry` reminder, up to 3 times, then shows "Retry failed after 3
  attempts". A reply that ends early (steering, background waits) therefore ends only once it shows
  something.
* The Tern model list shows a model whose cost is all zero as free. OMP's catalog prices its own
  `antigravity-cli` rows at the models' API list prices (`pricing-peer`), and `calculateCost` prices
  their plan usage the same way.
* `ctx.startAsyncJob` jobs hold OMP's run open like native background jobs (job list, `proc://`, the
  waiting view); a job that completes is delivered as a `<system-notice>Background job … has
  completed` message that starts the next provider call. Cancelled extension jobs are not delivered.
* OMP's plan mode adds a hidden `<critical>Plan mode active…` context message and, after a reply
  without a decision tool call, a capped `Plan mode turn ended without a required tool call`
  reminder; both target OMP's own tools and are not forwarded (Antigravity's plan mode applies).
* `ProviderConfig.usage` feeds `/usage` and the status-line quota; `agy usage --json` reports
  `command.data.groups[].buckets[]` with `window` (`5h`, `weekly`), `remaining_fraction`, `reset_time`.
* OMP's agy import (`/resume @agy`, `omp --from-agy`) records a `foreign_session_import` custom entry
  `{source: "agy", sourceId, sourceCwd}` on the branch.
* `pi.setSessionName` marks the name as user-chosen, which stops OMP's auto-title (that fails for
  agy models anyway: it runs as a side request).
* `/retry` and OMP's length/overflow recovery remove the last reply and send the same user message
  again; this extension refuses such a re-send (`replay-refused`) because the first one may already
  have run tools, and reports `max_tokens` as a normal stop with a notice so the length recovery is
  not triggered.

## 8. Prior art

| project | architecture | why it failed here | adopted |
| --- | --- | --- | --- |
| OMP native `antigravity-cli` | agy as model backend for OMP's loop (bridge agent, MCP tool bridge, system prompt append, `--dangerously-skip-permissions`, transcript replay, own credential store) | 429s (§5), stalls during silent retries, Unknown model ID after re-spawn (§4) | `agyModelValue` lesson: read the live roster; usage mapping |
| SenCha `omp-antigravity-acp-provider` 0.4.1 | OMP provider, SDK 1.8.0, MCP tool bridge, `--app_data_dir=antigravity-acp` | separate app data dir is not signed in ("Silent sign-in failed"), discovery never succeeded, offline fallback list lacks Neon | per-model `set_config_option` probing with verification |
| zacbemis `pi-antigravity-acp-provider` 0.1.26 | upstream Pi 1.x API | calls `pi.registerProvider(provider)` with one argument; OMP's `registerProvider(name, config)` dereferences `config.streamSimple` during session creation and aborts startup; also claims reserved id `antigravity-acp` | `legacyInventory` idea: cross-check legacy ids against config options (here: by asking the runtime) |
| magpie `agy-cli` (OpenCode) | hand-rolled ACP client, MCP bridge | not an OMP plugin | distrust of shrunken rosters; error banner catalogue |
| `justjoshn/pi-antigravity-acp` | repository not found (404) | — | — |
