# Security and privacy

## Boundaries

* **Official runtime only.** The extension executes the `agy` binary you installed (configured
  absolute path, else the first on `PATH`, resolved to its real path and checked to be an executable
  file). It never downloads, patches or substitutes a runtime, and sets
  `AGY_CLI_DISABLE_AUTO_UPDATE=1` by default so the runtime does not replace itself mid-session.
* **No credential handling.** The runtime is started with its default data directory, so it uses the
  login of the `agy` CLI. The extension never reads, copies, stages, exports or forwards OAuth
  tokens, API keys or keychain items, and never passes `--app-data-dir`, `--gemini-dir`, endpoint,
  user-agent or login flags (they are rejected in `agyArgs`). It does not call Google APIs itself;
  the only network traffic is what `agy` does (`agy acp`, and `agy --version` / `agy models` for startup
  discovery, `/antigravity refresh` and the doctor, plus optional headless predictions). `/login` runs the official `agy login` /
  `agy login --status`; the authorization code you paste goes to `agy`'s stdin only, and OMP stores
  a fixed marker string, never a credential. No telemetry.
* **Unmodified harness.** No system-prompt override or append and no custom agent. The extension
  removes OMP-specific envelopes, passes workers their shared assignment context and hands over OMP history
  the conversation has not seen (a `<conversation_history>` block, marked as context). With native
  tool cards, changed open todos are part of this history: phase names, titles, progress and stable
  task references, not completed tasks or notes. Antigravity
  runs its own agent loop; OMP does not use it as an inference backend.
* **Optional OMP tools.** `ompTools` is a global allowlist, empty by default. A main session with
  active grants opens a loopback HTTP MCP server with a random per-session header. It checks the
  conversation and an outstanding ACP announcement before handing the call to OMP. OMP applies
  its own permissions and returns the tool result to Antigravity, including any data read by the
  tool. The server describes its tools during MCP initialization. On runtimes with embedded context,
  normal requests include a separate `omp://session/tools` attachment preferring the available
  OMP tools for new work. It contains no conversation data or command output.
  These tools run in OMP, not Antigravity's sandbox. A `task` may use other models and their
  own tool grants; `bash`, `edit` and `write` can change files. `eval` runs code in OMP's persistent
  kernel and can access its state. Batching does not grant tools: every requested tool must be
  enabled and available, and OMP validates and approves each call separately. Enable only the
  tools you need.
* **Worker monitors.** With native cards, the extension checks the current Antigravity conversation's
  local child descriptors and newly recorded responses under `~/.gemini/antigravity-cli/brain`.
  OMP stores the worker label, model, timing, usage, tool names, intent summaries, completion receipts and
  the final reply (up to 16,000 characters) in the monitor transcript. It omits private reasoning,
  system messages, command bodies, other tool arguments and tool outputs. `/antigravity reports`
  reads the selected child's final reply locally. Neither path reruns the task or delivers another
  result to the parent.
* **Composer predictions.** When enabled in OMP, its prediction request runs in a fresh temporary
  workspace via the official CLI's headless stream mode. It receives up to eight recent user and
  assistant text messages (at most 2,000 characters each) and the prediction prompt over stdin, not
  OMP's system prompt, tool outputs, reasoning or images. The CLI runs with strict permissions,
  wildcard deny rules, slash expansion off and a workspace `PreToolUse` hook denying all tools.
  The extension does not forward MCP servers or attach to existing conversations. The CLI saves
  a separate conversation; the extension removes only the exact new ID reported at startup with
  `agy conversations clean --yes`. A process crash or cleanup failure may leave a saved prediction.
  Turn off `composer.predictions` to skip these requests.
* **Subprocess hygiene.** `Bun.spawn` with an argument vector (no shell). Environment: OMP's minus
  `PI_*`, `OMP_*` and `envDeny`. stdout carries only protocol frames; stderr is kept in a bounded ring
  buffer. Frames above `maxFrameBytes` close the connection. Runtimes exit on stdin EOF, are stopped
  on OMP shutdown (EOF → SIGTERM → SIGKILL) and by a process-exit hook.

## Untrusted input

Everything the runtime sends is validated field by field before use (`src/runtime/parse.ts`);
unknown update kinds are ignored, malformed ones dropped with a warning. Model ids are treated as
opaque strings and never interpolated into commands. Tool titles, arguments and outputs are rendered
as escaped inline code. Permission dialogs show primitive input fields, or the requested OMP
tool and a bounded argument preview for the native MCP server.

## Permissions

* Antigravity's permission rules and modes stay in force. Each `session/request_permission` is
  decided by the user's OMP approval settings for the equivalent OMP tool (`tools.approvalMode`,
  `tools.approval`, `tools.restrictedFolders`; commands always ask while `bash.patterns` are set),
  exactly as OMP would decide its own call. When that says ask, an OMP approval dialog opens; no UI,
  dismissal, timeout, `$/cancel_request` or turn cancellation answers `cancelled`.
* "Approve" maps to `allow_once` only. `allow_always` is offered separately and labelled as remembered
  by Antigravity. If a request has no `allow_once`, the dialog lists the runtime's own options
  verbatim rather than mapping one-time approval to a permanent one.
* `--dangerously-skip-permissions` is passed only when the global config sets
  `dangerouslySkipPermissions: true`. Escalating modes (`accept-edits`, `auto`) require a global
  config entry or an explicit, confirmed `/antigravity mode`.
* Project config files cannot choose the executable, add arguments, skip permissions, disable the
  sandbox, enable logging or select an escalating mode.

## Data at rest

`~/.omp/agent/antigravity-acp/` is created 0700 and its files 0600 (on Windows, where POSIX modes do not apply, the user profile's permissions protect them): the model roster, a session map
holding Antigravity session ids, project paths and prompt digests (no prompt text), and the optional
protocol log. Antigravity stores its own conversations in its own directory, as it does for `agy`.

## Diagnostics

The protocol log is off by default. When on, the `protocol` category records methods, ids, timing,
sizes, config options and usage; prompt/reply/thought text, session titles, tool titles/arguments/
outputs and stderr are replaced by size markers unless their category is enabled. Token-shaped
strings (Google OAuth access/refresh tokens, API keys, JWTs, bearer headers, GitHub/Slack tokens,
`access_token=`-style pairs) are redacted in every category. The doctor never prints credentials;
authentication readiness is inferred from protocol behaviour.

## Reporting

Report security problems privately through GitHub security advisories:
https://github.com/b1scoito/omp-antigravity-acp/security/advisories/new

For other problems, open an issue with the `/antigravity doctor` report (it contains paths and model
names, no credentials). Do not attach protocol logs with `content` or `tools` enabled without
reviewing them.
