# omp-antigravity-acp

An extension for [Oh My Pi](https://github.com/can1357/oh-my-pi) (OMP) that uses the official
Antigravity CLI (`agy`) as the agent behind OMP sessions. It talks to `agy acp` over the
[Agent Client Protocol](https://agentclientprotocol.com/).

Antigravity does the work: inference, context, tools, permission rules and its agent loop, under your
own Antigravity sign-in. OMP shows it: model and reasoning selection, streaming text and thinking,
tool cards, approval dialogs, cancellation and session history.

This project is not affiliated with Google or with the OMP project.

## Requirements

- Oh My Pi 19.5 or later.
- Windows, macOS or Linux.
- The Antigravity CLI (`agy`), installed and signed in beforehand. The extension does not install
  it. `agy models` should list your models.

Install the CLI with Google's installer, then sign in:

```sh
# macOS and Linux
curl -fsSL https://antigravity.google/cli/install.sh | bash

# Windows (PowerShell)
irm https://antigravity.google/cli/install.ps1 | iex

agy login
```

The extension finds `agy` on `PATH`, or at the installer's location (`~/.local/bin/agy`, or
`%LOCALAPPDATA%\agy\bin\agy.exe` on Windows). Set `agyPath` in the configuration for any other
location.

## Install

```sh
omp plugin install github:b1scoito/omp-antigravity-acp
```

From a local checkout:

```sh
omp plugin install /path/to/omp-antigravity-acp
```

Restart OMP after installing. On startup the extension discovers your Antigravity models in the
background. They appear in `/model` under the provider `agy`.

To remove it:

```sh
omp plugin uninstall omp-antigravity-acp
rm -rf ~/.omp/agent/antigravity-acp   # optional: model cache, session map, logs
```

Antigravity keeps its own conversations; they are not removed.

## Usage

Select a model in `/model` (for example `agy/gemini-4-neon`) and send a message. Each message runs
one Antigravity turn.

- The thinking level selects the model's Antigravity reasoning level (for Gemini 4 Neon: low,
  medium, high, xhigh).
- Esc cancels the turn. The next message continues the same Antigravity conversation, even
  when you interrupted its first reply. This also works after resuming the OMP session.
- `/login` has an entry named "Antigravity (agy CLI)". It runs `agy login`, or confirms an
  existing sign-in. Credentials stay with `agy`; OMP stores only a marker.
- Approvals follow your OMP approval settings (`tools.approvalMode`, `tools.approval`,
  `tools.restrictedFolders`). With the default mode, nothing asks.
- `/plan` switches Antigravity to its plan mode (and back to the previous mode). A mode other than
  `default` shows in the footer.
- `/compact` runs Antigravity's own `/compact`.
- `/usage` shows your Antigravity quotas (five-hour and weekly, per model group, from `agy usage`).
- OMP's `composer.predictions` offers suggested next messages in the empty composer. Tab or Right
  inserts one without sending it. With agy 1.5.29+, this uses an extra headless request on the same
  model (low effort when available). Disable it in OMP settings to avoid the extra usage.
- The session is named after Antigravity's conversation title until you name it yourself.
- Directories added with `/add-dir` or `--add-dir` are part of Antigravity's workspace in new
  conversations.

Antigravity's tool calls are shown with OMP's own tool cards:

| Antigravity tool | Shown as |
| --- | --- |
| `run_command` | bash, with the working directory, intent, duration and exit code when reported |
| `read_file` | read, with native line numbers and a warning for byte-truncated ranges |
| `edit_file`, `write_file` in append mode | edit, with a diff |
| `write_file` | write |
| `update_steps` | todo: a first plan can start an empty list. With an existing OMP list, only a matching title or explicit task reference advances a task. Short goals never replace the list or add a separate phase. |
| `ask_question` | OMP's ask dialog; the answer continues the reply |
| `manage_task`, `manage_subagents`, `swarm` | Antigravity task actions show the action and task ID, not an OMP job link. Only output shared by Antigravity appears. `swarm add` shows as task. |
| `invoke_subagent`, `schedule` | task launch or scheduling receipt, not a completion report |
| `run_workflow` | eval (Python) |
| `search_web` | web search |
| `send_message` | write to `agent://<id>` |
| `define_subagent` | write of `agents/<name>.md` |

