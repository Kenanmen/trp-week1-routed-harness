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
	/** Bounds: A's cache covering every previous prompt (low) and no cache at all (high). */
	estimated_cost_pinned_to_A_range_usd: { perfect_cache: number; no_cache: number };
	/** The cache-hit share and output scaling the central estimate used, and where each came from. */
	estimated_cost_pinned_to_A_basis: { cache_hit_share: number; cache_source: string; output_scale: number; output_source: string };
	estimated_cost_pinned_to_A_note: string;
	median_latency_ms: number;
	/** Calls made by sub-tasks (their own traces hold the details); counted against this task's budget. */
	subtasks: { count: number; calls: number; strong_calls: number; reference_cost_usd: number; actual_cost_usd: number; stopped: number };
}

export function buildReceipt(records: TraceRecord[], policy: Policy, session: string, engine: string): Receipt {
	const usage = records.filter((r): r is UsageRecord => (r as any).type === "usage" && !(r as any).error);
	const decisions = records.filter((r): r is DecisionRecord => (r as any).type === "decision");
	const mix: Record<string, number> = {};
	const tok = { input_uncached: 0, cache_read: 0, cache_write: 0, output: 0 };
	const cost = { uncached_input: 0, cached_input: 0, output: 0, total: 0 };
	let actual = 0;
	let paidCalls = 0;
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
	}
	const pinned = estimatePinnedToA(usage, policy);
	const subs = records.filter((r) => (r as any).type === "subtask_usage") as any[];
	const subtasks = {
		count: subs.length,
		calls: subs.reduce((s, r) => s + (r.calls ?? 0), 0),
		strong_calls: subs.reduce((s, r) => s + (r.strong_calls ?? 0), 0),
		reference_cost_usd: subs.reduce((s, r) => s + (r.reference_cost_usd ?? 0), 0),
		actual_cost_usd: subs.reduce((s, r) => s + (r.actual_cost_usd ?? 0), 0),
		stopped: subs.filter((r) => r.stopped_reason).length,
	};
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
		estimated_cost_pinned_to_A_usd: pinned.central,
		estimated_cost_pinned_to_A_range_usd: { perfect_cache: pinned.perfectCache, no_cache: pinned.noCache },
		estimated_cost_pinned_to_A_basis: pinned.basis,
		estimated_cost_pinned_to_A_note:
			"ESTIMATE: this run's prompts priced at A's rates, using A's measured cache-hit share and output length where the trace has them. A pinned run takes a different path (more or fewer calls), which no estimate from this trace can see. Not a measured run.",
		median_latency_ms: lat.length ? lat[Math.floor(lat.length / 2)] : 0,
		subtasks,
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
		`  Staying pinned to A would have cost about $${r.estimated_cost_pinned_to_A_usd.toFixed(4)} (estimate; $${r.estimated_cost_pinned_to_A_range_usd.perfect_cache.toFixed(4)} with a perfect cache, $${r.estimated_cost_pinned_to_A_range_usd.no_cache.toFixed(4)} with none).`,
		...(r.subtasks.count
			? [`  Sub-tasks: ${r.subtasks.count} (${r.subtasks.stopped} stopped by the router), ${r.subtasks.calls} calls, ${r.subtasks.strong_calls} on A, reference cost $${r.subtasks.reference_cost_usd.toFixed(4)} (not included above; counted against this task's ceiling and budget).`]
			: []),
		`    Basis: cache share ${(r.estimated_cost_pinned_to_A_basis.cache_hit_share * 100).toFixed(0)}% from ${r.estimated_cost_pinned_to_A_basis.cache_source}; output x${r.estimated_cost_pinned_to_A_basis.output_scale.toFixed(2)} from ${r.estimated_cost_pinned_to_A_basis.output_source}. A pinned run can take a different number of calls.`,
	].join("\n");
}

/** Was this call served by model A (any of A's routes)? */
function isA(u: UsageRecord, policy: Policy): boolean {
	return policy.models.A.routes.some((r) => r.provider === u.provider && r.id === u.model);
}

/**
 * Pinned-to-A estimate. Version 1 assumed A's cache covered every previous prompt (a perfect cache)
 * and reused the routed run's output counts. On copier-org__copier-2646 it gave about $0.028, while
 * the real A run cost $0.046. Now:
 * (1) the cached share is A's MEASURED share of carried-over prompt tokens read from cache, from A
 *     calls in this trace (at least 3); else the run's measured share across all calls; else 0;
 * (2) output on calls B served is scaled by A's mean output / B's mean output in this trace (A's
 *     output includes Gemini thinking tokens) when both have at least 3 calls; else 1.
 * The perfect-cache and no-cache bounds are reported beside it.
 */
export function estimatePinnedToA(usage: UsageRecord[], policy: Policy) {
	const A = policy.models.A;
	let carried = 0, carriedRead = 0, carriedA = 0, carriedReadA = 0, aWarmCalls = 0;
	let outA = 0, nA = 0, outB = 0, nB = 0;
	let prev = 0;
	for (const u of usage) {
		const prompt = u.tokens.input_uncached + u.tokens.cache_read + u.tokens.cache_write;
		const carry = Math.min(prev, prompt);
		const read = Math.min(u.tokens.cache_read, carry);
		carried += carry;
		carriedRead += read;
		if (isA(u, policy)) {
			outA += u.tokens.output;
			nA++;
			if (carry > 0) {
				carriedA += carry;
				carriedReadA += read;
				aWarmCalls++;
			}
		} else {
			outB += u.tokens.output;
			nB++;
		}
		prev = prompt;
	}
	let share = 0;
	let cacheSource = "no measured cache reads (assumed none)";
	if (aWarmCalls >= 3 && carriedA > 0) {
		share = carriedReadA / carriedA;
		cacheSource = `A's own calls in this trace (${aWarmCalls})`;
	} else if (carried > 0 && carriedRead > 0) {
		share = carriedRead / carried;
		cacheSource = "all calls in this trace (fewer than 3 A calls)";
	}
	let scale = 1;
	let outputSource = "output counts as recorded (fewer than 3 calls on A or on B)";
	if (nA >= 3 && nB >= 3 && outB > 0) {
		scale = outA / nA / (outB / nB);
		outputSource = `A/B mean output in this trace (${nA} A calls, ${nB} B calls)`;
	}
	let central = 0, perfect = 0, none = 0;
	prev = 0;
	for (const u of usage) {
		const prompt = u.tokens.input_uncached + u.tokens.cache_read + u.tokens.cache_write;
		const carry = Math.min(prev, prompt);
		const out = isA(u, policy) ? u.tokens.output : u.tokens.output * scale;
		central += callCostUsd(A, prompt, carry * share, out);
		perfect += callCostUsd(A, prompt, carry, out);
		none += callCostUsd(A, prompt, 0, out);
		prev = prompt;
	}
	return {
		central,
		perfectCache: perfect,
		noCache: none,
		basis: { cache_hit_share: share, cache_source: cacheSource, output_scale: scale, output_source: outputSource },
	};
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
