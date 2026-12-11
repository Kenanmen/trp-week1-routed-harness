// Second routing level: a sub-task runs in a fresh Pi process that receives a written spec, not the
// parent's history. The spec is the one place this plugin assembles context.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { estimateTokens } from "./signals.ts";
import type { Policy, SessionFeatures } from "./types.ts";

/** Marker the child prints on stderr when its own router decides the sub-task should end. */
export const STOP_MARKER = "COPPERLINE_SUBTASK_STOP";

/**
 * Should this sub-task stop? Checked in the child before each call (it has the session features).
 * Returns the reason in plain words, or null to carry on.
 */
export function subtaskStopReason(
	limits: Policy["subtasks"],
	f: Pick<SessionFeatures, "turnsWithoutProgress" | "lastTestRunPassed">,
	callsSoFar: number,
	elapsedSeconds: number,
): string | null {
	if (callsSoFar >= limits.maxCalls) return `reached the sub-task call cap (${limits.maxCalls} calls)`;
	if (elapsedSeconds >= limits.maxSeconds) return `reached the sub-task time cap (${limits.maxSeconds} s)`;
	if (f.lastTestRunPassed === true && f.turnsWithoutProgress >= limits.stopTurnsAfterTestsPass)
		return `tests passed and nothing changed for ${f.turnsWithoutProgress} turns (limit ${limits.stopTurnsAfterTestsPass}): treating the sub-task as done`;
	if (f.turnsWithoutProgress >= limits.maxTurnsWithoutProgress)
		return `${f.turnsWithoutProgress} turns without progress (limit ${limits.maxTurnsWithoutProgress})`;
	return null;
}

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

export interface ChildCall {
	provider: string;
	model: string;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
	error: boolean;
}

export interface ChildResult {
	ok: boolean;
	text: string;
	exitCode: number | null;
	/** Every model call the child made, read from its JSON output (works even if it is killed). */
	calls: ChildCall[];
	/** Why the parent stopped it, or null if it finished on its own. */
	stoppedReason: string | null;
}

export interface ChildLimits {
	/** Parent-side backstop: kill after this many assistant messages. */
	maxCalls: number;
	maxSeconds: number;
}

/** What the parent model reads when the router stopped a sub-task. */
export function stoppedText(reason: string, calls: number, lastText: string): string {
	return [
		`The router stopped this sub-task after ${calls} model calls: ${reason}.`,
		`Its last message was:`,
		lastText.trim() || "(no text)",
		``,
		`Any files it changed are still in the working tree. Check them (for example with git diff) and finish the task yourself; do not start the same sub-task again.`,
	].join("\n");
}

/** Run the child Pi in JSON print mode and return its final assistant text. */
export function runChild(
	spec: string,
	extensionPath: string,
	env: NodeJS.ProcessEnv,
	cwd: string,
	signal?: AbortSignal,
	limits: ChildLimits = { maxCalls: Number.POSITIVE_INFINITY, maxSeconds: Number.POSITIVE_INFINITY },
	invocation?: { command: string; args: string[] },
): Promise<ChildResult> {
	const args = ["--mode", "json", "-p", "--no-session", "--extension", extensionPath, "--model", "copperline/auto"];
	const inv = invocation ?? piInvocation(args);
	return new Promise((resolve) => {
		const proc = spawn(inv.command, inv.args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
		let buf = "";
		let errBuf = "";
		let lastText = "";
		const calls: ChildCall[] = [];
		let stoppedReason: string | null = null;
		const stop = (reason: string) => {
			if (stoppedReason) return;
			stoppedReason = reason;
			proc.kill("SIGTERM");
			// The child writes its receipt on SIGTERM; give it a moment, then make sure it is gone.
			setTimeout(() => {
				if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			}, 5_000).unref();
		};
		const timer = Number.isFinite(limits.maxSeconds)
			? setTimeout(() => stop(`reached the sub-task time cap (${limits.maxSeconds} s)`), limits.maxSeconds * 1000)
			: null;
		timer?.unref?.();
		proc.stderr.on("data", (d) => {
			errBuf += d.toString();
			let i: number;
			while ((i = errBuf.indexOf("\n")) >= 0) {
				const line = errBuf.slice(0, i);
				errBuf = errBuf.slice(i + 1);
				const at = line.indexOf(STOP_MARKER);
				if (at >= 0) stop(line.slice(at + STOP_MARKER.length).trim() || "the sub-task's router asked to stop");
			}
		});
		proc.stdout.on("data", (d) => {
			buf += d.toString();
			let i: number;
			while ((i = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				try {
					const ev = JSON.parse(line);
					const m = ev?.message;
					if (ev?.type === "message_end" && m?.role === "assistant") {
						if (Array.isArray(m.content)) {
							const t = m.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
							if (t.trim()) lastText = t;
						}
						const u = m.usage ?? {};
						calls.push({
							provider: String(m.provider ?? ""),
							model: String(m.model ?? ""),
							usage: { input: u.input ?? 0, output: u.output ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0 },
							error: m.stopReason === "error" || m.stopReason === "aborted",
						});
						if (calls.length >= limits.maxCalls) stop(`reached the sub-task call cap (${limits.maxCalls} calls)`);
					}
				} catch {
					/* not JSON */
				}
			}
		});
		signal?.addEventListener("abort", () => proc.kill("SIGTERM"));
		proc.on("error", (e) => resolve({ ok: false, text: `Could not start sub-task: ${e.message}`, exitCode: null, calls, stoppedReason }));
		proc.on("close", (code) => {
			if (timer) clearTimeout(timer);
			const text = stoppedReason ? stoppedText(stoppedReason, calls.length, lastText) : lastText || "(sub-task gave no final text)";
			resolve({ ok: code === 0 && !stoppedReason, text, exitCode: code, calls, stoppedReason });
		});
		proc.stdin.end(spec);
	});
}
