// The router: features -> engine (advice) -> policy (decision) -> trace. Independent of Pi so it
// can be tested offline; extension/index.ts connects it to Pi's hooks.

import { randomUUID } from "node:crypto";
import { callCostUsd } from "./cost.ts";
import { KeyPool, PROVIDER_ENV } from "./keys.ts";
import { decide } from "./policy.ts";
import { buildReceipt, explainLatest, formatReceipt, type Receipt } from "./receipt.ts";
import { classifyError, extractFeatures, newMemory, updateCleanTurns, type Msg, type RouterMemory } from "./signals.ts";
import { switchLosses, TraceWriter, type DecisionRecord } from "./trace.ts";
import type { ChildCall } from "./subtask.ts";
import type { DecisionEngine, Effort, Policy, RequestReason, Route, SessionFeatures, Tier } from "./types.ts";

export function routeKey(r: Route): string {
	return `${r.provider}:${r.id}`;
}

export interface RouteResult {
	tier: Tier;
	effort: Effort;
	provider: string;
	model: string;
	routeKey: string;
	paid: boolean;
	keySlot: string | null;
	key: string | null;
	decisionId: string;
	rule: string;
}

export interface RouterOptions {
	session: string;
	traceDir: string;
	routingOff?: boolean;
	/** Pin every call to one tier (used for configurations A and B with the same logging). */
	pinTier?: Tier | null;
	level?: "call" | "subtask";
	parentSession?: string;
	env?: NodeJS.ProcessEnv;
}

export class Router {
	readonly policy: Policy;
	readonly engine: DecisionEngine;
	readonly trace: TraceWriter;
	readonly mem: RouterMemory = newMemory();
	readonly pools: Record<string, KeyPool>;
	routingOff: boolean;
	pinTier: Tier | null;
	private opts: RouterOptions;
	private lastEffort: Effort | null = null;
	/** Features of the latest routed call (the sub-task stop check reads them). */
	lastFeatures: SessionFeatures | null = null;
	/** Per-day cooldowns for routes whose key Pi manages (no pool here). */
	private unmanagedCooldown: Record<string, number> = {};
	private pending: { rec: DecisionRecord; startedAt: number; route: Route } | null = null;

	constructor(policy: Policy, engine: DecisionEngine, opts: RouterOptions) {
		this.policy = policy;
		this.engine = engine;
		this.opts = opts;
		this.routingOff = Boolean(opts.routingOff);
		this.pinTier = opts.pinTier ?? null;
		this.trace = new TraceWriter(opts.traceDir, opts.session);
		// One key pool per route, so a 429 on OpenRouter's free listing does not block its paid listing.
		this.pools = {};
		for (const t of ["A", "B"] as Tier[]) {
			for (const r of policy.models[t].routes) this.pools[routeKey(r)] = KeyPool.fromEnv(r.provider, policy.backoffSeconds, opts.env);
		}
		this.event(
			"start",
			`policy ${policy.version}, engine ${engine.name}, routing ${this.routingOff ? "off" : "on"}${this.pinTier ? `, pinned to ${this.pinTier}` : ""}, keys ${Object.entries(this.pools).map(([k, p]) => `${k}=${p.size}`).join(" ")}, paid routes ${policy.allowPaidRoutes ? "allowed" : "off"}`,
		);
	}

	event(event: string, detail: string): void {
		this.trace.write({ type: "event", ts: new Date().toISOString(), session: this.opts.session, event, detail });
	}

	/** First route of `tier` that is allowed and has a key free now; null if none. */
	pickRoute(tier: Tier, now: number): { route: Route; slot: number; key: string; label: string } | null {
		for (const route of this.policy.models[tier].routes) {
			if (route.paid && !this.policy.allowPaidRoutes) continue;
			// Providers this plugin has no key settings for (e.g. a local test endpoint): Pi manages the key.
			if (!PROVIDER_ENV[route.provider]) {
				// Pi manages this provider's key; we can still remember a per-day limit on the route.
				if ((this.unmanagedCooldown[routeKey(route)] ?? 0) > now) continue;
				return { route, slot: 0, key: "", label: `${route.provider}#pi` };
			}
			const pool = this.pools[routeKey(route)];
			const p = pool?.pick(now);
			if (p) return { route, slot: p.slot, key: p.key, label: pool.label(p.slot) };
		}
		return null;
	}

