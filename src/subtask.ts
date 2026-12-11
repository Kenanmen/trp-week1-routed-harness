// Second routing level: a sub-task runs in a fresh Pi process that receives a written spec, not the
// parent's history. The spec is the one place this plugin assembles context.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { estimateTokens } from "./signals.ts";

export interface SubtaskParams {
	goal: string;
	known_facts?: string;
	files?: string[];
	done_when?: string;
}

export function buildSpec(p: SubtaskParams, maxTokens: number): string {
	const parts = [
		"# Sub-task spec",
		"You are working on one part of a larger coding task. You do not see the parent conversation.",
		"",
		"## Goal",
		p.goal.trim(),
		"",
		"## What the parent already found (do not rediscover it)",
		(p.known_facts ?? "Nothing recorded.").trim(),
		"",
		"## Files involved",
		(p.files?.length ? p.files.map((f) => `- ${f}`).join("\n") : "- not specified"),
		"",
		"## Done when",
		(p.done_when ?? "The goal is met. Reply with a short summary of what you changed and what you verified.").trim(),
	];
	let spec = parts.join("\n");
	const maxChars = maxTokens * 4;
	if (spec.length > maxChars) spec = spec.slice(0, maxChars) + "\n[spec truncated to the policy's max_spec_tokens]";
	return spec;
}

export function specTokens(spec: string): number {
	return estimateTokens(spec.length);
}

/** How to start Pi again from inside Pi (same approach as Pi's subagent example). */
export function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	if (script && existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	const exe = basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(exe)) return { command: process.execPath, args };
	return { command: "pi", args };
}

export interface ChildResult {
	ok: boolean;
	text: string;
	exitCode: number | null;
}

/** Run the child Pi in JSON print mode and return its final assistant text. */
export function runChild(
	spec: string,
	extensionPath: string,
	env: NodeJS.ProcessEnv,
	cwd: string,
	signal?: AbortSignal,
): Promise<ChildResult> {
	const args = ["--mode", "json", "-p", "--no-session", "--extension", extensionPath, "--model", "copperline/auto"];
	const inv = piInvocation(args);
	return new Promise((resolve) => {
		const proc = spawn(inv.command, inv.args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
		let buf = "";
		let lastText = "";
		proc.stdout.on("data", (d) => {
			buf += d.toString();
			let i: number;
			while ((i = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				try {
					const ev = JSON.parse(line);
					const m = ev?.message;
					if (ev?.type === "message_end" && m?.role === "assistant" && Array.isArray(m.content)) {
						const t = m.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
						if (t.trim()) lastText = t;
					}
				} catch {
					/* not JSON */
				}
			}
		});
		signal?.addEventListener("abort", () => proc.kill("SIGTERM"));
		proc.on("error", (e) => resolve({ ok: false, text: `Could not start sub-task: ${e.message}`, exitCode: null }));
		proc.on("close", (code) => resolve({ ok: code === 0, text: lastText || "(sub-task gave no final text)", exitCode: code }));
		proc.stdin.end(spec);
	});
}
