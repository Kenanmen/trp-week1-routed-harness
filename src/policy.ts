// The policy: reads policy/policy.yaml and decides. The engine's answer is advice; floors are
// applied LAST, after every other rule, so no engine answer and no task text can go below them.

import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { estimateStayVsSwitch, isCacheWarm, switchToStayRatio } from "./cost.ts";
import type { Effort, EngineAdvice, Floor, ModelSpec, Policy, PolicyDecision, SessionFeatures, Tier } from "./types.ts";

function modelFrom(tier: Tier, m: any): ModelSpec {
	const routes = (m.routes ?? [{ provider: m.provider, id: m.id, paid: false }]).map((r: any) => ({
		provider: String(r.provider),
		id: String(r.id),
		paid: Boolean(r.paid),
	}));
	if (!routes.length) throw new Error(`policy: models.${tier} needs at least one route`);
	return {
		tier,
		label: String(m.label),
		routes,
		provider: routes[0].provider,
		id: routes[0].id,
		priceChecked: String(m.price_checked),
		input: Number(m.input),
		cachedInput: Number(m.cached_input),
		cacheWrite: Number(m.cache_write),
		output: Number(m.output),
		cacheLifetimeSeconds: Number(m.cache_lifetime_seconds),
		contextWindow: Number(m.context_window),
		efforts: (m.efforts ?? ["medium"]) as Effort[],
	};
}

export function parsePolicy(text: string): Policy {
	const y = parse(text);
	const p: Policy = {
		version: String(y.version),
		models: { A: modelFrom("A", y.models.A), B: modelFrom("B", y.models.B) },
		allowPaidRoutes: Boolean(y.allow_paid_routes),
		start: { tier: y.start.tier, effort: y.start.effort },
		floors: (y.floors ?? []).map(
			(f: any): Floor => ({ id: f.id, tier: f.tier, pathPatterns: f.path_patterns ?? [], reason: f.reason ?? "" }),
		),
		costCeilingPerTaskUsd: Number(y.cost_ceiling_per_task_usd),
		maxStrongCallsPerTask: Number(y.max_strong_calls_per_task ?? Number.POSITIVE_INFINITY),
		latencyTargetSeconds: Number(y.latency_target_seconds),
		stepUp: {
			failedCommands: y.step_up.failed_commands_in_last_5_tool_results,
			failingTestRuns: y.step_up.failing_test_runs_in_a_row,
			sameFileEdits: y.step_up.edits_to_the_same_file,
			turnsWithoutProgress: y.step_up.turns_without_progress,
			explorationGraceTurns: y.step_up.exploration_grace_turns ?? 10,
			engineMinConfidence: y.step_up.engine_min_confidence,
			effortOnStepUp: y.step_up.effort_on_step_up,
		},
		stepDown: {
			cleanTurnsOnA: y.step_down.clean_turns_on_A,
			onlyAtCheapMoments: Boolean(y.step_down.only_at_cheap_moments),
			engineMinConfidence: y.step_down.engine_min_confidence,
		},
		noSwitch: {
			maxSwitchToStayCostRatio: y.no_switch.max_switch_to_stay_cost_ratio,
			holdCallsAfterSwitch: Number(y.no_switch.hold_calls_after_switch ?? 0),
			
		},
		preferSwitchWhenCold: {
			enabled: Boolean(y.prefer_switch_when_cold?.enabled),
			engineMinConfidence: Number(y.prefer_switch_when_cold?.engine_min_confidence ?? 1),
		},
		backoffSeconds: y.errors?.backoff_seconds ?? [5, 15, 45],
		rateLimitWait: {
			maxWaits: y.errors?.rate_limit_wait?.max_waits ?? 3,
			maxDelaySeconds: y.errors?.rate_limit_wait?.max_delay_seconds ?? 90,
			bareWaitSeconds: y.errors?.rate_limit_wait?.bare_429_wait_seconds ?? [20, 40, 60, 90, 120],
		},
		offSwitchPins: y.off_switch_pins ?? "A",
		subtasks: {
			startTier: y.subtasks?.start_tier ?? "B",
			maxSpecTokens: y.subtasks?.max_spec_tokens ?? 4000,
			maxCalls: y.subtasks?.max_calls ?? 80,
			maxSeconds: y.subtasks?.max_seconds ?? 900,
			maxTurnsWithoutProgress: y.subtasks?.max_turns_without_progress ?? 25,
			stopTurnsAfterTestsPass: y.subtasks?.stop_turns_after_tests_pass ?? 8,
		},
	};
	validatePolicy(p);
	return p;
}

export function loadPolicy(path: string): Policy {
	return parsePolicy(readFileSync(path, "utf8"));
}

function validatePolicy(p: Policy): void {
	for (const t of ["A", "B"] as Tier[]) {
		const m = p.models[t];
		for (const k of ["input", "cachedInput", "cacheWrite", "output", "cacheLifetimeSeconds"] as const) {
			if (!Number.isFinite(m[k]) || m[k] < 0) throw new Error(`policy: models.${t}.${k} must be a number >= 0`);
		}
	}
	if (!["A", "B"].includes(p.start.tier)) throw new Error("policy: start.tier must be A or B");
}