	/** Called before every LLM request. */
	/**
	 * @param piEffort Pi's own selected thinking level for this request. Pinned configurations (A and B)
	 *   use it unchanged, so they run Pi at its default effort as the brief asks; only Best applies
	 *   the plugin's effort rule.
	 */
	route(messages: readonly Msg[], reason: RequestReason, failedError: string | undefined, now = Date.now(), piEffort?: string): RouteResult {
		if (this.pending) {
			// The previous request never produced a final message (e.g. a transport error before Pi retried).
			this.onAssistantMessage({ role: "assistant", stopReason: "error", errorMessage: failedError ?? "no response recorded" }, now);
		}
		if (this.mem.lastTier !== null) updateCleanTurns(messages, this.mem);
		const retryError = reason === "retry" ? classifyError(failedError) : null;
		const currentTierPreview = this.mem.lastTier ?? (reason === "subtask" ? this.policy.subtasks.startTier : this.policy.start.tier);
		const currentRoute = this.pickRoute(currentTierPreview, now);
		this.mem.routeChangedSinceLastCall =
			this.mem.lastRouteKey !== null && currentRoute !== null && routeKey(currentRoute.route) !== this.mem.lastRouteKey;
		const f = extractFeatures(messages, this.mem, reason, retryError, now, this.policy.stepUp.explorationGraceTurns);
		this.lastFeatures = f;
		const advice = this.engine.suggest(f);
		let d = decide(this.policy, {
			features: f,
			advice,
			routingOff: this.routingOff,
			currentKeysExhausted: currentRoute === null,
		});
		// The engine or a rule may ask for a tier whose every route is cooling down (e.g. A after its
		// daily limit). Unless a floor requires that tier, use the other one while it recovers.
		if (!this.pinTier && !this.routingOff && d.floorTier !== d.tier) {
			const other: Tier = d.tier === "A" ? "B" : "A";
			if (!this.pickRoute(d.tier, now) && this.pickRoute(other, now)) {
				d = {
					...d,
					tier: other,
					rule: "error-keys-exhausted",
					ruleText: `Wanted ${d.tier} (${d.rule}), but every route of ${d.tier} is rate-limited or has no key; using ${other} until one recovers.`,
					switched: this.mem.lastTier !== null && other !== this.mem.lastTier,
				};
			}
		}
		if (this.pinTier && !this.routingOff) {
			d = {
				...d,
				tier: this.pinTier,
				rule: "pinned",
				ruleText: `This run is pinned to ${this.pinTier} (configuration ${this.pinTier})${piEffort ? `, at Pi's own effort (${piEffort})` : ""}.`,
				switched: false,
				// Pinned runs are the baselines: Pi's own thinking level, not the plugin's effort rule.
				effort: (piEffort ?? d.effort) as Effort,
			};
		}
		const spec = this.policy.models[d.tier];
		const picked = this.pickRoute(d.tier, now);
		// No route has a key free: send to the first allowed route anyway and let Pi's retry report it.
		const route = picked?.route ?? spec.routes.find((r) => !r.paid || this.policy.allowPaidRoutes) ?? spec.routes[0];
		const rec: DecisionRecord = {
			type: "decision",
			ts: new Date(now).toISOString(),
			session: this.opts.session,
			decision_id: randomUUID(),
			level: this.opts.level ?? "call",
			parent_session: this.opts.parentSession,
			call_index: this.mem.callIndex,
			reason,
			engine: { name: this.engine.name, inputs: { ...f, pathsInTaskText: f.pathsInTaskText.map((t) => t.slice(0, 200)) }, output: advice },
			policy: { version: this.policy.version, rule: d.rule, rule_text: d.ruleText, floor_tier: d.floorTier },
			previous: { tier: this.mem.lastTier, model: this.mem.lastRouteKey },
			chosen: { tier: d.tier, provider: route.provider, model: route.id, effort: d.effort, key_slot: picked?.label ?? null, paid_route: route.paid },
			switched: d.switched,
			effort_changed: this.lastEffort !== null && this.lastEffort !== d.effort,
			estimate: d.estimate,
			switch_loses: d.switched
				? switchLosses(this.mem.lastRouteKey?.split(":")[0] ?? null, route.provider, reason, d.estimate?.cacheWarm ?? false)
				: reason === "subtask"
					? switchLosses("parent", route.provider, reason, false)
					: this.mem.routeChangedSinceLastCall && this.mem.lastRouteKey !== routeKey(route)
						? [`the prompt cache on ${this.mem.lastRouteKey} (same model, fallback route ${routeKey(route)} after rate limits)`]
						: [],
		};
		this.trace.write(rec);
		this.pending = { rec, startedAt: now, route };
		this.lastEffort = d.effort;
		if (d.switched) {
			this.mem.cleanTurnsOnCurrentTier = 0;
			this.mem.callsSinceLastSwitch = 0;
		} else if (this.mem.callsSinceLastSwitch !== null) {
			this.mem.callsSinceLastSwitch++;
		}
		this.mem.callIndex++;
		return {
			tier: d.tier,
			effort: d.effort,
			provider: route.provider,
			model: route.id,
			routeKey: routeKey(route),
			paid: route.paid,
			keySlot: rec.chosen.key_slot,
			key: picked?.key ?? null,
			decisionId: rec.decision_id,
			rule: d.rule,
		};
	}

