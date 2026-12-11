import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPolicy } from "../src/policy.ts";
import type { Msg } from "../src/signals.ts";
import type { SessionFeatures } from "../src/types.ts";

export const policy = loadPolicy(join(import.meta.dirname, "..", "policy", "policy.yaml"));

export function tmp(): string {
	return mkdtempSync(join(tmpdir(), "copperline-test-"));
}

export function features(over: Partial<SessionFeatures> = {}): SessionFeatures {
	return {
		reason: "continuation",
		callIndex: 5,
		prefixTokens: 60_000,
		lastPromptTokens: 58_500,
		expectedOutputTokens: 1_000,
		secondsSinceLastCall: 10,
		lastTier: "B",
		compactedSinceLastCall: false,
		routeChangedSinceLastCall: false,
		failedCommandsRecent: 0,
		failingTestRunsInARow: 0,
		lastTestRunPassed: null,
		maxEditsSameFile: 0,
		turnsWithoutProgress: 0,
		cleanTurnsOnCurrentTier: 0,
		touchedPaths: [],
		pathsInTaskText: [],
		spentUsd: 0,
		callsSinceLastSwitch: null,
		strongCallsSoFar: 0,
		recentLatencyA: [],
		retryError: null,
		...over,
	};
}

let n = 0;
export function user(text: string): Msg {
	return { role: "user", content: text };
}
export function assistantCall(tool: string, args: Record<string, unknown>, usage = { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }): Msg {
	return { role: "assistant", content: [{ type: "toolCall", id: `c${++n}`, name: tool, arguments: args }], usage };
}
export function toolResult(text: string, isError = false): Msg {
	return { role: "toolResult", toolCallId: `c${n}`, toolName: "", content: [{ type: "text", text }], isError };
}