/** Allowed-models rule: true only for a provider/model pair listed in the policy's routes. */
export function isAllowedModel(policy: Policy, provider: string, id: string): boolean {
	return (["A", "B"] as Tier[]).some((t) =>
		policy.models[t].routes.some((r) => r.provider === provider && r.id === id && (!r.paid || policy.allowPaidRoutes)),
	);
}

/** The tier a floor demands for this session, from the paths touched or named in the task text. */
export function floorFor(policy: Policy, f: SessionFeatures): { tier: Tier; floor: Floor } | null {
	const paths = [...f.touchedPaths, ...f.pathsInTaskText];
	for (const floor of policy.floors) {
		if (paths.some((p) => floor.pathPatterns.some((pat) => p.includes(pat)))) return { tier: floor.tier, floor };
	}
	return null;
}

/** Which step-up signal fired, if any. */
export function stepUpSignal(policy: Policy, f: SessionFeatures): string | null {
	const s = policy.stepUp;
	if (f.failedCommandsRecent >= s.failedCommands) return `${f.failedCommandsRecent} failed commands in the last 5 tool results`;
	if (f.failingTestRunsInARow >= s.failingTestRuns) return `${f.failingTestRunsInARow} failing test runs in a row`;
	if (f.maxEditsSameFile >= s.sameFileEdits) return `the same file edited ${f.maxEditsSameFile} times`;
	if (f.turnsWithoutProgress >= s.turnsWithoutProgress) return `${f.turnsWithoutProgress} turns without progress`;
	return null;
}

export interface DecideInput {
	features: SessionFeatures;
	advice: EngineAdvice;
	routingOff: boolean;
	/** True when every route of the current tier has all its keys cooling down (or has no keys). */
	currentKeysExhausted: boolean;
}

const rank: Record<Tier, number> = { B: 0, A: 1 };

