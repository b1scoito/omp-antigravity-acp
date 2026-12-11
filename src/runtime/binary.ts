/**
 * Explicit executable resolution. The extension never downloads, patches or substitutes a runtime:
 * it uses the configured absolute path, else the first `agy` on PATH, else the official installer's
 * default location, resolved to its real path.
 */

import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AgyError } from "../acp/errors.ts";

export interface ResolvedBinary {
	/** Path as configured, found on PATH or at the installer's default location. */
	path: string;
	/** Symlink-resolved path that is executed. */
	realPath: string;
	source: "config" | "PATH" | "default location";
}

/**
 * Where the official installer puts `agy` (https://antigravity.google/docs/getting-started):
 * `~/.local/bin/agy` on macOS and Linux, `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows. Used when
 * OMP's environment does not have that directory on PATH (e.g. launched from a desktop app).
 */
export function defaultAgyLocation(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
	if (platform === "win32") return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "agy", "bin", "agy.exe");
	return join(home, ".local", "bin", "agy");
}

export const AGY_INSTALL_HINT =
	"Install it first (https://antigravity.google/docs/getting-started): `curl -fsSL https://antigravity.google/cli/install.sh | bash` on macOS and Linux, `irm https://antigravity.google/cli/install.ps1 | iex` in Windows PowerShell. Then sign in with `agy login`, or set \"agyPath\" in the global config.";

export function resolveAgyBinary(configured: string | undefined, pathEnv = process.env.PATH ?? process.env.Path ?? ""): ResolvedBinary {
	let candidate: string | undefined;
	let source: ResolvedBinary["source"];
	if (configured) {
		candidate = configured;
		source = "config";
	} else {
		candidate = Bun.which("agy", { PATH: pathEnv }) ?? undefined;
		source = "PATH";
		if (!candidate && existsSync(defaultAgyLocation())) {
			candidate = defaultAgyLocation();
			source = "default location";
		}
		if (!candidate) {
			throw new AgyError("runtime-unavailable", `The Antigravity CLI (\`agy\`) was not found on PATH or at ${defaultAgyLocation()}. ${AGY_INSTALL_HINT}`);
		}
	}
	let realPath: string;
	try {
		realPath = realpathSync(candidate);
		if (!statSync(realPath).isFile()) throw new Error("not a regular file");
		accessSync(realPath, constants.X_OK);
	} catch (error) {
		throw new AgyError("runtime-unavailable", `Antigravity CLI at ${candidate} is not an executable file: ${(error as Error).message}`);
	}
	return { path: candidate, realPath, source };
}

export interface CommandResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

/** Run the binary with fixed argv (no shell), bounded by `timeoutMs`. */
export async function runAgyCommand(binary: string, args: readonly string[], env: Record<string, string>, timeoutMs: number): Promise<CommandResult> {
	const child = Bun.spawn([binary, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGTERM");
	}, timeoutMs);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	clearTimeout(timer);
	return { exitCode: timedOut ? null : exitCode, stdout, stderr, timedOut };
}

/** `agy --version` → "1.5.29" (no network). */
export async function probeAgyVersion(binary: string, env: Record<string, string>): Promise<string | undefined> {
	const result = await runAgyCommand(binary, ["--version"], env, 10_000);
	if (result.exitCode !== 0) return undefined;
	const match = /\d+\.\d+\.\d+(?:[-+.][\w.]+)?/.exec(result.stdout);
	return match?.[0];
}

export interface CliModel {
	id: string;
	name: string;
}

/**
 * `agy models` (contacts Google; only run on explicit refresh/doctor). Output: "Fetching available
 * models..." then `<id>\t<name>` rows.
 */
export async function listCliModels(binary: string, env: Record<string, string>): Promise<{ models: CliModel[]; error?: string }> {
	const result = await runAgyCommand(binary, ["models"], env, 60_000);
	if (result.exitCode !== 0) {
		return { models: [], error: result.timedOut ? "`agy models` timed out" : `\`agy models\` exited with ${result.exitCode}: ${result.stderr.trim().slice(0, 300)}` };
	}
	const models: CliModel[] = [];
	for (const line of result.stdout.split("\n")) {
		const tab = line.indexOf("\t");
		if (tab <= 0) continue;
		const id = line.slice(0, tab).trim();
		const name = line.slice(tab + 1).trim();
		if (/^[\w.:/-]+$/.test(id)) models.push({ id, name });
	}
	return { models };
}
