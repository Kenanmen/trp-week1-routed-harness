// Turns the conversation Pi is about to send into SessionFeatures. Reads only; never edits messages.

import type { RequestReason, SessionFeatures, Tier } from "./types.ts";

// Minimal structural types so this file runs without Pi installed (tests use plain objects).
export interface Msg {
	role: string;
	content?: unknown;
	toolName?: string;
	toolCallId?: string;
	isError?: boolean;
	usage?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	provider?: string;
	model?: string;
	toolsAdded?: unknown;
}

const TEST_CMD =
	/\b(pytest|py\.test|tox|nox|unittest|npm (run )?test|yarn test|pnpm test|go test|cargo test|jest|vitest|mocha|make test|phpunit|rspec|ctest|mvn test|gradle test)\b/;
const TEST_FAILED = /(\b\d+ (failed|errors?)\b|\bFAILED\b|\bFAIL\b|AssertionError|Traceback \(most recent call last\))/;
const TEST_PASSED = /(\b\d+ passed\b|\bOK\b|\bPASS\b|ok\s+\S+\s+[\d.]+s)/;
const EXIT_NONZERO = /exit(ed)? (with )?(code|status)[:= ]+([1-9]\d*)/i;
const EDIT_TOOLS = new Set(["edit", "write", "multi_edit", "apply_patch"]);

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((b: any) => (b?.type === "text" ? b.text : b?.type === "thinking" ? b.thinking : b?.type === "toolCall" ? JSON.stringify(b.arguments ?? {}) : ""))
		.join("\n");
}

function charsOf(m: Msg): number {
	let n = textOf(m.content).length;
	if (m.toolsAdded) n += JSON.stringify(m.toolsAdded).length;
	return n;
}

export function estimateTokens(chars: number): number {
	return Math.ceil(chars / 4);
}

interface ToolEvent {
	name: string;
	args: Record<string, unknown>;
	isError: boolean;
	text: string;
	turn: number;
}

/** Pair each tool result with the call that produced it. */
export function toolEvents(messages: readonly Msg[]): ToolEvent[] {
	const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
	const events: ToolEvent[] = [];
	let turn = 0;
	for (const m of messages) {
		if (m.role === "assistant") {
			turn++;
			if (Array.isArray(m.content)) {
				for (const b of m.content as any[]) {
					if (b?.type === "toolCall") calls.set(b.id, { name: b.name, args: b.arguments ?? {} });
				}
			}
		} else if (m.role === "toolResult") {
			const call = m.toolCallId ? calls.get(m.toolCallId) : undefined;
			events.push({
				name: m.toolName || call?.name || "?",
				args: call?.args ?? {},
				isError: Boolean(m.isError),
				text: textOf(m.content),
				turn,
			});
		}
	}
	return events;
}

function commandOf(e: ToolEvent): string {
	return String(e.args.command ?? e.args.cmd ?? "");
}

export function isFailedCommand(e: ToolEvent): boolean {
	return e.name === "bash" && (e.isError || EXIT_NONZERO.test(e.text));
}

export function testRunResult(e: ToolEvent): "pass" | "fail" | null {
	if (e.name !== "bash" || !TEST_CMD.test(commandOf(e))) return null;
	if (e.isError || TEST_FAILED.test(e.text) || EXIT_NONZERO.test(e.text)) return "fail";
	if (TEST_PASSED.test(e.text)) return "pass";
	return null;
}

function pathsOf(e: ToolEvent): string[] {
	const out: string[] = [];
	for (const k of ["path", "file_path", "filePath", "file"]) if (typeof e.args[k] === "string") out.push(e.args[k] as string);
	if (Array.isArray(e.args.paths)) for (const p of e.args.paths) if (typeof p === "string") out.push(p);
	const cmd = commandOf(e);
	if (cmd) out.push(cmd);
	return out;
}

export interface RouterMemory {
	callIndex: number;
	lastCallAt: number | null;
	lastTier: Tier | null;
	lastPromptTokens: number;
	outputs: number[];
	compactedSinceLastCall: boolean;
	lastRouteKey: string | null;
	routeChangedSinceLastCall: boolean;
	spentUsd: number;
	callsSinceLastSwitch: number | null;
	strongCalls: number;
	latencyA: number[];
	cleanTurnsOnCurrentTier: number;
	toolEventsSeen: number;
}

export function newMemory(): RouterMemory {
	return {
		callIndex: 0,
		lastCallAt: null,
		lastTier: null,
		lastPromptTokens: 0,
		outputs: [],
		compactedSinceLastCall: false,
		lastRouteKey: null,
		routeChangedSinceLastCall: false,
		spentUsd: 0,
		callsSinceLastSwitch: null,
		strongCalls: 0,
		latencyA: [],
		cleanTurnsOnCurrentTier: 0,
		toolEventsSeen: 0,
	};
}

