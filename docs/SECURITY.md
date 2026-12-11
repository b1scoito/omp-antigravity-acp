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
  discovery, `/antigravity refresh` and the doctor). `/login` runs the official `agy login` /
  `agy login --status`; the authorization code you paste goes to `agy`'s stdin only, and OMP stores
  a fixed marker string, never a credential. No telemetry.
* **Unmodified harness.** No system-prompt override or append, no custom agent, no MCP tool
  injection, no prompt rewriting beyond dropping OMP's date/cwd `<system-reminder>` and handing over OMP history
  the conversation has not seen (a `<conversation_history>` block, marked as context). Antigravity
  runs its own agent loop; OMP does not use it as an inference backend.
* **Subprocess hygiene.** `Bun.spawn` with an argument vector (no shell). Environment: OMP's minus
  `PI_*`, `OMP_*` and `envDeny`. stdout carries only protocol frames; stderr is kept in a bounded ring
  buffer. Frames above `maxFrameBytes` close the connection. Runtimes exit on stdin EOF, are stopped
  on OMP shutdown (EOF → SIGTERM → SIGKILL) and by a process-exit hook.

## Untrusted input

Everything the runtime sends is validated field by field before use (`src/runtime/parse.ts`);
unknown update kinds are ignored, malformed ones dropped with a warning. Model ids are treated as
opaque strings and never interpolated into commands. Tool titles, arguments and outputs are rendered
as escaped inline code. Permission dialogs show only the tool's primitive input fields.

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
