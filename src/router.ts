// The router: features -> engine (advice) -> policy (decision) -> trace. Independent of Pi so it
// can be tested offline; extension/index.ts connects it to Pi's hooks.

import { randomUUID } from "node:crypto";
import { callCostUsd } from "./cost.ts";
import { KeyPool } from "./keys.ts";
import { decide } from "./policy.ts";
import { buildReceipt, explainLatest, formatReceipt, type Receipt } from "./receipt.ts";
import { classifyError, extractFeatures, newMemory, updateCleanTurns, type Msg, type RouterMemory } from "./signals.ts";
import { switchLosses, TraceWriter, type DecisionRecord } from "./trace.ts";
import type { DecisionEngine, Effort, Policy, RequestReason, Tier } from "./types.ts";

export interface RouteResult {
	tier: Tier;
	effort: Effort;
	provider: string;
	model: string;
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
	private pending: { rec: DecisionRecord; startedAt: number } | null = null;

	constructor(policy: Policy, engine: DecisionEngine, opts: RouterOptions) {
		this.policy = policy;
		this.engine = engine;
		this.opts = opts;
		this.routingOff = Boolean(opts.routingOff);
		this.pinTier = opts.pinTier ?? null;
		this.trace = new TraceWriter(opts.traceDir, opts.session);
		const providers = new Set([policy.models.A.provider, policy.models.B.provider]);
		this.pools = {};
		for (const p of providers) this.pools[p] = KeyPool.fromEnv(p, policy.backoffSeconds, opts.env);
		this.event("start", `policy ${policy.version}, engine ${engine.name}, routing ${this.routingOff ? "off" : "on"}${this.pinTier ? `, pinned to ${this.pinTier}` : ""}, keys ${Object.values(this.pools).map((k) => `${k.provider}:${k.size}`).join(" ")}`);
	}

	event(event: string, detail: string): void {
		this.trace.write({ type: "event", ts: new Date().toISOString(), session: this.opts.session, event, detail });
	}

	/** Called before every LLM request. */
	route(messages: readonly Msg[], reason: RequestReason, failedError: string | undefined, now = Date.now()): RouteResult {
		if (this.pending) {
			// The previous request never produced a final message (e.g. a transport error before Pi retried).
			this.onAssistantMessage({ role: "assistant", stopReason: "error", errorMessage: failedError ?? "no response recorded" }, now);
		}
		if (this.mem.lastTier !== null) updateCleanTurns(messages, this.mem);
		const retryError = reason === "retry" ? classifyError(failedError) : null;
		const f = extractFeatures(messages, this.mem, reason, retryError, now, this.policy.stepUp.explorationGraceTurns);
		const advice = this.engine.suggest(f);
		const currentTier = this.mem.lastTier ?? this.policy.start.tier;
		const currentPool = this.pools[this.policy.models[currentTier].provider];
		let d = decide(this.policy, {
			features: f,
			advice,
			routingOff: this.routingOff,
			currentKeysExhausted: currentPool ? currentPool.allCoolingDown(now) : false,
		});
		if (this.pinTier && !this.routingOff) {
			d = { ...d, tier: this.pinTier, rule: "pinned", ruleText: `This run is pinned to ${this.pinTier} (configuration ${this.pinTier}).`, switched: false };
		}
		const spec = this.policy.models[d.tier];
		const pool = this.pools[spec.provider];
		const picked = pool?.pick(now) ?? null;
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
			previous: { tier: this.mem.lastTier, model: this.mem.lastTier ? this.policy.models[this.mem.lastTier].id : null },
			chosen: { tier: d.tier, provider: spec.provider, model: spec.id, effort: d.effort, key_slot: picked ? pool.label(picked.slot) : null },
			switched: d.switched,
			estimate: d.estimate,
			switch_loses: d.switched
				? switchLosses(this.policy.models[this.mem.lastTier!].provider, spec.provider, reason, d.estimate?.cacheWarm ?? false)
				: reason === "subtask"
					? switchLosses("parent", spec.provider, reason, false)
					: [],
		};
		this.trace.write(rec);
		this.pending = { rec, startedAt: now };
		if (d.switched) this.mem.cleanTurnsOnCurrentTier = 0;
		this.mem.callIndex++;
		return {
			tier: d.tier,
			effort: d.effort,
			provider: spec.provider,
			model: spec.id,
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
			provider: msg.provider ?? spec.provider,
			model: msg.model ?? spec.id,
			stop_reason: msg.stopReason ?? "unknown",
			...(failed ? { error: msg.errorMessage ?? "error" } : {}),
			tokens: { input_uncached: u.input, cache_read: u.cacheRead, cache_write: u.cacheWrite, output: u.output },
			latency_ms: latency,
			reference_cost_usd: { uncached_input: uncached, cached_input: cached, output: out, total: uncached + cached + out },
			actual_cost_usd: 0,
			estimate_check: estimated === null ? null : { estimated_usd: estimated, reported_usd: reportedInput, cache_hit: u.cacheRead > 0 },
		});
		if (failed) return;
		this.mem.lastTier = tier;
		this.mem.lastCallAt = now;
		this.mem.lastPromptTokens = u.input + u.cacheRead + u.cacheWrite;
		this.mem.outputs.push(u.output);
		this.mem.compactedSinceLastCall = false;
		this.mem.spentUsd += uncached + cached + out;
		if (tier === "A") this.mem.latencyA.push(latency / 1000);
	}

	onCompaction(reason: string): void {
		this.mem.compactedSinceLastCall = true;
		this.event("compaction", `Pi compacted the context (${reason}); treating the prompt cache as cold`);
	}

	onProviderStatus(provider: string, status: number, retryAfter: string | undefined, now = Date.now()): void {
		const pool = this.pools[provider];
		if (!pool) return;
		const ra = retryAfter !== undefined && /^\d+(\.\d+)?$/.test(retryAfter) ? Number(retryAfter) : undefined;
		const note = pool.onStatus(status, now, ra);
		if (note) this.event(`http-${status}`, note);
	}

	setRoutingOff(off: boolean): void {
		this.routingOff = off;
		this.event(off ? "routing-off" : "routing-on", off ? `Routing switched off; pinned to ${this.policy.offSwitchPins}` : "Routing switched back on");
	}

	explain(n = 5): string {
		return explainLatest(this.trace.records, n);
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
