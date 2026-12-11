/**
 * `/login` for Antigravity: runs the official `agy login` (Google sign-in, stored by agy in its own
 * credential store, the keychain on macOS). OMP keeps only a marker that sign-in happened; no token
 * ever passes through the extension.
 */

import type { OAuthLoginCallbacks } from "@oh-my-pi/pi-ai";
import { AgyError } from "../acp/errors.ts";
import { runAgyCommand } from "../runtime/binary.ts";

/** What OMP stores for the provider: a marker, never a credential (agy keeps the real login). */
export const LOGIN_MARKER = "agy-cli-login";

/** "Signed in as …" when agy has a login (exit 0), else undefined. */
export async function agyLoginStatus(binary: string, env: Record<string, string>): Promise<string | undefined> {
	const result = await runAgyCommand(binary, ["login", "--status"], env, 15_000);
	if (result.exitCode !== 0) return undefined;
	return result.stdout.trim() || "Signed in";
}

const AUTH_URL = /https:\/\/\S+/;

export async function agyLogin(callbacks: OAuthLoginCallbacks, binary: string, env: Record<string, string>): Promise<string> {
	const status = await agyLoginStatus(binary, env);
	if (status) {
		callbacks.onProgress?.(status);
		return LOGIN_MARKER;
	}
	// `--no-browser`: agy prints the Google sign-in URL and reads the authorization code from stdin.
	const child = Bun.spawn([binary, "login", "--no-browser"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
	const abort = () => child.kill("SIGTERM");
	callbacks.signal?.addEventListener("abort", abort, { once: true });
	try {
		const output: string[] = [];
		const decoder = new TextDecoder();
		const reader = child.stdout.getReader();
		let url: string | undefined;
		while (!url) {
			const { value, done } = await reader.read();
			if (done) break;
			output.push(decoder.decode(value, { stream: true }));
			url = AUTH_URL.exec(output.join(""))?.[0];
		}
		if (!url) {
			const stderr = await new Response(child.stderr).text();
			throw new AgyError("auth-required", `agy login did not offer a sign-in URL: ${(stderr || output.join("")).trim().slice(-500)}`);
		}
		callbacks.onAuth?.({ url, instructions: "Sign in with Google, then paste the authorization code (or the full callback URL)." });
		const code = await callbacks.onPrompt({ message: "Paste the authorization code (or full callback URL)" });
		child.stdin.write(`${code.trim()}\n`);
		await child.stdin.end();
		const drained = (async () => {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) return;
				output.push(decoder.decode(value, { stream: true }));
			}
		})();
		const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), drained]);
		if (exitCode !== 0) {
			throw new AgyError("auth-required", `agy login failed: ${(stderr || output.join("")).trim().split("\n").at(-1) ?? `exit ${exitCode}`}`);
		}
		const signedIn = await agyLoginStatus(binary, env);
		if (!signedIn) throw new AgyError("auth-required", "agy login finished but agy reports no sign-in");
		callbacks.onProgress?.(signedIn);
		return LOGIN_MARKER;
	} finally {
		callbacks.signal?.removeEventListener("abort", abort);
		if (child.exitCode === null) child.kill("SIGTERM");
	}
}
