/**
 * Explicit executable resolution. The extension never downloads, patches or substitutes a runtime:
 * it uses the configured absolute path, else the first `agy` on PATH, resolved to its real path.
 */

import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { AgyError } from "../acp/errors.ts";

export interface ResolvedBinary {
	/** Path as configured or found on PATH. */
	path: string;
	/** Symlink-resolved path that is executed. */
	realPath: string;
	source: "config" | "PATH";
}

export function resolveAgyBinary(configured: string | undefined, pathEnv = process.env.PATH ?? ""): ResolvedBinary {
	let candidate: string | undefined;
	let source: ResolvedBinary["source"];
	if (configured) {
		candidate = configured;
		source = "config";
	} else {
		candidate = Bun.which("agy", { PATH: pathEnv }) ?? undefined;
		source = "PATH";
		if (!candidate) {
			throw new AgyError(
				"runtime-unavailable",
				"The Antigravity CLI (`agy`) was not found on PATH. Install it from https://antigravity.google/docs/cli or set \"agyPath\" in the global config.",
			);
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