	/** Called when the assistant message for the routed request is final. */
	onAssistantMessage(msg: Msg & { stopReason?: string; errorMessage?: string }, now = Date.now()): void {
		const p = this.pending;
		if (!p) return;
		this.pending = null;
		const tier = p.rec.chosen.tier;
		const spec = this.policy.models[tier];
		const u = msg.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const uncached = u.input * spec.input * 1e-6;
		const cached = u.cacheRead * spec.cachedInput * 1e-6 + u.cacheWrite * spec.cacheWrite * 1e-6;
		const out = u.output * spec.output * 1e-6;
		const latency = now - p.startedAt;
		const failed = msg.stopReason === "error" || msg.stopReason === "aborted";
		const reportedInput = uncached + cached;
		let estimated: number | null = null;
		if (p.rec.estimate) {
			const outPart = p.rec.engine.inputs.expectedOutputTokens * spec.output * 1e-6;
			estimated = (p.rec.switched ? p.rec.estimate.switchUsd : p.rec.estimate.stayUsd) - outPart;
		}
		this.trace.write({
			type: "usage",
			ts: new Date(now).toISOString(),
			session: this.opts.session,
			decision_id: p.rec.decision_id,
			provider: msg.provider ?? p.route.provider,
			model: msg.model ?? p.route.id,
			route: routeKey(p.route),
			stop_reason: msg.stopReason ?? "unknown",
			...(failed ? { error: msg.errorMessage ?? "error" } : {}),
			tokens: { input_uncached: u.input, cache_read: u.cacheRead, cache_write: u.cacheWrite, output: u.output },
			latency_ms: latency,
			reference_cost_usd: { uncached_input: uncached, cached_input: cached, output: out, total: uncached + cached + out },
			// Free routes cost $0. A paid route is charged at its listed price (= B's reference price).
			actual_cost_usd: p.route.paid ? uncached + cached + out : 0,
			estimate_check: estimated === null ? null : { estimated_usd: estimated, reported_usd: reportedInput, cache_hit: u.cacheRead > 0 },
		});
		if (failed) return;
		this.mem.lastTier = tier;
		this.mem.lastRouteKey = routeKey(p.route);
		this.mem.routeChangedSinceLastCall = false;
		this.mem.lastCallAt = now;
		this.mem.lastPromptTokens = u.input + u.cacheRead + u.cacheWrite;
		this.mem.outputs.push(u.output);
		this.mem.compactedSinceLastCall = false;
		this.mem.spentUsd += uncached + cached + out;
		if (tier === "A") {
			this.mem.latencyA.push(latency / 1000);
			this.mem.strongCalls++;
		}
	}

	onCompaction(reason: string): void {
		this.mem.compactedSinceLastCall = true;
		this.event("compaction", `Pi compacted the context (${reason}); treating the prompt cache as cold`);
	}

	onProviderStatus(routeKeyOrProvider: string, status: number, retryAfter: string | undefined, now = Date.now()): void {
		const pool = this.pools[routeKeyOrProvider];
		if (!pool) return;
		const ra = retryAfter !== undefined && /^\d+(\.\d+)?$/.test(retryAfter) ? Number(retryAfter) : undefined;
		const note = pool.onStatus(status, now, ra);
		if (note) this.event(`http-${status}`, note);
	}

