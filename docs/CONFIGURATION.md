# Configuration

Configuration is optional. Two JSON files are merged over the defaults
([schema](../config.schema.json), [examples](../examples)):

| file | scope |
| --- | --- |
| `~/.omp/agent/antigravity-acp/config.json` (OMP agent dir; profiles use their own) | everything |
| `<project>/.omp/antigravity-acp.json` | project overrides that can only narrow behaviour |

A project file comes from whatever repository is checked out, so it cannot set `agyPath`, `agyArgs`,
`dangerouslySkipPermissions`, `disableAutoUpdate`, `envDeny`, `diagnostics`, `ompTools`, `maxProcesses` or
`maxFrameBytes`; it may set `mode` only to `default` or `plan`, and may enable but not disable
`sandbox`. Unknown keys and wrong types are errors, reported on the next turn and by
`/antigravity doctor`.

| key | default | meaning |
| --- | --- | --- |
| `agyPath` | first `agy` on `PATH`, else the installer's location | Absolute path of the CLI to run. Without it: `agy` on `PATH`, then `~/.local/bin/agy` (macOS, Linux) or `%LOCALAPPDATA%\agy\bin\agy.exe` (Windows). Nothing is downloaded or substituted. |
| `agyArgs` | `[]` | Extra `agy acp` arguments, e.g. `["--add-dir", "/data"]`. Flags that change credentials, data directories, endpoints, login, worker mode or permission skipping are rejected. |
| `dangerouslySkipPermissions` | `false` | Pass `--dangerously-skip-permissions`. Google: only in sandboxed or disposable environments. |
| `sandbox` | `false` | Pass `--sandbox` (Antigravity's terminal restrictions). |
| `disableAutoUpdate` | `true` | Set `AGY_CLI_DISABLE_AUTO_UPDATE=1` so the runtime cannot replace itself during a session. Update with `agy update`. |
| `mode` | runtime default | Antigravity mode for new/restored sessions (`default`, `accept-edits`, `auto`, `plan` in 1.5.29). `/antigravity mode` overrides per session. |
| `toolRendering` | `"native"` | Antigravity's tool calls as OMP tool cards (marked as already executed, never run by OMP), or `hidden`. |
| `restoreSessions` | `true` | Continue the Antigravity conversation after OMP restarts. |
| `discoverOnStartup` | `true` | Discover models in the background at startup when none are cached or the installed `agy` version changed. |
| `forwardMcpServers` | `true` | Give Antigravity sessions the MCP servers of OMP's own MCP configuration (`.omp/mcp.json`, `.omp/.mcp.json`, the profile's `mcp.json` / `.mcp.json`, root `mcp.json` / `.mcp.json`; `disabledServers`, `enabledServers`, `enabled`, `platforms`, `${VAR}` and `!command` values as in OMP). Servers using OMP-managed OAuth, `sse`, or `cwd` are skipped. A project config may only disable it. |
| `ompTools` | `[]` | Global only. Offer selected active OMP tools via MCP: `task`, `wait`, `todo`, `read`, `write`, `edit`, `bash`, `grep`, `glob`, `eval`. Main sessions only, not sandboxed sessions. Independent of forwarding external servers. Restart OMP after changes. While connected, replies stay open during Antigravity background waits regardless of `backgroundAfterMs`. |
| `timeouts.startupMs` | 60 000 | Spawn + `initialize`. |
| `timeouts.requestMs` | 30 000 | Each non-prompt request. |
| `timeouts.firstEventMs` | 0 (off) | First output after a prompt. |
| `timeouts.inactivityMs` | 900 000 | Silence (process alive) before the turn is cancelled; paused during approval dialogs and while Antigravity waits on its own running commands, subagents, workflows or timers. Longer than agy's own ~7-minute retry window. 0 = off. |
| `timeouts.turnMs` | 0 (off) | Whole turn. |
| `timeouts.cancelGraceMs` | 10 000 | Wait for `stopReason: "cancelled"` after `session/cancel`. |
| `timeouts.quietNoticeMs` | 30 000 | Silence after which OMP's working indicator says the runtime is quiet but alive. |
| `timeouts.backgroundAfterMs` | 0 (off) | Silence while Antigravity waits on its own running work after which the reply ends and that work shows as OMP background jobs (the next reply continues the turn; cancelling such a job cancels the turn). 0 = the reply stays open while Antigravity waits. |
| `maxProcesses` | 4 | Concurrent `agy acp` processes (one per project). An idle one is stopped to make room. |
| `idleShutdownMs` | 600 000 | Stop a runtime with no running turn after this long. Its sessions are restored on next use. |
| `maxFrameBytes` | 32 MiB | Largest accepted JSON-RPC frame. |
| `envDeny` | `[]` | Environment variables never passed to the runtime. `PI_*` and `OMP_*` are never passed. |
| `diagnostics.protocolLog` | `false` | JSONL protocol log under `~/.omp/agent/antigravity-acp/logs/` (0600). |
| `diagnostics.categories` | `["protocol"]` | What the log may contain: `protocol` (methods, ids, sizes, config, usage), `content` (prompts, replies, thoughts, titles), `tools` (tool titles, arguments, outputs), `stderr`. Secret-shaped strings are always redacted. |

## State files

All under `~/.omp/agent/antigravity-acp/` (directory 0700, files 0600 on macOS and Linux; on Windows they are private through the user profile):

| file | content |
| --- | --- |
| `roster.json` | Last discovered model roster (ids, names, levels, variant mapping, runtime version, account tier name). |
| `sessions.json` | Per Antigravity session: project directory, digest of the prompts OMP sent, turn count — used to detect diverged branches. No prompt text. |
| `logs/protocol-*.jsonl` | Only when `diagnostics.protocolLog` is on. |

## Environment

The runtime inherits OMP's environment except `PI_*`, `OMP_*` and `envDeny` names, plus
`AGY_CLI_DISABLE_AUTO_UPDATE=1` (unless disabled). Antigravity reads `GEMINI_API_KEY`,
`GOOGLE_CLOUD_PROJECT` etc. itself for its non-OAuth sign-in methods; the extension never reads them.