export function decide(policy: Policy, input: DecideInput): PolicyDecision {
	const { features: f, advice } = input;
	const current: Tier = f.lastTier ?? (f.reason === "subtask" ? policy.subtasks.startTier : policy.start.tier);
	const other: Tier = current === "A" ? "B" : "A";
	const estimate = f.lastTier === null ? null : estimateStayVsSwitch(f, current, policy.models);
	const floor = floorFor(policy, f);
	const cheapMoment =
		f.lastTier === null ||
		f.compactedSinceLastCall ||
		f.routeChangedSinceLastCall ||
		f.reason === "subtask" ||
		!isCacheWarm(f, current, policy.models[current]);

	let tier: Tier = current;
	let effort: Effort = policy.start.effort;
	let rule = "stay";
	let ruleText = "No rule asked for a change, so the router stays on the current model.";

	const pick = (t: Tier, r: string, text: string, e?: Effort) => {
		tier = t;
		rule = r;
		ruleText = text;
		if (e) effort = e;
	};

	const signal = stepUpSignal(policy, f);
	const ratio = estimate ? switchToStayRatio(estimate) : 0;
	const switchAffordable = cheapMoment || ratio <= policy.noSwitch.maxSwitchToStayCostRatio;

	if (input.routingOff) {
		pick(policy.offSwitchPins, "off-switch", `Routing is switched off, so every call is pinned to ${policy.offSwitchPins}.`);
		return finish(policy.offSwitchPins, policy.start.effort, "off-switch", ruleText);
	}

	if (f.lastTier === null) {
		const startTier = f.reason === "subtask" ? policy.subtasks.startTier : policy.start.tier;
		const cold = policy.preferSwitchWhenCold;
		if (f.reason === "subtask" && cold.enabled && advice.confidence >= cold.engineMinConfidence && advice.tier !== startTier) {
			pick(advice.tier, "cold-cache-switch", `A sub-task starts with an empty cache, so the engine's choice of ${advice.tier} is followed (confidence ${advice.confidence.toFixed(2)}).`, advice.effort);
		} else {
			pick(startTier, f.reason === "subtask" ? "subtask-start" : "start", `A new ${f.reason === "subtask" ? "sub-task" : "task"} starts on ${startTier}.`, policy.start.effort);
		}
	}

	if (f.retryError === "413") {
		pick(other, "error-413", "The provider said the request is too large; retrying will not help, so switch to the other tier.");
	} else if (input.currentKeysExhausted) {
		pick(other, "error-keys-exhausted", "Every route of this tier is rate-limited (429) or has no key; use the other tier until one recovers.");
	} else if (f.prefixTokens > 0.9 * policy.models.B.contextWindow && current === "B") {
		pick("A", "context-fit", "The conversation no longer fits the cheap model's context window.");
	} else if (signal && current === "B") {
		const capped = f.spentUsd >= policy.costCeilingPerTaskUsd;
		if (capped) pick("B", "cost-ceiling", `Step-up wanted (${signal}) but the task has reached its $${policy.costCeilingPerTaskUsd} ceiling.`);
		else pick("A", "step-up", `Step up: ${signal}.`, policy.stepUp.effortOnStepUp);
	} else if (signal && current === "A") {
		pick("A", "step-up-hold", `Stay on A: ${signal}.`, policy.stepUp.effortOnStepUp);
	} else if (
		f.lastTier !== null &&
		cheapMoment &&
		policy.preferSwitchWhenCold.enabled &&
		advice.tier !== current &&
		advice.confidence >= policy.preferSwitchWhenCold.engineMinConfidence &&
		!(advice.tier === "A" && f.spentUsd >= policy.costCeilingPerTaskUsd)
	) {
		const why = f.compactedSinceLastCall
			? "Pi just compacted the conversation"
			: f.routeChangedSinceLastCall
				? "the call moves to a backup route"
				: "the cache has gone cold after an idle gap";
		pick(advice.tier, "cold-cache-switch", `The cache is cold (${why}), so switching costs nothing extra; following the engine's ${advice.tier} (confidence ${advice.confidence.toFixed(2)}).`, advice.effort);
	} else if (current === "B" && advice.tier === "A" && advice.confidence >= policy.stepUp.engineMinConfidence) {
		if (f.spentUsd >= policy.costCeilingPerTaskUsd)
			pick("B", "cost-ceiling", `Engine asked for A but the task has reached its $${policy.costCeilingPerTaskUsd} ceiling.`);
		else if (!switchAffordable)
			pick("B", "no-switch-cost", `Engine asked for A, but switching now costs ${ratio.toFixed(1)}x staying and no signal forces it.`);
		else pick("A", "engine-step-up", `Engine asked for A (confidence ${advice.confidence.toFixed(2)}) at an affordable moment.`, advice.effort);
	} else if (current === "A") {
		const avgLatency =
			f.recentLatencyA.length >= 3 ? f.recentLatencyA.slice(-3).reduce((a, b) => a + b, 0) / 3 : 0;
		const stepDownOk =
			f.cleanTurnsOnCurrentTier >= policy.stepDown.cleanTurnsOnA &&
			advice.tier === "B" &&
			advice.confidence >= policy.stepDown.engineMinConfidence;
		if (avgLatency > policy.latencyTargetSeconds) {
			pick("B", "latency-target", `The last 3 calls on A averaged ${avgLatency.toFixed(0)}s, above the ${policy.latencyTargetSeconds}s target.`);
		} else if (stepDownOk && (!policy.stepDown.onlyAtCheapMoments || switchAffordable)) {
			pick("B", "step-down", `Step down: ${f.cleanTurnsOnCurrentTier} clean turns on A and the engine is confident B will do.`);
		} else if (stepDownOk) {
			pick("A", "no-switch-cost", `Step-down wanted, but switching now costs ${ratio.toFixed(1)}x staying; wait for a cheaper moment.`);
		}
	}

	// Budget of strong calls: once used up, no more A unless a floor or the context size needs it.
	const budgetUsed = f.strongCallsSoFar >= policy.maxStrongCallsPerTask;
	if (budgetUsed && tier === "A" && rule !== "context-fit") {
		pick("B", "strong-call-budget", `This task has used its ${policy.maxStrongCallsPerTask} calls on the strong model; staying on B.`, policy.start.effort);
	}

	// Hold: no flip-flopping. Soft reasons to switch wait until the hold has passed.
	const held = new Set(["engine-step-up", "step-down", "latency-target", "strong-call-budget", "cold-cache-switch"]);
	const hold = policy.noSwitch.holdCallsAfterSwitch;
	if (tier !== current && held.has(rule) && f.callsSinceLastSwitch !== null && f.callsSinceLastSwitch < hold) {
		const wanted = rule;
		pick(current, "hold", `Wanted to switch to ${tier} (rule "${wanted}"), but the last switch was ${f.callsSinceLastSwitch} call(s) ago; holding for ${hold} calls.`, policy.start.effort);
	}

	if (rule === "stay" && advice.tier === tier) effort = advice.effort;
	return finish(tier, effort, rule, ruleText);

	function finish(t: Tier, e: Effort, r: string, text: string): PolicyDecision {
		// Floors last: nothing above can push the tier below a floor.
		if (floor && rank[t] < rank[floor.tier]) {
			r = `floor:${floor.floor.id}`;
			text = `${floor.floor.reason} (wanted ${t} by rule "${rule}", raised to ${floor.tier}).`;
			t = floor.tier;
		}
		const allowed = policy.models[t].efforts;
		if (!allowed.includes(e)) e = allowed.includes("medium") ? "medium" : allowed[0];
		return {
			tier: t,
			effort: e,
			rule: r,
			ruleText: text,
			switched: f.lastTier !== null && t !== f.lastTier,
			estimate,
			floorTier: floor?.tier ?? null,
		};
	}
}