	/**
	 * After a per-day 429 on `routeKey`: can this run move on? Not when pinned (A or B) or with routing
	 * off; otherwise only if the other tier has a route with a key free now.
	 */
	canMoveOffDailyLimit(routeKey: string, now = Date.now()): Tier | null {
		if (this.pinTier || this.routingOff) return null;
		const tier = (["A", "B"] as Tier[]).find((t) => this.policy.models[t].routes.some((r) => `${r.provider}:${r.id}` === routeKey));
		if (!tier) return null;
		if (this.pickRoute(tier, now)) return null; // another route of the same tier is still free: Pi's retry will use it
		const other: Tier = tier === "A" ? "B" : "A";
		return this.pickRoute(other, now) ? other : null;
	}

	/** A per-day limit will not clear soon: cool this route's current key for an hour. */
	onDailyLimit(routeKey: string, now = Date.now()): void {
		const pool = this.pools[routeKey];
		if (!pool || !PROVIDER_ENV[routeKey.split(":")[0]]) {
			this.unmanagedCooldown[routeKey] = now + 3600 * 1000;
			this.event("http-429-daily", `per-day limit on ${routeKey} (key managed by Pi): route cooling down 3600s`);
			return;
		}
		const note = pool.onStatus(429, now, 3600);
		if (note) this.event("http-429-daily", note);
	}

	setRoutingOff(off: boolean): void {
		this.routingOff = off;
		this.event(off ? "routing-off" : "routing-on", off ? `Routing switched off; pinned to ${this.policy.offSwitchPins}` : "Routing switched back on");
	}

	explain(n = 5): string {
		return explainLatest(this.trace.records, n);
	}

	/** A sub-task starts with the parent's spend and strong calls, so the task-wide ceiling and budget hold. */
	seedFromParent(spentUsd: number, strongCalls: number): void {
		if (Number.isFinite(spentUsd) && spentUsd > 0) this.mem.spentUsd += spentUsd;
		if (Number.isFinite(strongCalls) && strongCalls > 0) this.mem.strongCalls += strongCalls;
		this.event("seeded-from-parent", `starting with the parent's spend $${spentUsd.toFixed(4)} and ${strongCalls} strong calls`);
	}

	/** Count a finished sub-task's calls against this (parent) task's budget and cost ceiling. */
	addSubtaskUsage(calls: ChildCall[], stoppedReason: string | null, now = Date.now()): { calls: number; strongCalls: number; referenceUsd: number; actualUsd: number } {
		let strong = 0;
		let ref = 0;
		let actual = 0;
		for (const c of calls) {
			if (c.error) continue;
			const tier = (["A", "B"] as Tier[]).find((t) => this.policy.models[t].routes.some((r) => r.provider === c.provider && r.id === c.model));
			const route = tier ? this.policy.models[tier].routes.find((r) => r.provider === c.provider && r.id === c.model) : undefined;
			const spec = this.policy.models[tier ?? "A"]; // unknown model: price at A, the safe (higher) side
			const cost = (c.usage.input * spec.input + c.usage.cacheRead * spec.cachedInput + c.usage.cacheWrite * spec.cacheWrite + c.usage.output * spec.output) * 1e-6;
			ref += cost;
			if (route?.paid) actual += cost;
			if (tier !== "B") strong++;
		}
		this.mem.spentUsd += ref;
		this.mem.strongCalls += strong;
		this.trace.write({
			type: "subtask_usage",
			ts: new Date(now).toISOString(),
			session: this.opts.session,
			calls: calls.length,
			strong_calls: strong,
			reference_cost_usd: ref,
			actual_cost_usd: actual,
			stopped_reason: stoppedReason,
		});
		return { calls: calls.length, strongCalls: strong, referenceUsd: ref, actualUsd: actual };
	}

	/** Receipt without adding a record to the trace (written after every call, so a killed run keeps one). */
	snapshot(): Receipt {
		return buildReceipt(this.trace.records, this.policy, this.opts.session, this.engine.name);
	}

	receipt(): Receipt {
		const r = buildReceipt(this.trace.records, this.policy, this.opts.session, this.engine.name);
		this.trace.write(r as unknown as Record<string, unknown>);
		return r;
	}

	receiptText(): string {
		return formatReceipt(buildReceipt(this.trace.records, this.policy, this.opts.session, this.engine.name));
	}
}

export { callCostUsd };