export function prefixTokens(messages: readonly Msg[]): number {
	let lastAssistant = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === "assistant" && messages[i].usage && (messages[i].usage!.input + messages[i].usage!.cacheRead) > 0) {
			lastAssistant = i;
			break;
		}
	}
	let chars = 0;
	if (lastAssistant < 0) {
		for (const m of messages) chars += charsOf(m);
		return estimateTokens(chars);
	}
	const u = messages[lastAssistant].usage!;
	for (const m of messages.slice(lastAssistant + 1)) chars += charsOf(m);
	return u.input + u.cacheRead + u.cacheWrite + u.output + estimateTokens(chars);
}

export function extractFeatures(
	messages: readonly Msg[],
	mem: RouterMemory,
	reason: RequestReason,
	retryError: SessionFeatures["retryError"],
	now: number,
	explorationGraceTurns = 10,
): SessionFeatures {
	const events = toolEvents(messages);
	const recent = events.slice(-5);
	const tests = events.map(testRunResult).filter((r): r is "pass" | "fail" => r !== null);
	let failingInARow = 0;
	for (let i = tests.length - 1; i >= 0 && tests[i] === "fail"; i--) failingInARow++;

	const editCounts = new Map<string, number>();
	for (const e of events.filter((e) => EDIT_TOOLS.has(e.name)).slice(-15)) {
		const p = String(e.args.path ?? e.args.file_path ?? "");
		if (p) editCounts.set(p, (editCounts.get(p) ?? 0) + 1);
	}

	// Progress = a successful edit or a passing test run. Count assistant turns since the last one.
	const totalTurns = messages.filter((m) => m.role === "assistant").length;
	// Before the first edit or test run the agent is exploring, which is normal: allow a grace period.
	let lastProgressTurn = -1;
	for (const e of events) {
		if ((EDIT_TOOLS.has(e.name) && !e.isError) || testRunResult(e) === "pass") lastProgressTurn = e.turn;
	}
	const startedWork = events.some((e) => EDIT_TOOLS.has(e.name) || testRunResult(e) !== null);
	if (lastProgressTurn < 0) lastProgressTurn = startedWork ? 0 : explorationGraceTurns;

	const touched = new Set<string>();
	for (const e of events) for (const p of pathsOf(e)) touched.add(p);
	const userTexts = messages.filter((m) => m.role === "user").map((m) => textOf(m.content));

	return {
		reason,
		callIndex: mem.callIndex,
		prefixTokens: prefixTokens(messages),
		lastPromptTokens: mem.lastPromptTokens,
		expectedOutputTokens: mem.outputs.length ? Math.round(mem.outputs.slice(-5).reduce((a, b) => a + b, 0) / Math.min(5, mem.outputs.length)) : 800,
		secondsSinceLastCall: mem.lastCallAt === null ? null : (now - mem.lastCallAt) / 1000,
		lastTier: mem.lastTier,
		compactedSinceLastCall: mem.compactedSinceLastCall,
		routeChangedSinceLastCall: mem.routeChangedSinceLastCall,
		failedCommandsRecent: recent.filter(isFailedCommand).length,
		failingTestRunsInARow: failingInARow,
		lastTestRunPassed: tests.length ? tests[tests.length - 1] === "pass" : null,
		maxEditsSameFile: Math.max(0, ...editCounts.values()),
		turnsWithoutProgress: Math.max(0, totalTurns - lastProgressTurn),
		cleanTurnsOnCurrentTier: mem.cleanTurnsOnCurrentTier,
		touchedPaths: [...touched],
		pathsInTaskText: userTexts,
		spentUsd: mem.spentUsd,
		callsSinceLastSwitch: mem.callsSinceLastSwitch,
		strongCallsSoFar: mem.strongCalls,
		recentLatencyA: mem.latencyA,
		retryError,
	};
}

/** Update the clean-turn counter from tool results that arrived since the last call. */
export function updateCleanTurns(messages: readonly Msg[], mem: RouterMemory): void {
	const events = toolEvents(messages);
	const fresh = events.slice(mem.toolEventsSeen);
	mem.toolEventsSeen = events.length;
	const trouble = fresh.some((e) => isFailedCommand(e) || testRunResult(e) === "fail");
	mem.cleanTurnsOnCurrentTier = trouble ? 0 : mem.cleanTurnsOnCurrentTier + 1;
}

export function classifyError(message: string | undefined): SessionFeatures["retryError"] {
	if (!message) return null;
	if (/\b413\b|too large|request entity|payload too large/i.test(message)) return "413";
	if (/\b429\b|rate.?limit|quota|resource.?exhausted/i.test(message)) return "429";
	if (/\b503\b|overloaded|unavailable/i.test(message)) return "503";
	return "other";
}
