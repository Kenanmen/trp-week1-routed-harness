// Switch-cost model. Prices each option for the NEXT call before any switch happens.
//
//   stay   = cached part x cached price + uncached part x input price + expected output x output price
//   switch = whole prefix x the new model's cache-write price (its cache is empty) + expected output x output price
//
// The cache counts as warm only if the last call was on the same model, the gap since that call is
// shorter than the model's cache lifetime, no compaction happened in between, and the call goes to
// the same route (provider) as before: a fallback from NVIDIA to OpenRouter starts a cold cache.

import type { CostEstimate, ModelSpec, SessionFeatures, Tier } from "./types.ts";

const PER_TOKEN = 1 / 1_000_000;
/** Tokens a typical agent step adds to the prefix (one tool result + one assistant message). */
export const TOKENS_ADDED_PER_CALL = 1_500;

export function isCacheWarm(f: SessionFeatures, onTier: Tier, spec: ModelSpec): boolean {
	return (
		f.lastTier === onTier &&
		f.secondsSinceLastCall !== null &&
		f.secondsSinceLastCall < spec.cacheLifetimeSeconds &&
		!f.compactedSinceLastCall &&
		!f.routeChangedSinceLastCall &&
		f.lastPromptTokens > 0
	);
}

/** Cost of one call with `cachedTokens` of the prefix served from cache. */
export function callCostUsd(spec: ModelSpec, prefixTokens: number, cachedTokens: number, outputTokens: number): number {
	const cached = Math.max(0, Math.min(cachedTokens, prefixTokens));
	const uncached = prefixTokens - cached;
	return (cached * spec.cachedInput + uncached * spec.input + outputTokens * spec.output) * PER_TOKEN;
}

/** Cost of the first call on a model whose cache is empty: the whole prefix is written to cache. */
export function coldCallCostUsd(spec: ModelSpec, prefixTokens: number, outputTokens: number): number {
	return (prefixTokens * spec.cacheWrite + outputTokens * spec.output) * PER_TOKEN;
}

/** Cost of a later call once the cache on `spec` is warm (only the newest messages are uncached). */
function steadyCallCostUsd(spec: ModelSpec, prefixTokens: number, outputTokens: number): number {
	return callCostUsd(spec, prefixTokens, Math.max(0, prefixTokens - TOKENS_ADDED_PER_CALL), outputTokens);
}

export function estimateStayVsSwitch(
	f: SessionFeatures,
	current: Tier,
	models: Record<Tier, ModelSpec>,
): CostEstimate {
	const other: Tier = current === "A" ? "B" : "A";
	const cur = models[current];
	const alt = models[other];
	const warm = isCacheWarm(f, current, cur);
	const cachedIfStay = warm ? Math.min(f.lastPromptTokens, f.prefixTokens) : 0;
	const out = f.expectedOutputTokens;

	const stayUsd = callCostUsd(cur, f.prefixTokens, cachedIfStay, out);
	const switchUsd = coldCallCostUsd(alt, f.prefixTokens, out);

	// Pay-back: after switching, each later call costs steady(alt) instead of steady(cur).
	const extra = switchUsd - stayUsd;
	const savingPerCall = steadyCallCostUsd(cur, f.prefixTokens, out) - steadyCallCostUsd(alt, f.prefixTokens, out);
	let breakEvenCalls: number | null;
	if (extra <= 0) breakEvenCalls = 0;
	else if (savingPerCall <= 0) breakEvenCalls = null;
	else breakEvenCalls = Math.ceil(extra / savingPerCall);

	const explain =
		`prefix ${f.prefixTokens} tok, cache on ${cur.id} ${warm ? "warm" : "cold"}` +
		(f.secondsSinceLastCall === null ? "" : ` (${Math.round(f.secondsSinceLastCall)}s since last call, lifetime ${cur.cacheLifetimeSeconds}s)`) +
		`; stay on ${current} ~$${stayUsd.toFixed(5)}, switch to ${other} ~$${switchUsd.toFixed(5)}` +
		(breakEvenCalls === null ? "; switch never pays back on cost" : `; switch pays back after ${breakEvenCalls} call(s)`);

	return { prefixTokens: f.prefixTokens, cacheWarm: warm, stayUsd, switchUsd, breakEvenCalls, explain };
}

/** Ratio used by the no-switch rule. Infinity when staying is free. */
export function switchToStayRatio(e: CostEstimate): number {
	return e.stayUsd > 0 ? e.switchUsd / e.stayUsd : Number.POSITIVE_INFINITY;
}