These calls run inside Antigravity. OMP displays them and never runs them itself.

### Let Antigravity request OMP tools

For native jobs, waits and phased todos **with Gemini as the main model**, add this to your
global `~/.omp/agent/antigravity-acp/config.json` and restart OMP:

```json
{ "ompTools": ["task", "wait", "todo", "read", "write"] }
```

For normal prompts the editor provides a short guide preferring the enabled tools for new work.
You can also ask explicitly: “Use `omp_todo` to show my existing list, then use `omp_task` to
delegate the first open item and `omp_wait` for the result.” `omp_read` and `omp_write` include
OMP paths such as `agent://`. Only grant tools you want Antigravity to use.

`/antigravity status` shows how many calls were handed to OMP on the current connection.
Antigravity's own `task-…` jobs stay with Antigravity. The Agent Hub worker tray shows agents,
not every background command.

These are optional tools on the `omp_native` MCP server. OMP validates, approves and executes
them in the current session. Concurrent requests can appear together in one reply, with a
separate result for each call. Ask for `omp_batch` to group up to eight independent `read`,
`grep`, `glob`, `bash` or `todo` calls from your enabled tools. The optional `eval` grant
allows Python and JS in OMP's persistent kernel. Antigravity still chooses tools and can use its own instead.
The bridge is off by default, unavailable to workers and disabled with `sandbox: true`.

### Workers and model switches

To run Gemini **as an OMP worker**, keep a model that calls OMP tools (e.g. Astra or Google AI
Ultra) in the main session. Type `^` and pick the Antigravity model in the composer. For example:

> Have ^agy/gemini-4-neon:low check the build output and report the first failure.

OMP owns the Task job, workspace, transcript, progress and final result. Use **Agent Hub** (Alt+A)
to message or stop it. The parent can follow up via `agent://<name>` even after restarting OMP
for workers OMP can revive. Messages may wait for the current Antigravity turn to finish.

Use general-purpose, plain-text tasks. The worker receives the shared task context and its
assignment, not OMP's system prompt. Antigravity still runs the tools. Restricted or specialist
workers and tasks requiring structured `yield` need a native OMP model. A headless worker
cannot approve an interactive permission request. Stopping it cancels its ACP turn, not any
independent workers Antigravity may have launched.

Switching providers carries over conversation history, not running agents. Check **Agent Hub**
(Alt+A) before starting replacements. Native OMP agents stay with OMP. Antigravity's newly
observed workers appear as `Agy-` monitors and in `/antigravity status` when the CLI exposes
their local records. Open the monitor's transcript for reported tool activity and the final reply.
Agent Hub counts observed model responses and tools and shows recorded usage at known list prices.
These are observations, not a second execution. A missing monitor does not prove that work has stopped.

Stopping a monitor or interrupting a parent reply **does not stop an Antigravity worker**.
Use Antigravity to manage its workers. `/antigravity restart` stops the extension's runtimes,
interrupting all their conversations. The monitors do not support Agent Hub chat or revival.

### Commands

| Command | Description |
| --- | --- |
| `/antigravity` | Menu of the commands below. |
| `/antigravity model [id[:level]]` | Switch to an Antigravity model. |
| `/antigravity effort [level]` | Set the reasoning level. |
| `/antigravity mode [mode]` | Antigravity mode for this session: `default`, `accept-edits`, `auto`, `plan`. |
| `/antigravity sessions [id]` | Continue an earlier Antigravity conversation of this project. |
| `/antigravity commands` | Run one of Antigravity's own slash commands. |
| `/antigravity send <text>` | Send text to Antigravity as is. |
| `/antigravity steer <text>` | Steer the running turn. |
| `/antigravity compact` | Run Antigravity's `/compact` (same as `/compact`). |
| `/antigravity delegate <task>` | Run a task on Antigravity in the Agent Hub. |
| `/antigravity status` | Model, level, mode, context use and last error. |
| `/antigravity reports` | Pick a local worker from this conversation to read its final reply, including workers parked by earlier versions. |
| `/antigravity refresh` | Discover models again. |
| `/antigravity doctor` | Write a diagnostics report to `~/.omp/agent/antigravity-acp/doctor.md`. |
| `/antigravity restart` | Stop the Antigravity processes. They start again on the next message. |
| `/antigravity logout` | Sign out of Antigravity (`agy logout`). `/login` signs in again. |
| `/antigravity todos` | Restore the original list after an older version replaced it or added an identifiable Antigravity plan under `Tasks`. Run while idle; reloads the session. |

