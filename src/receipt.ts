// End-of-task receipt and the plain-words explanation behind /route. Both are computed only from
// the trace records, so every number on them can be checked against traces/.

import { callCostUsd } from "./cost.ts";
import type { DecisionRecord, TraceRecord, UsageRecord } from "./trace.ts";
import type { Policy } from "./types.ts";

export interface Receipt {
	type: "receipt";
	session: string;
	policy_version: string;
	engine: string;
	calls: number;
	switches: number;
	model_mix: Record<string, number>;
	tokens: { input_uncached: number; cache_read: number; cache_write: number; output: number };
	cache_hit_rate: number;
	reference_cost_usd: { uncached_input: number; cached_input: number; output: number; total: number };
	actual_cost_usd: number;
	paid_route_calls: number;
	estimated_cost_pinned_to_A_usd: number;
	estimated_cost_pinned_to_A_note: string;
	median_latency_ms: number;
}

export function buildReceipt(records: TraceRecord[], policy: Policy, session: string, engine: string): Receipt {
	const usage = records.filter((r): r is UsageRecord => (r as any).type === "usage" && !(r as any).error);
	const decisions = records.filter((r): r is DecisionRecord => (r as any).type === "decision");
	const mix: Record<string, number> = {};
	const tok = { input_uncached: 0, cache_read: 0, cache_write: 0, output: 0 };
	const cost = { uncached_input: 0, cached_input: 0, output: 0, total: 0 };
	let pinnedA = 0;
	let actual = 0;
	let paidCalls = 0;
	let promptSoFar = 0;
	for (const u of usage) {
		mix[u.model] = (mix[u.model] ?? 0) + 1;
		tok.input_uncached += u.tokens.input_uncached;
		tok.cache_read += u.tokens.cache_read;
		tok.cache_write += u.tokens.cache_write;
		tok.output += u.tokens.output;
		cost.uncached_input += u.reference_cost_usd.uncached_input;
		cost.cached_input += u.reference_cost_usd.cached_input;
		cost.output += u.reference_cost_usd.output;
		cost.total += u.reference_cost_usd.total;
		actual += u.actual_cost_usd ?? 0;
		if ((u.actual_cost_usd ?? 0) > 0) paidCalls++;
		// Pinned-to-A estimate: same tokens, A's prices, and A's cache assumed warm on everything
		// that was already in the previous prompt (a single model never loses its cache to a switch).
		const prompt = u.tokens.input_uncached + u.tokens.cache_read + u.tokens.cache_write;
		const cachedIfPinned = Math.min(promptSoFar, prompt);
		pinnedA += callCostUsd(policy.models.A, prompt, cachedIfPinned, u.tokens.output);
		promptSoFar = prompt;
	}
	const promptTotal = tok.input_uncached + tok.cache_read + tok.cache_write;
	const lat = usage.map((u) => u.latency_ms).sort((a, b) => a - b);
	return {
		type: "receipt",
		session,
		policy_version: policy.version,
		engine,
		calls: usage.length,
		switches: decisions.filter((d) => d.switched).length,
		model_mix: mix,
		tokens: tok,
		cache_hit_rate: promptTotal ? tok.cache_read / promptTotal : 0,
		reference_cost_usd: cost,
		actual_cost_usd: actual,
		paid_route_calls: paidCalls,
		estimated_cost_pinned_to_A_usd: pinnedA,
		estimated_cost_pinned_to_A_note:
			"ESTIMATE: the same token counts priced at A's rates, assuming A's cache would have covered each previous prompt. Not a measured run.",
		median_latency_ms: lat.length ? lat[Math.floor(lat.length / 2)] : 0,
	};
}

export function formatReceipt(r: Receipt): string {
	const mix = Object.entries(r.model_mix)
		.map(([m, n]) => `${m} x${n}`)
		.join(", ");
	return [
		`Routing receipt (policy ${r.policy_version}, engine ${r.engine})`,
		`  Calls: ${r.calls}, switches: ${r.switches}, model mix: ${mix || "none"}`,
		`  Cache hit rate: ${(r.cache_hit_rate * 100).toFixed(1)}%`,
		`  Reference cost: $${r.reference_cost_usd.total.toFixed(4)} (uncached in $${r.reference_cost_usd.uncached_input.toFixed(4)}, cached in $${r.reference_cost_usd.cached_input.toFixed(4)}, out $${r.reference_cost_usd.output.toFixed(4)}). Actually paid: $${r.actual_cost_usd.toFixed(4)}${r.paid_route_calls ? ` (${r.paid_route_calls} call(s) on the paid OpenRouter fallback)` : " (free routes only)"}.`,
		`  Staying pinned to A would have cost about $${r.estimated_cost_pinned_to_A_usd.toFixed(4)} (estimate).`,
	].join("\n");
}

/** Plain-words explanation of the latest decisions, for /route. */
export function explainLatest(records: TraceRecord[], n = 5): string {
	const decisions = records.filter((r): r is DecisionRecord => (r as any).type === "decision").slice(-n);
	if (!decisions.length) return "No routing decisions yet in this session.";
	const usageById = new Map<string, UsageRecord>();
	for (const r of records) if ((r as any).type === "usage") usageById.set((r as UsageRecord).decision_id, r as UsageRecord);
	return decisions
		.map((d) => {
			const u = usageById.get(d.decision_id);
			const verb = d.switched ? `Switched ${d.previous.tier} -> ${d.chosen.tier}` : `Stayed on ${d.chosen.tier}`;
			const lines = [
				`#${d.call_index} ${verb} (${d.chosen.model}, effort ${d.chosen.effort}${d.level === "subtask" ? ", sub-task" : ""}).`,
				`   Why: ${d.policy.rule_text}`,
				`   Engine ${d.engine.output.engine} suggested ${d.engine.output.tier} at ${d.engine.output.confidence.toFixed(2)} (${d.engine.output.why}).`,
			];
			if (d.estimate) lines.push(`   Cost: ${d.estimate.explain}.`);
			if (d.switch_loses.length && d.switched) lines.push(`   This switch lost: ${d.switch_loses.join("; ")}.`);
			if (u) {
				lines.push(
					`   Reported: ${u.tokens.cache_read} cached + ${u.tokens.input_uncached} uncached in, ${u.tokens.output} out, $${u.reference_cost_usd.total.toFixed(5)} at reference prices.`,
				);
			}
			return lines.join("\n");
		})
		.join("\n");
}
