// JSONL decision records. One "decision" record per routed LLM call, then one "usage" record with
// what the provider actually reported, then one "receipt" at the end of the task. Records never
// contain API keys or message text beyond the short task summary.

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CostEstimate, EngineAdvice, PolicyDecision, SessionFeatures, Tier } from "./types.ts";

export interface DecisionRecord {
	type: "decision";
	ts: string;
	session: string;
	decision_id: string;
	level: "call" | "subtask";
	parent_session?: string;
	call_index: number;
	reason: string;
	engine: { name: string; inputs: SessionFeatures; output: EngineAdvice };
	policy: { version: string; rule: string; rule_text: string; floor_tier: Tier | null };
	previous: { tier: Tier | null; model: string | null };
	chosen: { tier: Tier; provider: string; model: string; effort: string; key_slot: string | null; paid_route: boolean };
	switched: boolean;
	/** Effort level differs from the previous call (model may be the same). */
	effort_changed: boolean;
	estimate: CostEstimate | null;
	/** What a switch loses at this point (empty when not switching). */
	switch_loses: string[];
}

export interface UsageRecord {
	type: "usage";
	ts: string;
	session: string;
	decision_id: string;
	provider: string;
	model: string;
	route: string;
	stop_reason: string;
	error?: string;
	tokens: { input_uncached: number; cache_read: number; cache_write: number; output: number };
	latency_ms: number;
	reference_cost_usd: { uncached_input: number; cached_input: number; output: number; total: number };
	actual_cost_usd: number;
	/** estimate.stay or estimate.switch (whichever was chosen) minus the reference cost of the input side. */
	estimate_check: { estimated_usd: number | null; reported_usd: number; cache_hit: boolean } | null;
}

export interface EventRecord {
	type: "event";
	ts: string;
	session: string;
	event: string;
	detail: string;
}

export type TraceRecord = DecisionRecord | UsageRecord | EventRecord | Record<string, unknown>;

export class TraceWriter {
	readonly path: string;
	readonly records: TraceRecord[] = [];

	constructor(dir: string, session: string) {
		mkdirSync(dir, { recursive: true });
		this.path = join(dir, `${session}.jsonl`);
	}

	write(rec: TraceRecord): void {
		this.records.push(rec);
		appendFileSync(this.path, JSON.stringify(rec) + "\n", { encoding: "utf8", mode: 0o600 });
	}
}

/** What a switch at this point throws away. Shown in the decision record and in /route. */
export function switchLosses(fromProvider: string | null, toProvider: string, reason: string, cacheWarm: boolean): string[] {
	if (fromProvider === null) return [];
	const out: string[] = [];
	if (cacheWarm) out.push("the warm prompt cache on the old model (the whole prefix is billed again at full input price)");
	out.push("the old model's thinking blocks (Pi drops another model's thinking after a switch)");
	if (fromProvider !== toProvider) {
		out.push(`provider-specific formatting: tool calls and reasoning are re-serialised from ${fromProvider} to ${toProvider} format`);
		out.push("thought signatures tied to the old provider");
	}
	if (reason === "subtask") out.push("the parent's full history (the sub-task gets only its written spec)");
	return out;
}
