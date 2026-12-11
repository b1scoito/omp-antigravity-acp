# AGENTS.md

Guidance for coding agents and contributors working in this repository.

## What this is

An Oh My Pi (OMP) extension that registers the provider `agy`. Each OMP turn on an `agy/<model>` model
runs one prompt turn on the official Antigravity CLI (`agy acp`) over the Agent Client Protocol
(JSON-RPC over stdio). Antigravity owns inference, context, tools and its agent loop. The extension
translates between ACP and OMP: messages, tool cards, approvals, sessions and models.

There is no build step. OMP loads `src/index.ts` with Bun. `@oh-my-pi/*` imports resolve to the host
OMP at runtime; in this repository they are dev dependencies used for types and tests.

## Layout

| Path | Contents |
| --- | --- |
| `src/index.ts` | Extension entry: provider registration, events, startup discovery. |
| `src/acp/` | ACP wire types, JSON-RPC transport, error classification. |
| `src/runtime/` | `agy` binary resolution, process lifecycle, payload parsing. |
| `src/models/` | Model roster, discovery over ACP, selection, cache. |
| `src/sessions/` | Session manager (runtime pool, restore, replay guard) and turn state machine. |
| `src/omp/` | OMP side: provider stream, message writer, tool-card mapping, input and history handoff, approvals, `/login`, commands, Agent Hub. |
| `src/diagnostics/` | Doctor report, JSONL protocol log, redaction. |
| `src/config/` | Config schema, defaults, loading and validation. |
| `tests/unit/`, `tests/integration/` | Offline tests. Integration tests run against `tests/fixtures/mock-agent.ts`. |
| `tests/live/` | Opt-in tests against a real, signed-in `agy` (`AGY_LIVE=1`). |
| `docs/` | Configuration, troubleshooting, security notes, protocol findings. |

## Commands

```sh
bun install
bun run hooks       # pre-commit: type check and offline tests
bun run link-omp    # opt in: install the checkout into the local OMP after commits, merges, checkouts
bun run check       # tsc --noEmit (strict)
bun run test        # unit + integration
bun run test:live   # real agy; only for changes to protocol handling
npm pack --dry-run  # package contents
```

Run `bun run check` and `bun run test` before every commit. CI runs both on Windows, macOS and Linux.
OMP loads extension changes only on restart (`/reload-plugins` does not reload extension tools or providers).

## Conventions

- TypeScript strict, ES modules, Bun APIs. No runtime dependencies.
- No `any`. Narrow `unknown` with `isRecord` from `src/util/guards.ts` (the only definition).
- Use `Promise.withResolvers`. Do not use `ReturnType<>` for contracts or dynamic imports.
- Prefer `Record` lookups over static `Set`s.
- Tests are deterministic and isolated: no network, no sleeps where an event can be awaited.
- Comments state intent and invariants, not history.
- User-visible text uses OMP's native surfaces (tool cards, error card, dialogs, notifications).
  Do not write status or notices into the transcript.

## Constraints

These are deliberate and should not be changed without discussion:

- Never read, copy or forward Antigravity credentials, tokens or keychain items. Sign-in is done
  by `agy` itself (`agy login`).
- Never call Google APIs directly, proxy inference, or alter Antigravity's system instructions.
- Never fall back to another model silently. Model ids from the runtime are opaque.
- Never re-send a prompt whose turn already ran tools. Upstream rate limits are not retried by OMP.
- Antigravity's tool calls are displayed in OMP and marked as already executed; OMP must never run
  them.
- Permission requests follow OMP's approval settings; anything OMP would ask about is asked.

## Releasing

1. Update `version` in `package.json` and `PLUGIN_VERSION` in `src/version.ts`.
2. Commit, then tag `v<version>` and push the tag.
3. The release workflow checks the versions, runs the tests, attaches the package to a GitHub
   release, and publishes to npm when the `NPM_TOKEN` secret is set.
