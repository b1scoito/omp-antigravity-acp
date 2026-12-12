# Troubleshooting

Start with `/antigravity doctor`: versions, executable, negotiated protocol, capabilities, the model
roster with levels, the `agy models` comparison, live sessions, the last structured error and the
effective configuration.

Error messages are prefixed with a kind; each has one cause:

| kind | meaning | what to do |
| --- | --- | --- |
| `runtime-unavailable` | `agy` not found or not executable | Install the CLI, or set `agyPath` (absolute) in the global config. |
| `auth-required` | ACP `-32000`: the runtime found no usable login at boot | Run `agy models` in the same terminal as OMP. If agy's log shows the macOS keychain refused access (`exit status 36`), the message says so: see below. The runtime is replaced on the next prompt. The extension never handles credentials. |
| `model-selection` | Model or level not offered, or the runtime did not confirm it | `/antigravity refresh`, then `/antigravity models`. Check `agy models` — availability is per account. |
| `rate-limited` | Google answered RESOURCE_EXHAUSTED / 429 / "quota reached" explicitly | Wait; check `agy usage`. Nothing is retried automatically. See below. |
| `inactivity-timeout` | No update for `timeouts.inactivityMs` while the process was alive | Antigravity was probably retrying upstream silently; check `agy usage` and its log. Raise or disable the timeout if your tasks are long. |
| `first-event-timeout` / `turn-timeout` | Optional limits you configured | Adjust `timeouts`. |
| `runtime-terminated` | The `agy acp` process exited (exit code and stderr tail attached) | It restarts on the next prompt and resumes the conversation. Check `~/.gemini/antigravity-cli/log/acp-server-*.log`. |
| `protocol` | Malformed traffic, an unsupported protocol version, or a missing capability | Report with a protocol log (below). |
| `replay-refused` | OMP tried to send the same message again after its turn ran tools | Intended: repeating it could repeat those actions. Send a new message. |
| `busy` | A turn is running in this session, or the previous cancelled turn has not settled | Wait, or `/antigravity restart`. |

## "No Antigravity models" / agy models missing from `/model`

Run `/antigravity refresh` once. The roster is cached in `~/.omp/agent/antigravity-acp/roster.json`
and shown at startup. If a model is in `agy models` but not in the roster, the doctor lists it
under "in `agy models` but not reachable over ACP" — that is a runtime/account difference.

## 429 RESOURCE_EXHAUSTED while `agy usage` shows quota left

Antigravity retries 429s itself (up to ~8 attempts over ~7 minutes, without any ACP event) and
then ends the turn with a `⚠ …` line, which the extension reports as a `rate-limited` error (OMP
does not retry it). During that time OMP's working indicator says the runtime is quiet but alive. If `agy -p "Reply with OK."` works but OMP turns 429, compare what is being sent: this
extension sends only your message (plus, once, OMP history the conversation has not seen). The 429s seen with OMP's built-in `antigravity-cli` provider
correlate with that provider's request shape, not with quota (docs/FINDINGS.md §5). Do not try to
work around Google-side limits.

## `auth-required` although `agy` works elsewhere (macOS)

`agy acp` reads its login from the macOS keychain once, at startup. A process whose terminal is
detached from your login session (a shell that outlived its terminal app and was re-parented to
`launchd`, SSH, a tmux server started elsewhere) is refused keychain access
(`Failed to load stored token from keyring … exit status 36` in
`~/.gemini/antigravity-cli/log/acp-server-*.log`), so agy reports "not logged in". `agy models` in that
same terminal fails the same way. Start OMP from a new terminal window, or run
`security unlock-keychain` in that shell, then send the message again.

## "Unknown model ID: …"

That is the runtime refusing a model value the session does not offer (docs/FINDINGS.md §4). With
this extension it can only happen if the roster changed between discovery and use; the turn fails
with `model-selection` and asks for `/antigravity refresh`.

## Turn ended immediately after a denied approval

Antigravity ends the turn after a denied tool ("Do not attempt to circumvent this denial"). Send a
new message with different instructions.

## Restored session forgot the model

Antigravity does not persist a conversation's model; the extension re-applies the OMP model and
level before every turn and verifies them.

## Protocol log

Global config:

```json
{ "diagnostics": { "protocolLog": true, "categories": ["protocol"] } }
```

Restart OMP; the path appears in `/antigravity doctor`. Add `"content"`/`"tools"`/`"stderr"` only
when needed — those categories record prompts, replies, tool arguments and outputs. Secret-shaped
strings are redacted in every category. Delete the log when done.

## "The Antigravity CLI (`agy`) was not found"

The extension does not install Antigravity. Install the CLI first, then sign in:

- macOS and Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash`
- Windows (PowerShell): `irm https://antigravity.google/cli/install.ps1 | iex`

Then run `agy login` (or `/login` → "Antigravity (agy CLI)" in OMP). The extension looks for `agy` on
OMP's `PATH`, then at the installer's location (`~/.local/bin/agy`, or
`%LOCALAPPDATA%\agy\bin\agy.exe` on Windows). Anywhere else, set `agyPath` in the global config.

## "Waiting on …" for a long time

Antigravity runs long commands, subagents and workflows in the background and keeps the turn open
until they report back. OMP's working indicator shows what it is waiting on; the turn is not
cancelled for silence meanwhile, and Esc cancels it. With `timeouts.backgroundAfterMs` set, the
reply ends after that much silence and the work shows as OMP background jobs (the job list,
`proc://`); the next reply continues the turn when one finishes, and cancelling one of those jobs
cancels the turn.

## An MCP server is missing in Antigravity

Antigravity gets the servers of OMP's own MCP files only (not servers OMP imports from Claude Code,
Codex, OpenCode or plugins), and not servers that use OMP-managed sign-in, `sse`, or `cwd`.
`/antigravity doctor` lists what was forwarded and why the rest was skipped. A changed MCP
configuration applies to the next Antigravity session (`/antigravity restart`).

## Startup problems

The extension does no work at load time besides reading its cached roster; it starts no process
until a turn or command needs one. If OMP fails to start with this extension, run
`omp --no-extensions -e /path/to/omp-antigravity-acp` and report the error.