### Sessions

- `omp -c` and `/resume` continue the same Antigravity conversation. A conversation imported with
  `/resume @agy` or `omp --from-agy` continues in Antigravity too (nothing is handed over again).
- If the Antigravity conversation has not seen part of the OMP session (for example earlier
  messages answered by another model), that part is sent once with the next message.
- A message whose turn already ran tools is not sent again automatically.
- Antigravity manages its own context. OMP's automatic and idle compaction pause for `agy` and
  resume with your settings on the next native model turn. No config file is changed.
- Rewinding, editing or forking the OMP branch forks the Antigravity conversation after the same
  turn (Antigravity's own per-turn fork), so it continues from exactly what the branch shows.
- A message you type while Antigravity works goes into the running turn at once (Antigravity's
  steering): even during a quiet wait, the reply ends, your message follows it, and the next
  reply continues the turn. On OMP 19.5.1, running commands move to background jobs at this
  boundary; their output or failure updates the original Bash card instead of repeating the command.
- While Antigravity waits on its own background work (long commands, CI watchers, subagents), the
  reply stays open with the running calls in it, as when an OMP agent waits on its jobs. With
  `timeouts.backgroundAfterMs` set, the reply instead ends after that much silence and the work
  shows as OMP background jobs; when one finishes, the next reply continues the turn.
- Usage is priced at the models' pay-as-you-go list prices from OMP's catalog, as OMP shows
  subscription usage elsewhere; models OMP does not know stay unpriced.
- Antigravity gets the MCP servers of OMP's own MCP configuration (`.omp/mcp.json`, your profile's
  `mcp.json`, root `mcp.json`), with OMP's enable/disable lists and `${VAR}` / `!command` values.
  Servers that use OMP-managed sign-in, `sse`, or a `cwd` are not forwarded (`/antigravity doctor`
  lists them).

## Configuration

Settings are optional. They live in `~/.omp/agent/antigravity-acp/config.json` and, per project,
in `.omp/antigravity-acp.json`. See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) and the
[examples](examples).

## Limitations

- OMP's system prompt does not apply to Antigravity turns. Only tools explicitly requested via
  the optional OMP MCP server run in OMP.
- Antigravity does not send search or workflow results to the editor, so those cards show no result
  text.
- Live tool output relies on an OMP host interface for provider-run tools. Without it, output shows
  after the session is reloaded.
- Replies recorded before version 0.2 have no fork point: rewinding to them starts a new
  Antigravity conversation with the branch handed over.
- Which models are available is decided by Google per account.

Tested with OMP 19.5.1 and Antigravity CLI 1.5.29 on macOS arm64. The offline test suite runs on
Windows, macOS and Linux in CI.

## Documentation

- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): all settings.
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md): common errors and what to do.
- [docs/SECURITY.md](docs/SECURITY.md): what the extension does and does not touch.
- [docs/FINDINGS.md](docs/FINDINGS.md): protocol notes on `agy acp`.

## Development

Requires [Bun](https://bun.sh) 1.3 or later.

```sh
bun install
bun run hooks       # use the repository's git hooks
bun run link-omp    # install this checkout into OMP, again after every commit, merge and checkout
bun run check       # type check
bun run test        # unit and integration tests (no network)
bun run test:live   # tests against a real, signed-in agy
```

See [AGENTS.md](AGENTS.md) for the code layout and conventions.

## License

MIT. See [LICENSE](LICENSE).
